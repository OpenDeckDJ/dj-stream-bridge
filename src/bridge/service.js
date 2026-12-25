'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {AsyncLocalStorage} = require('node:async_hooks');
const {randomUUID, randomBytes, createHash} = require('node:crypto');
const {createTransport, stateRoot, stateDirFor} = require('../host/transport');
const {accountStore, requireActiveAccount, verifyAccount, markedInactive, usableAccountRevision} = require('./accounts/store');
const authHelpers = require('./accounts/auth');
const {loadPlugins, buildRegistry} = require('../host/plugins');
const {createProviderCatalog, createCatalog} = require('../host/catalog/formats');
const {createSlotLoginBroker} = require('./accounts/connect');
const {pagination, catalogURL, readCatalog, decodeCatalogId, capabilitiesOf} = require('../host/catalog/read');
const {applyProviderWrite} = require('../host/catalog/write');
const {createCatalogCache} = require('../host/catalog/cache');
const {createAudioSettingsStore} = require('../host/catalog/audio-settings');
const {createUnavailablePolicyStore, createUnavailableMatcher} = require('../host/catalog/unavailable-policy');
const {createSlotAccountsStore} = require('../host/accounts/slot-accounts');
const {createPlaylistOrderStore} = require('../host/catalog/playlist-order');
const {createStandalonePluginsStore} = require('../host/standalone-plugins');
const {createSectionRoutesStore} = require('../host/section-routes');
const {createFeedMatcher} = require('../host/catalog/feed-matcher');
const {createFeedEngine} = require('../host/catalog/feeds');

function defaultRegistry(api, accounts, getCredentials) {
  const files = [process.env.BRIDGE_PLUGIN].filter(Boolean);
  return files.length
    ? buildRegistry(loadPlugins(files), api,
      (name) => ({cookieProvider: () => (getCredentials ? getCredentials(name) : (accounts?.currentProvider(name)?.cookie || ''))}))
    : {};
}

// 入口以 root 运行时，把状态目录下新建的文件归一到目录属主，确保用户的 CLI 可读写。
function normalizeStateOwnership(root) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  let owner;
  try { owner = fs.statSync(root); } catch { return; }
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        const stat = fs.lstatSync(full);
        if (stat.uid !== owner.uid || stat.gid !== owner.gid) fs.chownSync(full, owner.uid, owner.gid);
      } catch {}
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
}

const accountTag = (account) => createHash('sha256').update(String(account?.cookie || '')).digest('hex').slice(0, 16);
const providerUid = (cookie) => ((/(?:^|;\s*)uin=([0-9]+)/.exec(cookie || '')) || [])[1] || '';
const loginRequired = (msg, platform) => Object.assign(new Error(msg || '请先登录'), {status: 401, code: 'LOGIN_REQUIRED', ...(platform ? {platform} : {})});
const activeRecord = (s) => Boolean(s && typeof s === 'object' && !markedInactive(s) && typeof s.cookie === 'string' && s.cookie.trim());

function mintAccountRevision(account) {
  for (let i = 0; i < 12; i += 1) {
    const rev = 'a1.' + randomBytes(8).toString('hex');
    if (usableAccountRevision(rev, account)) return rev;
  }
  return 'a1.' + randomBytes(8).toString('hex');
}

function createServices(client, {
  stateDir = stateDirFor(client),
  providers, plugins, sharedDir: sharedDirOption, api: apiOverride,
} = {}) {
  const sharedDir = sharedDirOption || (stateDir === stateDirFor(client)
    ? path.join(path.dirname(stateDir), 'shared') : path.join(stateDir, 'shared'));
  const accounts = accountStore(stateDir, {sharedDir});
  const audioSettings = createAudioSettingsStore(path.join(sharedDir, 'audio-settings.json'));
  const unavailablePolicy = createUnavailablePolicyStore(path.join(sharedDir, 'unavailable-policy.json'));
  const unavailableMatcher = createUnavailableMatcher(unavailablePolicy);
  const slotAccounts = createSlotAccountsStore(path.join(sharedDir, 'slot-accounts.json'));
  const playlistOrder = createPlaylistOrderStore(path.join(sharedDir, 'playlist-order.json'));
  const standalonePlugins = createStandalonePluginsStore(path.join(sharedDir, 'standalone-plugins.json'));
  const sectionRoutes = createSectionRoutesStore(path.join(sharedDir, 'section-routes.json'));
  const feedMatcher = createFeedMatcher({dbPath: path.join(sharedDir, 'feed-matches.sqlite')});
  const requestCookie = new AsyncLocalStorage();
  const slotContext = new AsyncLocalStorage();
  const playlistOwners = new Map();
  const contextRecord = () => {
    const s = requestCookie.getStore();
    return typeof s === 'string' ? {cookie: s} : (s && typeof s === 'object' ? s : null);
  };
  const api = apiOverride || createTransport({credentials: () => {
    const ctx = contextRecord();
    return ctx ? (ctx.cookie || '') : (accounts.current()?.cookie ?? '');
  }});
  const registry = providers || (Array.isArray(plugins)
    ? buildRegistry(loadPlugins(plugins), api, (name) => ({cookieProvider: () => credentialsFor(name)}))
    : defaultRegistry(api, accounts, (name) => credentialsFor(name)));

  const authKindOf = (name) => registry[name]?.authKind || 'cookie';
  const chartIdOf = (name) => registry[name]?.chartPlaylistId || null;
  const curatedIdsOf = (name) => {
    const raw = registry[name]?.curatedPlaylistIds;
    if (Array.isArray(raw) && raw.length) return raw;
    const single = chartIdOf(name);
    return single ? [single] : [];
  };
  const legacyAccount = (name) => authKindOf(name) === 'session' && !accounts.snapshot(name) && Boolean(accounts.snapshot());
  const authModules = new Map(), catalogs = new Map(), revisions = new Map(), retiredRevisions = new Map();
  const loginEpoch = new Map(), playbackTables = new Set();
  const catalogCache = createCatalogCache();
  const providerNames = Object.keys(registry);
  const syncSignalPath = path.join(sharedDir, '.catalog-sync');
  let lastSyncMtime = 0, lastSyncCheck = 0;
  try { lastSyncMtime = fs.statSync(syncSignalPath).mtimeMs; } catch {}

  function clearCatalogMemory() {
    catalogCache.clear();
    unavailableMatcher.clear();
    feedEngine?.clearCache?.();
    for (const name of Object.keys(registry)) {
      try { registry[name]?.invalidateCache?.({provider: name, reason: 'sync'}); } catch {}
    }
  }

  function syncCatalog({broadcast = true, clearLocal = true} = {}) {
    if (clearLocal) clearCatalogMemory();
    if (!broadcast) return;
    try {
      fs.mkdirSync(sharedDir, {recursive: true});
      fs.writeFileSync(syncSignalPath, String(Date.now()) + '\n', {mode: 0o644});
      lastSyncMtime = fs.statSync(syncSignalPath).mtimeMs;
      lastSyncCheck = Date.now();
    } catch {}
  }

  function checkExternalSync() {
    const now = Date.now();
    if (now - lastSyncCheck < 500) return false;
    lastSyncCheck = now;
    try {
      const mtime = fs.statSync(syncSignalPath).mtimeMs;
      if (mtime > lastSyncMtime) {
        lastSyncMtime = mtime;
        clearCatalogMemory();
        return true;
      }
    } catch {}
    return false;
  }

  function authFor(name) {
    const provider = registry[name];
    if (!provider || typeof provider.createAuth !== 'function') return null;
    if (!authModules.has(name)) {
      try { authModules.set(name, provider.createAuth({api, accounts, helpers: {verifyAccount, requireActiveAccount, auth: authHelpers}}) || null); }
      catch { authModules.set(name, null); }
    }
    return authModules.get(name);
  }

  function adoptProvider(name, provider) {
    if (!Object.hasOwn(registry, name)) providerNames.push(name);
    registry[name] = provider;
    try { catalogs.get(name)?.close?.(); } catch {}
    catalogs.delete(name);
    authModules.delete(name);
  }

  let providerLoader = null;
  function setProviderLoader(fn) {
    providerLoader = typeof fn === 'function' ? fn : null;
  }
  function maybeLoadProvider(name) {
    if (Object.hasOwn(registry, name) || !providerLoader || !name) return;
    try { providerLoader(name); } catch {}
  }

  const storedState = (name) => (authKindOf(name) === 'session' && legacyAccount(name)
    ? accounts.snapshot() : (typeof accounts.snapshot === 'function' ? accounts.snapshot(name) : null));
  const isRetired = (name, rev) => Boolean(rev && retiredRevisions.get(name)?.has(rev));
  const retireRevision = (name, rev) => {
    if (!rev) return;
    if (!retiredRevisions.has(name)) retiredRevisions.set(name, new Set());
    retiredRevisions.get(name).add(rev);
  };

  function rememberRevision(name, account, storedRevision) {
    const stored = usableAccountRevision(storedRevision, account);
    const revision = stored && !isRetired(name, stored) ? stored : ('a1.' + randomBytes(6).toString('hex'));
    revisions.set(name, {tag: accountTag(account), revision, cleared: false});
    return revision;
  }

  function stampAccount(name, account, storedRevision) {
    let persisted = usableAccountRevision(storedRevision, account);
    if (!persisted && typeof accounts.ensureAccountRevision === 'function') {
      persisted = accounts.ensureAccountRevision(name, (row) => {
        const src = row?.cookie ? row : account;
        return {accountRevision: mintAccountRevision(src), accountTag: accountTag(src)};
      });
    }
    const accountRevision = rememberRevision(name, account, persisted || storedRevision);
    return {authenticated: true, account: {...account, accountRevision}, accountRevision};
  }

  function credentialsFor(name) {
    const ctx = contextRecord();
    if (ctx) return ctx.provider && ctx.provider !== name ? '' : (ctx.cookie || '');
    if (authKindOf(name) === 'none') return '';
    if (authKindOf(name) === 'session') {
      const scoped = accounts.snapshot(name);
      if (activeRecord(scoped)) return scoped.cookie;
      return legacyAccount(name) ? (accounts.current()?.cookie || '') : '';
    }
    return accounts.currentProvider?.(name)?.cookie || '';
  }

  async function accountFor(name, {required = false} = {}) {
    maybeLoadProvider(name);
    if (!Object.hasOwn(registry, name)) throw Object.assign(new Error('未知音乐平台'), {status: 404});
    const provider = registry[name];
    if (authKindOf(name) === 'none') {
      return {
        authenticated: true,
        account: {uid: 'local', cookie: '', accountRevision: 'none'},
        accountRevision: 'none',
      };
    }
    const isSession = authKindOf(name) === 'session';
    if (isSession && legacyAccount(name)) {
      const state = accounts.snapshot();
      if (markedInactive(state)) {
        if (required) throw loginRequired('请在当前软件内登录曲库账号');
        return {authenticated: false, account: null};
      }
      try {
        const verified = await requireActiveAccount(api, accounts, {required: true});
        return stampAccount(name, {uid: String(verified.uid), cookie: verified.cookie}, accounts.snapshot()?.accountRevision);
      } catch (error) {
        if (error?.status === 429 || error?.code === 'UPSTREAM_RISK_CONTROL') { error.status ||= 429; throw error; }
        if (error?.status === 401 || error?.code === 'LOGIN_REQUIRED') {
          if (required) throw error;
          return {authenticated: false, account: null};
        }
        error.status ||= 502;
        throw error;
      }
    }
    const stored = isSession ? accounts.snapshot(name) : accounts.currentProvider?.(name);
    if (!activeRecord(stored)) {
      if (required) throw loginRequired(null, name);
      return {authenticated: false, account: null};
    }
    if (typeof provider.resolveAccount === 'function') {
      const resolved = await provider.resolveAccount(stored);
      if (!resolved || resolved.authenticated === false) {
        if (required) throw loginRequired(null, name);
        return {authenticated: false, account: null};
      }
      const fallbackUid = stored.uid != null && stored.uid !== '' ? String(stored.uid) : (isSession ? '' : providerUid(stored.cookie));
      const uid = resolved.uid != null && resolved.uid !== '' ? String(resolved.uid) : fallbackUid;
      return stampAccount(name, {uid, cookie: resolved.cookie || stored.cookie}, stored.accountRevision);
    }
    let uid = stored.uid != null && stored.uid !== '' ? String(stored.uid) : (isSession ? '' : providerUid(stored.cookie));
    if (!isSession && !uid && required) throw Object.assign(new Error('登录态里没有可用的账号标识'), {status: 400, code: 'LOGIN_REQUIRED'});
    return stampAccount(name, {uid, cookie: stored.cookie}, stored.accountRevision);
  }

  function accountRevisionOf(name) {
    if (authKindOf(name) === 'none') return 'none';
    const state = storedState(name);
    if (!activeRecord(state)) {
      if (revisions.has(name)) revisions.set(name, {tag: null, revision: null, cleared: true});
      return null;
    }
    const tag = accountTag(state);
    let stored = usableAccountRevision(state.accountRevision, state);
    if (stored && state.accountTag === tag && !isRetired(name, stored)) {
      revisions.set(name, {tag, revision: stored, cleared: false});
      return stored;
    }
    if (typeof accounts.ensureAccountRevision === 'function') {
      stored = accounts.ensureAccountRevision(name, (row) => ({accountRevision: mintAccountRevision(row), accountTag: accountTag(row)}));
      if (stored && !isRetired(name, stored)) {
        revisions.set(name, {tag, revision: stored, cleared: false});
        return stored;
      }
    }
    return null;
  }

  function adoptLogin(name, account) {
    if (!account || typeof account.cookie !== 'string' || !account.cookie.trim()) {
      throw Object.assign(new Error('登录状态未完成保存'), {status: 502, code: 'upstream_error'});
    }
    const seen = loginEpoch.get(name) || 0;
    const record = {
      cookie: account.cookie, uid: account.uid != null ? String(account.uid) : '',
      accountRevision: mintAccountRevision(account), accountTag: accountTag(account),
    };
    if (!accounts.saveProviderIf(name, record, () => (loginEpoch.get(name) || 0) === seen)) {
      const current = accountRevisionOf(name);
      return {authenticated: Boolean(current), aborted: true, accountRevision: current};
    }
    revisions.set(name, {tag: record.accountTag, revision: record.accountRevision, cleared: false});
    return {authenticated: true, account: record, accountRevision: record.accountRevision};
  }

  async function validateCandidate(name, account) {
    if (!account || typeof account.cookie !== 'string' || !account.cookie.trim()) return false;
    const provider = registry[name];
    if (typeof provider?.resolveAccount !== 'function') return true;
    const resolved = await provider.resolveAccount(account);
    return Boolean(resolved && resolved.authenticated !== false && (resolved.cookie || account.cookie));
  }

  const attachPlayback = (table) => {
    if (typeof table?.revokeAccount === 'function') playbackTables.add(table);
    return () => playbackTables.delete(table);
  };
  const loginAvailable = (name) => {
    const auth = authFor(name);
    if (!auth || typeof auth.beginLogin !== 'function') return false;
    return Boolean(auth.browserLogin === true || (typeof auth.checkLogin === 'function' && typeof auth.page === 'function'));
  };
  const logoutAvailable = (name) => Object.hasOwn(registry, name)
    && authKindOf(name) !== 'none'
    && typeof (authKindOf(name) === 'session' ? accounts.expireIfCurrent : accounts.saveProvider) === 'function';

  const slotLogin = createSlotLoginBroker({
    adoptLogin: (p, a) => adoptLogin(p, a),
    confirmLogin: (p) => accountFor(p, {required: false}),
    validateLogin: (p, a) => validateCandidate(p, a),
  });

  async function beginSlotLogin(name, options = {}) {
    if ((await accountFor(name, {required: false})).authenticated) return {authenticated: true};
    if (!loginAvailable(name)) throw Object.assign(new Error('请在宿主中完成登录'), {status: 501, code: 'login_unavailable'});
    const auth = authFor(name);
    const deadline = Number.isSafeInteger(options.deadline) && options.deadline > Date.now() ? options.deadline : Date.now() + 180000;
    if (options.signal?.aborted) throw Object.assign(new Error('登录已取消'), {name: 'AbortError', code: 'ABORT_ERR'});
    const started = await auth.beginLogin({deadline, signal: options.signal});
    if (!started || typeof started !== 'object' || started.authenticated === true) {
      if ((await accountFor(name, {required: false})).authenticated) return {authenticated: true};
      throw Object.assign(new Error('登录状态未完成保存'), {status: 502, code: 'upstream_error'});
    }
    if (typeof started.loginUrl === 'string') {
      return {authenticated: false, loginUrl: started.loginUrl, pollAfterMs: started.pollAfterMs ?? 1500};
    }
    if (typeof auth.checkLogin !== 'function') throw Object.assign(new Error('登录初始化返回无效结果'), {status: 502, code: 'upstream_error'});
    return slotLogin.open({provider: name, auth, deadline, signal: options.signal, started});
  }

  async function logoutProvider(name, options = {}) {
    if (!logoutAvailable(name)) throw Object.assign(new Error('当前宿主未提供退出登录操作'), {status: 501, code: 'logout_unavailable'});
    const expected = options.expectedRevision || options.accountRevision || null;
    slotLogin.cancelProvider?.(name);
    const outcome = accounts.expireProviderIfRevision?.(name, expected) || {cleared: false, current: null};
    if (!outcome.cleared) {
      const state = storedState(name);
      const active = activeRecord(state);
      if (!expected && !active) return {authenticated: false};
      return {authenticated: active, stale: Boolean(expected), accountRevision: active ? usableAccountRevision(state.accountRevision, state) : null};
    }
    loginEpoch.set(name, (loginEpoch.get(name) || 0) + 1);
    const clearedRevision = outcome.revision || expected;
    retireRevision(name, clearedRevision);
    revisions.set(name, {tag: null, revision: null, cleared: true, marker: 'expired', retired: clearedRevision});
    authModules.delete(name);
    catalogCache.invalidateProvider(name, {abortInflight: true});
    unavailableMatcher.clear(name);
    try { registry[name]?.invalidateCache?.({provider: name, reason: 'logout', accountRevision: clearedRevision, uid: null}); } catch {}
    const issuedBefore = Number.isFinite(options.issuedBefore) ? options.issuedBefore : Date.now();
    for (const table of playbackTables) { try { table.revokeAccount(name, clearedRevision, issuedBefore); } catch {} }
    return {authenticated: false};
  }

  function servicesFor(name, normalized = false) {
    maybeLoadProvider(name);
    if (!Object.hasOwn(registry, name)) throw Object.assign(new Error('未知音乐平台'), {status: 404});
    if (normalized) return {provider: registry[name], catalog: createProviderCatalog(registry[name])};
    if (!catalogs.has(name)) {
      let idMapPath;
      if (client !== 'djay') {
        const mapBase = client === 'serato' ? stateDir : sharedDir;
        fs.mkdirSync(mapBase, {recursive: true, mode: 0o700});
        idMapPath = path.join(mapBase, client === 'serato' ? 'idmap.json' : 'tidal-idmap.json');
      }
      catalogs.set(name, createCatalog(client, registry[name], {
        providerName: name, chartId: registry[name]?.chartPlaylistId || null, idMapPath,
      }));
    }
    return {provider: registry[name], catalog: catalogs.get(name)};
  }

  const withAccount = (account, work) => requestCookie.run({
    provider: account && typeof account === 'object' ? account.provider : undefined,
    cookie: (account && typeof account === 'object' ? account.cookie : '') || '',
  }, work);
  const withSlotContext = (ctx, work) => slotContext.run(
    ctx && typeof ctx === 'object' ? {client: ctx.client || null, slot: ctx.slot || null} : null,
    work,
  );

  const normalizeOwnerId = (providerName, playlistId) => {
    const raw = String(playlistId).replace(/^pl_/, '');
    const pfx = providerName + ':';
    return raw.startsWith(pfx) ? raw.slice(pfx.length) : raw;
  };

  function rememberPlaylistOwner(providerName, playlistId, profileId) {
    if (!providerName || playlistId == null || !profileId) return;
    const key = providerName + ':' + normalizeOwnerId(providerName, playlistId);
    playlistOwners.set(key, profileId);
    if (playlistOwners.size > 8000) playlistOwners.delete(playlistOwners.keys().next().value);
  }

  function resolvePlaylistOwner(providerName, playlistId) {
    if (!providerName || playlistId == null) return null;
    const id = playlistOwners.get(providerName + ':' + normalizeOwnerId(providerName, playlistId));
    if (!id || typeof accounts.listProfiles !== 'function') return null;
    try {
      const {profiles: list} = accounts.listProfiles(providerName, {includeSecrets: true});
      const hit = list.find((p) => p.id === id && activeRecord(p));
      return hit ? {...hit, uid: hit.uid ? String(hit.uid) : providerUid(hit.cookie)} : null;
    } catch { return null; }
  }

  function slotAccountPolicy(name, override) {
    const ctx = override && (override.client || override.slot) ? override : slotContext.getStore();
    const cfg = ctx?.client && ctx?.slot ? slotAccounts.get(ctx.client, ctx.slot) : null;
    const hasOverride = Boolean(cfg && (cfg.libraryProfileIds.length > 0 || cfg.playbackProfileId));
    let activeProfiles = [];
    let defaultProfile = null;
    if (typeof accounts.listProfiles === 'function') {
      try {
        const listed = accounts.listProfiles(name, {includeSecrets: true});
        activeProfiles = (listed.profiles || []).filter(activeRecord).map((p) => ({
          ...p,
          uid: p.uid ? String(p.uid) : providerUid(p.cookie),
          label: p.label || p.nick || (p.uid ? '账号 ' + p.uid : '默认账号'),
        }));
        defaultProfile = activeProfiles.find((p) => p.id === listed.activeId) || activeProfiles[0] || null;
      } catch {}
    }
    if (!defaultProfile) {
      const fallback = authKindOf(name) === 'session' ? (accounts.current?.() || null) : (accounts.currentProvider?.(name) || null);
      if (activeRecord(fallback)) {
        defaultProfile = {
          id: fallback.activeId || 'default',
          label: fallback.label || fallback.nick || (fallback.uid ? '账号 ' + fallback.uid : '默认账号'),
          nick: fallback.nick || '',
          uid: fallback.uid ? String(fallback.uid) : providerUid(fallback.cookie),
          cookie: fallback.cookie,
          revision: fallback.revision || null,
          accountRevision: fallback.accountRevision || null,
        };
        activeProfiles = [defaultProfile];
      }
    }
    const byId = new Map(activeProfiles.map((p) => [p.id, p]));
    let libraryProfiles = [];
    if (cfg?.libraryProfileIds?.length) {
      for (const id of cfg.libraryProfileIds) {
        const p = byId.get(id);
        if (p) libraryProfiles.push(p);
      }
    }
    if (!libraryProfiles.length && defaultProfile) libraryProfiles = [defaultProfile];
    const playbackProfile = (cfg?.playbackProfileId && byId.get(cfg.playbackProfileId))
      || libraryProfiles[0] || defaultProfile || null;
    const mergeLabel = cfg ? cfg.mergeLabel !== false : true;
    const libKey = libraryProfiles.map((p) => p.id + ':' + (p.revision || p.accountRevision || p.uid || '')).join('+');
    const pbKey = playbackProfile ? (playbackProfile.id + ':' + (playbackProfile.revision || playbackProfile.accountRevision || playbackProfile.uid || '')) : '';
    const isDefaultLibrary = libraryProfiles.length === 1 && Boolean(defaultProfile) && libraryProfiles[0].id === defaultProfile.id;
    // 曲库缓存键只按实际读取歌单的账号集合决定，避免同账号在不同 DJ 软件/槽位或仅改播放账号时重复全量拉取。
    const libraryKey = isDefaultLibrary ? '' : ('lib:' + libKey + (libraryProfiles.length > 1 ? ':m' + (mergeLabel ? '1' : '0') : ''));
    return {
      hasOverride,
      client: ctx?.client || null,
      slot: ctx?.slot || null,
      libraryProfiles,
      playbackProfile,
      mergeLabel,
      libKey,
      pbKey,
      policyKey: libraryKey,
    };
  }

  try { normalizeStateOwnership(stateRoot()); } catch {}

  function verifierFor(name) {
    const p = registry[name];
    if (p && (typeof p.verifyCookie === 'function' || typeof p.refreshCookie === 'function')) {
      return {verifyCookie: p.verifyCookie, refreshCookie: p.refreshCookie};
    }
    return null;
  }

  function virtualHosts(activeProviders = null) {
    const standalone = standalonePlugins.list();
    const active = activeProviders == null
      ? null
      : new Set([...(activeProviders instanceof Set ? activeProviders : activeProviders), ...standalone]);
    const out = Object.create(null);
    for (const name of Object.keys(registry)) {
      if (active && !active.has(name)) continue;
      const table = registry[name] && registry[name].virtualHosts;
      if (!table || typeof table !== 'object') continue;
      for (const [rawHost, handler] of Object.entries(table)) {
        const host = String(rawHost || '').trim().toLowerCase();
        if (host && typeof handler === 'function' && !Object.hasOwn(out, host)) out[host] = handler;
      }
    }
    return out;
  }

  function virtualHostDomains(activeProviders = null) {
    return Object.keys(virtualHosts(activeProviders)).sort();
  }

  const svc = {
    client, stateDir, sharedDir, api, accounts, audioSettings, unavailablePolicy, unavailableMatcher, slotAccounts, playlistOrder, standalonePlugins, sectionRoutes, feedMatcher, servicesFor, withAccount, withSlotContext,
    slotAccountPolicy, rememberPlaylistOwner, resolvePlaylistOwner, authKindOf, chartIdOf, curatedIdsOf, authFor, verifierFor,
    accountFor, credentialsFor, adoptProvider, setProviderLoader, providerNames, loginAvailable, logoutAvailable, virtualHosts, virtualHostDomains,
    beginSlotLogin, logoutProvider, accountRevisionOf, adoptLogin, attachPlayback, catalogCache,
    syncCatalog, checkExternalSync,
    close() {
      slotLogin.close();
      feedMatcher.close();
      for (const catalog of catalogs.values()) { try { catalog?.close?.(); } catch {} }
      catalogs.clear();
    },
  };
  const feedEngine = createFeedEngine({services: svc, feedMatcher, sectionRoutes});
  svc.feedEngine = feedEngine;
  return svc;
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 64 * 1024) throw Object.assign(new Error('请求体超出大小限制'), {status: 413});
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('请求体必须是 JSON'), {status: 400}); }
}

async function handleWrite({req, res, json, route, normalized, name, provider, services}) {
  if (!normalized) return json(405, {error: '写操作请使用 /v1/providers/<平台>/playlists'});
  const m = /^\/playlists(\/([^/]+))?(\/items)?$/.exec(route);
  if (!m) return json(404, {error: '未知写接口'});
  const id = m[2] && decodeCatalogId(m[2]);
  const body = await readJsonBody(req);
  const op = !id && req.method === 'POST' ? 'create'
    : id && !m[3] && req.method === 'PATCH' ? 'update'
    : id && !m[3] && req.method === 'DELETE' ? 'delete'
    : id && m[3] && req.method === 'POST' ? 'add'
    : id && m[3] && req.method === 'DELETE' ? 'remove' : null;
  if (!op) return json(405, {error: '不支持的写操作'});
  const account = services.authKindOf(name) === 'session'
    ? {...(await services.accountFor(name, {required: true})).account, provider: name} : null;
  return json(200, await services.withAccount(account, () => applyProviderWrite({
    op, provider, cache: services.catalogCache, providerName: name,
    accountRevision: services.accountRevisionOf?.(name) ?? null,
    playlistId: id, name: body.name, patch: {description: body.description}, trackIds: body.ids ?? body.tracks,
  })));
}

const ERR_STATUS = {
  INVALID_ARGUMENT: 400, UNSUPPORTED_CAPABILITY: 501, UNSUPPORTED: 501,
  NOT_FOUND: 404, ACCESS_DENIED: 403, UPSTREAM_RISK_CONTROL: 429, PLAYBACK_UNAVAILABLE: 403,
};

function catalogHandler(services) {
  return async (req, res) => {
    const json = (status, value) => { res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'}); res.end(JSON.stringify(value)); };
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const url = catalogURL(req);
      if (!url) return json(403, {error: '拒绝外部来源'});
      const write = ['POST', 'PATCH', 'DELETE'].includes(req.method);
      if (req.method !== 'GET' && req.method !== 'HEAD' && !write) return json(405, {error: '不支持的请求方法'});
      if (url.pathname === '/v1/providers') return json(200, services.providerNames);
      const cap = /^\/v1\/(providers\/)?([a-z0-9-]+)\/capabilities$/.exec(url.pathname);
      if (cap) {
        try { return json(200, capabilitiesOf(cap[2], services.servicesFor(cap[2], Boolean(cap[1])).provider)); }
        catch (error) { if (error.status === 404) return json(404, {error: '未知音乐平台'}); throw error; }
      }
      const match = /^\/v1\/(providers\/)?([a-z0-9-]+)(\/.*)$/.exec(url.pathname);
      if (!match) return json(404, {error: '未知接口'});
      const [, normalized, name, route] = match;
      const {catalog, provider} = services.servicesFor(name, Boolean(normalized));
      if (write) return await handleWrite({req, res, json, route, normalized: Boolean(normalized), name, provider, services});
      if (route === '/session') {
        pagination(url.searchParams, route);
        await services.accountFor(name, {required: true});
        return json(200, {connected: true, provider: name});
      }
      if (route === '/me/playlists') {
        const {limit, offset} = pagination(url.searchParams, route);
        if (!provider.getUserPlaylists) return json(501, {error: '此平台未提供个人曲库'});
        const {account} = await services.accountFor(name, {required: true});
        return json(200, await services.withAccount({...account, provider: name}, () => catalog.userPlaylists(account.uid, {limit, offset})));
      }
      return await readCatalog({
        req, res, json, url, route, catalog, provider, audioSettings: services.audioSettings,
        resolvePlayback: async (id) => {
          let account = null;
          if (services.authKindOf(name) === 'session') {
            const ctx = await services.accountFor(name, {required: false});
            account = ctx.authenticated && ctx.account ? {...ctx.account, provider: name} : null;
          }
          const level = services.audioSettings?.levelFor?.() || 'lossless';
          const allowLow = services.audioSettings?.allowLow?.() === true;
          const opts = {authenticated: Boolean(account), level, allowLow};
          const run = (fn) => services.withAccount(account, fn);
          return services.unavailableMatcher.resolveWithFallback({
            provider, providerName: name, rawId: id, opts, run,
            resolveOriginal: () => run(() => provider.resolvePlayback(id, opts)),
          });
        },
      });
    } catch (error) {
      if (res.headersSent || res.destroyed) { if (!res.destroyed) res.destroy(); return; }
      if (error.code === 'LOGIN_REQUIRED') {
        const platform = error.platform || (services.providerNames || [])[0] || 'catalog';
        res.setHeader('WWW-Authenticate', 'Bridge realm="' + platform + '"');
        return json(401, {code: 'login_required', connect: '/connect/' + platform, error: '请在当前应用中重新登录 ' + platform});
      }
      const status = error.status || ERR_STATUS[error.code] || 502;
      json(status, {error: status === 502 ? '上游服务或媒体暂时不可用' : error.message});
    }
  };
}

module.exports = {createServices, httpServer: (services) => http.createServer(catalogHandler(services)), catalogHandler};
