'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const childProcess = require('node:child_process');
const os = require('node:os');
const {discoverEntryModules} = require('../entries');
const {startPluginHost} = require('../index');
const {installedPlugins, loadPlugin, buildRegistry, resolvePluginFile, installPluginBuffer} = require('../plugins');
const {createTransport, stateRoot} = require('../transport');
const {createAudioSettingsStore} = require('../catalog/audio-settings');
const {createUnavailablePolicyStore} = require('../catalog/unavailable-policy');
const {createSlotAccountsStore} = require('../accounts/slot-accounts');
const {createPlaylistOrderStore} = require('../catalog/playlist-order');
const {createSectionRoutesStore} = require('../section-routes');
const {createStandalonePluginsStore} = require('../standalone-plugins');
const {collectPlaylistSnapshot} = require('../catalog/cache');
const {createRecoveryEngine} = require('../system/recovery');
const {createPlatformIntegration, winSystemPath} = require('../system/integration');
const {createClientPathsStore} = require('../system/client-paths');
const {createMacHelperClient} = require('../system/macos-helper');
const {createMacNetExtClient} = require('../system/macos-netext');
const {createPanelServer} = require('./server');
const {recordDiagnostic} = require('../diagnostics');
const {bundledMediaTool} = require('../catalog/media-tools');

const CLIENTS = ['djay', 'rekordbox', 'serato', 'traktor', 'virtualdj', 'crossdj'];
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const tryRequire = (id) => { try { return require(id); } catch { return null; } };
const AUX_SLOT = /^(?:vhost|ext)-/;

function auxSlotFor(prefix, id) {
  const clean = String(id || '').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'plugin';
  return (prefix + '-' + clean).slice(0, 32).replace(/-+$/, '');
}

async function autoBindInstalledPlugin({bindings, plugin, candidates = [], focusClient = null, standalonePlugins = null, registry = null} = {}) {
  if (!plugin?.id) return {bound: [], alreadyBound: false};
  const current = bindings && typeof bindings.current === 'function' ? bindings.current() : null;
  if (current) {
    for (const client of CLIENTS) {
      if (!current.hasClient(client)) continue;
      if (current.list(client).some((item) => item.provider === plugin.id)) {
        return {bound: [], alreadyBound: true};
      }
    }
  }
  if (standalonePlugins?.has?.(plugin.id)) {
    return {bound: [], alreadyBound: true};
  }
  const uniqueClients = [];
  const pushClient = (c) => {
    if (c && CLIENTS.includes(c) && !uniqueClients.includes(c)) uniqueClients.push(c);
  };
  if (focusClient && candidates.includes(focusClient)) pushClient(focusClient);
  for (const c of candidates) pushClient(c);
  if (current) {
    for (const c of CLIENTS) if (current.hasClient(c)) pushClient(c);
  }
  const hasVHosts = Array.isArray(plugin.virtualHostDomains) && plugin.virtualHostDomains.length > 0;
  if (!uniqueClients.length) {
    if ((plugin.virtualHostOnly || hasVHosts) && typeof standalonePlugins?.enable === 'function') {
      standalonePlugins.enable(plugin.id);
      return {bound: [{client: null, slot: auxSlotFor('vhost', plugin.id), kind: 'standalone-virtual-host'}], alreadyBound: false};
    }
    return {bound: [], alreadyBound: false, skippedReason: 'NO_CLIENT'};
  }
  if (!bindings || typeof bindings.upsertClientSlots !== 'function') {
    return {bound: [], alreadyBound: false};
  }

  const pickPrimary = () => {
    if (focusClient && focusClient !== 'virtualdj' && uniqueClients.includes(focusClient)) return focusClient;
    const boundManaged = uniqueClients.find((c) => c !== 'virtualdj' && current.hasClient(c));
    if (boundManaged) return boundManaged;
    const anyManaged = uniqueClients.find((c) => c !== 'virtualdj');
    return anyManaged || uniqueClients[0];
  };

  if (plugin.virtualHostOnly) {
    const target = pickPrimary();
    const slot = auxSlotFor('vhost', plugin.id);
    await bindings.upsertClientSlots({client: target, slots: {[slot]: plugin.id}});
    return {bound: [{client: target, slot, kind: 'virtual-host'}], alreadyBound: false};
  }

  const entryRegistry = registry || discoverEntryModules();
  const planned = [];
  for (const client of uniqueClients) {
    const supported = entryRegistry?.slotsForClient?.(client) || ['one', 'two'];
    const existing = supported.map((slot) => ({slot, bound: current.hasClient(client) ? current.get(client, slot) : null}));
    if (existing.some((item) => item.bound?.provider === plugin.id)) continue;
    const free = existing.find((item) => !item.bound);
    if (free) planned.push({client, slot: free.slot, kind: 'catalog'});
  }

  const bound = [];
  if (planned.length) {
    for (const item of planned) {
      try {
        await bindings.upsertClientSlots({client: item.client, slots: {[item.slot]: plugin.id}});
        bound.push(item);
      } catch {}
    }
    if (bound.length) return {bound, alreadyBound: false};
  }

  const target = pickPrimary();
  const slot = auxSlotFor(hasVHosts ? 'vhost' : 'ext', plugin.id);
  try {
    await bindings.upsertClientSlots({client: target, slots: {[slot]: plugin.id}});
    return {bound: [{client: target, slot, kind: hasVHosts ? 'virtual-host' : 'extra'}], alreadyBound: false};
  } catch (err) {
    return {bound: [], alreadyBound: false, skippedReason: err?.code || 'BIND_FAILED'};
  }
}

const start = (options = {}) => startPluginHost({
  ...options,
  root: options.root || path.resolve(process.env.BRIDGE_STATE_DIR || REPO_ROOT),
});

function flags(argv) {
  const parsed = {port: 0, open: true, purge: false};
  for (let i = 1; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === '--port') parsed.port = Number(argv[++i]);
    else if (t === '--no-open') parsed.open = false;
    else if (t === '--purge-data') parsed.purge = true;
    else throw new Error('无法识别的参数：' + t);
  }
  if (!Number.isInteger(parsed.port) || parsed.port < 0 || parsed.port > 65535) throw new Error('面板端口无效');
  return parsed;
}

function openPanel(url) {
  const platform = os.platform();
  const cmd = platform === 'win32' ? winSystemPath('rundll32.exe')
    : platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
  const args = platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  childProcess.execFile(cmd, args, {windowsHide: true}, (error) => {
    // 原始错误包含一次性面板链接，只记录错误码。
    if (error) console.error('打开控制面板失败（' + error.code + '），请检查默认浏览器后从串流桥菜单重试。');
  });
}

function openFolder(dir) {
  fs.mkdirSync(dir, {recursive: true});
  if (process.platform === 'win32') {
    const winDir = path.win32.resolve(dir);
    const explorer = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    const cmd = fs.existsSync(explorer) ? explorer : 'explorer.exe';
    const child = childProcess.spawn(cmd, [winDir], {detached: true, stdio: 'ignore', windowsHide: false});
    child.on('error', () => {});
    child.unref();
    return;
  }
  const cmd = process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
  const child = childProcess.spawn(cmd, [dir], {detached: true, stdio: 'ignore'});
  child.on('error', () => {});
  child.unref();
}

function resolveSharedDir(root) {
  const localShared = path.join(root, 'shared');
  if (fs.existsSync(localShared)) return localShared;
  const appShared = path.join(stateRoot(), 'shared');
  return fs.existsSync(appShared) ? appShared : localShared;
}

function bindingApi(store, root) {
  if (typeof store?.current !== 'function') return null;
  const checkRev = (expected) => {
    const current = store.current();
    if (current.revision !== expected) throw Object.assign(new Error('设置已更改，请重新加载设置后再试。'), {status: 409, code: 'REVISION_MISMATCH'});
    return current;
  };
  return {
    providers: () => (root ? installedPlugins(root).map(({id, displayName, authKind}) => ({id, displayName, authKind})) : []),
    unloaded: () => store.unloaded(),
    snapshot() {
      const current = store.current();
      return {
        revision: current.revision,
        clients: CLIENTS.filter((c) => current.hasClient(c)).map((client) => ({
          client,
          slots: current.list(client).map((i) => ({slot: i.slot, providerId: i.provider, bindingRevision: i.bindingRevision})),
        })),
      };
    },
    async write(client, slot, providerId, expectedRevision) {
      const current = checkRev(expectedRevision);
      if (typeof store.upsertSlot === 'function') {
        const saved = await store.upsertSlot({client, slot, provider: providerId, expectedRevision});
        return {revision: store.current().revision, slot: saved.slot, providerId, bound: saved.bound};
      }
      const item = current.get(client, slot);
      if (!item) throw Object.assign(new Error('这个入口还没有连接曲库。'), {status: 404, code: 'SLOT_NOT_FOUND'});
      const saved = await store.writeSlot({client, slot, provider: providerId, expectedBindingId: item.bindingId, expectedBindingRevision: item.bindingRevision});
      return {revision: store.current().revision, slot: saved.slot, providerId, bound: saved.bound};
    },
    async writeClient(client, slots, expectedRevision) {
      checkRev(expectedRevision);
      if (typeof store.upsertClientSlots === 'function') {
        const saved = await store.upsertClientSlots({client, slots, expectedRevision});
        return {revision: store.current().revision, client, slots: saved.slots};
      }
      let rev = expectedRevision;
      for (const [slot, providerId] of Object.entries(slots)) rev = (await this.write(client, slot, providerId, rev)).revision;
      return {revision: rev, client, slots};
    },
  };
}

function accountApi(root, store, services) {
  const loaded = tryRequire('../../bridge/accounts/store');
  const verifier = tryRequire('../../bridge/accounts/verify');
  const sharedDir = resolveSharedDir(root);
  const pluginsDir = path.join(root, 'plugins');
  const qrSessions = new Map();
  let lastVerifyState = null;

  const storeFor = (id) => (loaded ? loaded.accountStore(path.join(root, '.state', 'accounts'), {sharedDir, provider: id}) : null);
  const clientsFor = (id) => (bindingApi(store, root)?.snapshot().clients.filter((c) => c.slots.some((s) => s.providerId === id)).map((c) => c.client) || []);
  const invalidateCache = (id) => services?.catalogCache?.invalidateProvider?.(id, {reason: 'account'});
  const sleepAbort = (ms, signal) => new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; signal?.removeEventListener('abort', onAbort); resolve(); } };
    const timer = setTimeout(done, ms);
    const onAbort = () => { clearTimeout(timer); done(); };
    signal?.addEventListener('abort', onAbort);
  });
  function knownProviders() {
    const map = new Map();
    for (const i of installedPlugins(root)) {
      if ((i.virtualHostOnly || i.authKind === 'none') && !(i.loginMethods && i.loginMethods.length)) continue;
      map.set(i.id, {id: i.id, displayName: i.displayName, loginMethods: i.loginMethods || []});
    }
    try {
      for (const name of fs.readdirSync(sharedDir)) {
        if (!name.endsWith('-account.json')) continue;
        const id = name.slice(0, -'-account.json'.length);
        if (/^[a-z0-9-]{2,32}$/.test(id) && !map.has(id)) map.set(id, {id, displayName: id, loginMethods: []});
      }
    } catch {}
    return [...map.values()];
  }

  function loadAuthAdapter(providerId) {
    const file = resolvePluginFile(pluginsDir, providerId);
    if (!file) throw Object.assign(new Error('未找到对应的曲库插件'), {status: 404, code: 'PLUGIN_MISSING'});
    const plugin = loadPlugin(file);
    if (typeof plugin.createAuth !== 'function') {
      throw Object.assign(new Error('这个插件不支持扫码登录，请选择「导入 Cookie」。'), {status: 501, code: 'QR_UNSUPPORTED'});
    }
    const authMod = tryRequire('../../bridge/accounts/auth');
    const auth = plugin.createAuth({
      api: services?.api,
      accounts: storeFor(providerId),
      helpers: {auth: authMod || undefined},
    });
    if (!auth || typeof auth.beginLogin !== 'function' || typeof auth.checkLogin !== 'function') {
      throw Object.assign(new Error('这个插件不支持扫码登录，请选择「导入 Cookie」。'), {status: 501, code: 'QR_UNSUPPORTED'});
    }
    return auth;
  }

  function dropQrSession(sessionId) {
    const sess = qrSessions.get(sessionId);
    if (!sess) return;
    clearTimeout(sess.reapTimer);
    sess.cancelled = true;
    try { sess.abort.abort(); } catch {}
    qrSessions.delete(sessionId);
  }

  function finishQrSession(sess, status, message, extra = {}) {
    if (!sess || sess.done) return;
    sess.done = true;
    sess.status = status;
    if (message) sess.message = message;
    if (extra.profile) sess.profile = extra.profile;
    if (status === 'authorized' || status === 'cancelled' || status === 'expired' || status === 'error') {
      sess.qrimg = null;
    }
    sess.reapTimer = setTimeout(() => dropQrSession(sess.id), 30_000);
    sess.reapTimer.unref?.();
  }

  async function saveProfileInternal(providerId, {profileId, label, cookie, uid: hintUid = '', nick: hintNick = '', activate = true} = {}) {
    if (!loaded) throw Object.assign(new Error('当前模式无法保存账号。'), {status: 501, code: 'UNSUPPORTED'});
    const trimmed = String(cookie || '').trim();
    if (!trimmed || /[\r\n]/.test(trimmed)) throw Object.assign(new Error('请将 Cookie 粘贴为一行，内容不能为空。'), {status: 400, code: 'BAD_COOKIE'});
    let uid = hintUid ? String(hintUid) : '', nick = hintNick ? String(hintNick) : '';
    let finalCookie = trimmed, status = 'valid', verifiedAt = null, refreshedAt = null;
    if (typeof verifier?.verifyAndRefreshCookie === 'function') {
      const check = await verifier.verifyAndRefreshCookie(providerId, trimmed, {
        api: services?.api, allowDirect: true, pluginsDir,
      });
      if (check.status === 'expired') throw Object.assign(new Error('Cookie 验证失败。' + (check.reason || '登录已过期，请重新登录。')), {status: 400, code: 'INVALID_COOKIE'});
      if (check.status === 'valid' || check.status === 'refreshed') {
        uid = check.uid || uid; nick = check.nick || nick; finalCookie = check.cookie || trimmed; status = check.status;
        verifiedAt = new Date().toISOString();
        if (status === 'refreshed') refreshedAt = verifiedAt;
      } else if (check.status === 'unknown') status = 'unknown';
    }
    const api = storeFor(providerId);
    const common = {cookie: finalCookie, status, expired: false, verifiedAt, refreshedAt};
    const saved = profileId
      ? api.updateProfile(providerId, profileId, {...common, ...(label?.trim() ? {label: label.trim()} : {}), ...(uid ? {uid} : {}), ...(nick ? {nick} : {}), lastCheckReason: null})
      : api.addProfile(providerId, {...common, label: label?.trim() || nick || (uid ? '账号 ' + uid : '新账号'), uid, nick}, {activate, forceNew: true});
    if (profileId && activate) api.switchProfile(providerId, profileId);
    invalidateCache(providerId);
    return saved;
  }

  return {
    list() {
      if (!loaded) return [];
      return knownProviders().map(({id: providerId, displayName, loginMethods}) => {
        const api = storeFor(providerId);
        const listed = api?.listProfiles?.(providerId) || {activeId: null, profiles: []};
        return {providerId, displayName, loginMethods, signedIn: Boolean(api?.currentProvider(providerId)), activeProfileId: listed.activeId, profiles: listed.profiles, clients: clientsFor(providerId)};
      });
    },
    lastVerify: () => lastVerifyState,
    async startLogin(providerId, {method = '', label = '', activate = true} = {}) {
      if (!loaded) throw Object.assign(new Error('当前模式无法保存账号。'), {status: 501, code: 'UNSUPPORTED'});
      for (const existing of [...qrSessions.values()]) {
        if (existing.providerId === providerId && !existing.done) dropQrSession(existing.id);
      }
      const auth = loadAuthAdapter(providerId);
      const abort = new AbortController();
      const deadline = Date.now() + 180_000;
      const started = await auth.beginLogin({method: method || undefined, deadline, signal: abort.signal});
      const qrimg = started?.qrimg || started?.image || null;
      if (!qrimg) throw Object.assign(new Error('未能获取登录二维码，请刷新后重试。'), {status: 502, code: 'QR_UNAVAILABLE'});
      const id = randomUUID();
      const flow = {
        ...started,
        key: started.key,
        method: started.method || method || 'qr',
        image: qrimg,
        qrimg,
        deadline: started.deadline || deadline,
        signal: abort.signal,
        provider: providerId,
      };
      const sess = {
        id, providerId, method: flow.method, label: String(label || '').trim(), activate: activate !== false,
        status: 'waiting', message: started.message || '请用手机扫码并确认登录。', qrimg,
        expiresAt: flow.deadline, abort, done: false, cancelled: false, profile: null, reapTimer: null,
      };
      qrSessions.set(id, sess);
      (async () => {
        let consecutiveNetErrors = 0;
        while (!sess.done && !sess.cancelled && !abort.signal.aborted) {
          if (Date.now() >= flow.deadline) { finishQrSession(sess, 'expired', '二维码已过期，请刷新后重试。'); return; }
          let state;
          try { state = await auth.checkLogin(flow); consecutiveNetErrors = 0; }
          catch (err) {
            if (sess.cancelled || abort.signal.aborted) return finishQrSession(sess, 'cancelled', '已取消登录');
            const isNetErr = err instanceof TypeError
              || err?.name === 'TimeoutError'
              || /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket|timeout/i.test(String(err?.cause?.code || err?.code || err?.message || ''));
            if (!isNetErr || ++consecutiveNetErrors >= 5) {
              console.error('[qr-login] ' + providerId + ': ' + (err?.code || 'ERROR') + ' ' + (err?.message || ''));
              return finishQrSession(sess, 'error', err?.message || '扫码登录失败，请刷新二维码后重试。');
            }
            sess.message = '网络波动，正在重试（' + consecutiveNetErrors + '/5）…';
            await sleepAbort(1500, abort.signal);
            continue;
          }
          if (sess.cancelled || abort.signal.aborted) return finishQrSession(sess, 'cancelled', '已取消登录');
          const st = state?.status;
          if (st === 'rotated' && (state.qrimg || state.image)) {
            sess.qrimg = flow.qrimg = flow.image = state.qrimg || state.image;
            if (state.key) flow.key = state.key;
            sess.status = 'waiting';
            sess.message = state.message || '二维码已更新，请重新扫码。';
          } else if (st === 'scanned') {
            sess.status = 'scanned';
            sess.message = state.message || '请在手机上确认登录。';
          } else if (st === 'waiting') {
            sess.status = 'waiting';
            if (state.message) sess.message = state.message;
          } else if (st === 'authorized') {
            if (!state.account?.cookie) return finishQrSession(sess, 'error', '扫码成功，但登录信息无效。请刷新二维码后重试。');
            try {
              const saved = await saveProfileInternal(providerId, {
                label: sess.label,
                cookie: state.account.cookie,
                uid: state.account.uid || '',
                nick: state.account.nick || '',
                activate: sess.activate,
              });
              return finishQrSession(sess, 'authorized', '登录成功！', {profile: saved});
            } catch (err) {
              return finishQrSession(sess, 'error', err.message || '未能保存账号，请重新扫码登录。');
            }
          } else if (st === 'refused' || st === 'cancelled') {
            return finishQrSession(sess, 'cancelled', state.message || '已在手机上取消登录。');
          } else if (st === 'expired') {
            return finishQrSession(sess, 'expired', state.message || '二维码已过期，请刷新后重试。');
          }
          await sleepAbort(flow.longPoll ? 150 : 1200, abort.signal);
        }
      })().catch((err) => finishQrSession(sess, 'error', err?.message || '扫码登录失败，请重试。'));
      return {sessionId: id, providerId, method: sess.method, status: sess.status, message: sess.message, qrimg: sess.qrimg, expiresAt: sess.expiresAt};
    },
    pollLogin(providerId, sessionId) {
      const sess = qrSessions.get(sessionId);
      if (!sess || sess.providerId !== providerId) {
        throw Object.assign(new Error('本次登录已结束，请刷新二维码后重试。'), {status: 404, code: 'LOGIN_SESSION_GONE'});
      }
      return {
        sessionId: sess.id, providerId: sess.providerId, method: sess.method,
        status: sess.status, message: sess.message, qrimg: sess.qrimg,
        expiresAt: sess.expiresAt, profile: sess.profile,
      };
    },
    cancelLogin(providerId, sessionId) {
      const sess = qrSessions.get(sessionId);
      if (sess && sess.providerId === providerId) dropQrSession(sessionId);
      return {cancelled: true};
    },
    close() {
      for (const id of [...qrSessions.keys()]) dropQrSession(id);
    },
    async verify(providerId) {
      if (!loaded || typeof verifier?.verifyStoredAccounts !== 'function') return [];
      const providers = providerId ? [providerId] : knownProviders().map((p) => p.id);
      const results = await verifier.verifyStoredAccounts(
        {accounts: storeFor(providers[0] || 'default'), api: services?.api, providerNames: providers, pluginsDir},
        {allowDirect: true, providers, log: (line) => console.log(line)},
      );
      lastVerifyState = {at: new Date().toISOString(), results};
      for (const item of results) if (item.refreshed || item.status === 'expired') invalidateCache(item.provider);
      return results;
    },
    async addProfile(providerId, payload = {}) {
      return saveProfileInternal(providerId, payload);
    },
    async switchProfile(providerId, profileId) {
      if (!loaded) throw Object.assign(new Error('当前模式不支持切换账号'), {status: 501, code: 'UNSUPPORTED'});
      const active = storeFor(providerId).switchProfile(providerId, profileId);
      invalidateCache(providerId);
      return active;
    },
    async removeProfile(providerId, profileId) {
      if (!loaded) throw Object.assign(new Error('当前模式不支持删除账号'), {status: 501, code: 'UNSUPPORTED'});
      const result = storeFor(providerId).removeProfile(providerId, profileId);
      services?.slotAccounts?.pruneProfile?.(profileId);
      invalidateCache(providerId);
      return result;
    },
    async logout(providerId) {
      const affected = clientsFor(providerId);
      if (loaded && /^[a-z0-9-]{2,32}$/.test(providerId)) { storeFor(providerId).expireProviderIfRevision(providerId); invalidateCache(providerId); }
      return {affected, providerId};
    },
  };
}

async function runMaintenance(argv) {
  const command = argv[0];
  const options = command === 'panel' ? flags(argv) : {purge: argv.includes('--purge-data')};
  const root = path.resolve(process.env.BRIDGE_STATE_DIR || REPO_ROOT);
  const sharedDir = resolveSharedDir(root);
  const stateDir = path.join(root, '.state', 'recovery');
  const recovery = createRecoveryEngine({stateDir, mode: 'managed'});
  let host = null;
  const registry = discoverEntryModules();
  const clientPaths = createClientPathsStore(path.join(sharedDir, 'client-paths.json'));
  const standalonePluginsFallback = createStandalonePluginsStore(path.join(sharedDir, 'standalone-plugins.json'));
  const activeBoundProviders = () => {
    const names = new Set((services?.standalonePlugins || standalonePluginsFallback).list());
    const live = host?.bindings?.current?.();
    if (live) {
      for (const client of CLIENTS) {
        if (!live.hasClient(client)) continue;
        for (const item of live.list(client)) if (item?.provider) names.add(item.provider);
      }
    }
    return names;
  };
  const extraDomains = () => services?.virtualHostDomains?.(activeBoundProviders()) || [];
  const allowedDomains = () => registry.permittedDomains({clients: CLIENTS, extraDomains: extraDomains()});
  const networkPlan = () => registry.networkPlan(host?.bindings.current(), {clients: CLIENTS, extraDomains: extraDomains()});
  const pkgVersion = tryRequire('../../../package.json')?.version || '1.0.0';
  const macHelper = process.platform === 'darwin'
    ? createMacHelperClient({stateDir, version: pkgVersion})
    : null;
  const macNetExt = process.platform === 'darwin'
    ? createMacNetExtClient({stateDir, rootDir: root})
    : null;
  const integration = createPlatformIntegration({
    stateDir, rootDir: root, sharedDir, installDir: REPO_ROOT, recovery, networkPlan, certDomains: allowedDomains, hostsDomains: allowedDomains, macHelper,
  });

  if (command === '--restore') {
    const r = await recovery.recoverOrphans();
    console.log(JSON.stringify({ok: r.ok !== false && r.status !== 409, status: r.status || 200, code: r.code || null, recovered: r.recovered || []}));
    if (r.status === 409) process.exitCode = 1;
    return;
  }
  if (command === '--uninstall') {
    const r = await recovery.uninstall({removeUserData: options.purge === true});
    if (macHelper) {
      const st = await macHelper.status().catch(() => null);
      if (st?.installed) await macHelper.uninstall().catch(() => {});
    }
    if (macNetExt) {
      await macNetExt.deactivate().catch(() => {});
    }
    console.log(JSON.stringify({ok: r.ok === true}));
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (command !== 'panel') throw new Error('用法：node cli.js panel [--port 0] [--no-open]');

  const recovered = await recovery.recoverOrphans();
  if (recovered.status === 409) { console.error(recovered.message); process.exitCode = 1; return; }
  if (recovered.report?.failed.length) console.error('部分孤立设置未能自动恢复，可在面板里再次还原');

  let services, credentialTransport = {};
  const serviceMod = tryRequire('../../bridge/service');
  if (serviceMod) {
    services = serviceMod.createServices('generic', {stateDir: path.join(root, '.state', 'host'), sharedDir});
    const catalogBase = process.env.BRIDGE_CATALOG_API || 'http://127.0.0.1:3000';
    if (typeof services.credentialsFor === 'function') {
      credentialTransport = {
        transport: (name) => createTransport({base: catalogBase, credentials: () => services.credentialsFor(name)}),
        pluginOptions: (name) => ({cookieProvider: () => services.credentialsFor(name)}),
      };
    }
  }
  try { host = await startPluginHost({root, sharedDir, services, port: 17650, quiet: true, allowEmpty: true, ...credentialTransport}); }
  catch (e) { console.error('曲库宿主未启动：' + e.message); }

  const accountsManager = accountApi(root, host?.bindings, services);
  const audioSettings = services?.audioSettings || createAudioSettingsStore(path.join(sharedDir, 'audio-settings.json'));
  const unavailablePolicy = services?.unavailablePolicy || createUnavailablePolicyStore(path.join(sharedDir, 'unavailable-policy.json'));
  const slotAccounts = services?.slotAccounts || createSlotAccountsStore(path.join(sharedDir, 'slot-accounts.json'));
  const playlistOrder = services?.playlistOrder || createPlaylistOrderStore(path.join(sharedDir, 'playlist-order.json'));
  const sectionRoutes = services?.sectionRoutes || createSectionRoutesStore(path.join(sharedDir, 'section-routes.json'));
  const feedEngine = services?.feedEngine || null;
  const feedMatcher = services?.feedMatcher || null;
  const standalonePlugins = services?.standalonePlugins || standalonePluginsFallback;
  const gwCtrlMod = tryRequire('../../bridge/gateways/controller');
  const gateway = gwCtrlMod?.createGatewayController
    ? gwCtrlMod.createGatewayController({
      root, stateDir, sharedDir, cliPath: path.join(REPO_ROOT, 'cli.js'),
      host, services, integration, networkPlan, registry, macHelper, macNetExt,
    })
    : {
      status: async () => ({supported: false, running: false, managedByPanel: false, domains: [], needsGateway: false, reason: '当前运行模式不含第三方流媒体入口模块'}),
      start: async () => { throw Object.assign(new Error('当前运行模式不含流媒体替换网关模块'), {status: 501, code: 'GATEWAY_UNSUPPORTED'}); },
      stop: async () => ({status: 'pass', already: true}),
    };

  const pluginsDir = path.join(root, 'plugins');
  try { fs.mkdirSync(pluginsDir, {recursive: true}); } catch {}

  function discoverClientIds(hint = null) {
    if (Array.isArray(hint) && hint.length) return hint.filter((c) => CLIENTS.includes(c));
    try {
      const {installedClients} = require('../system/installed-clients');
      return [...new Set(installedClients(undefined, {sharedDir}).map((e) => e.profile).filter((c) => CLIENTS.includes(c)))];
    } catch { return []; }
  }

  async function installPlugin(payload, installOpts = {}) {
    const saved = await installPluginBuffer(pluginsDir, payload);
    let hostReloaded = false;
    let gatewayReloaded = false;
    let needsGatewayRestart = false;
    let needsGatewayRefresh = false;
    let autoBound = [];
    let alreadyBound = false;
    let autoBindSkippedReason = null;

    if (!saved.unchanged && typeof host?.reloadPlugin === 'function') {
      try { hostReloaded = await host.reloadPlugin(saved.id); }
      catch (err) { console.error('[plugin-reload] ' + saved.id + '：' + err.message); }
    }

    if (installOpts?.autoBind !== false && (host?.bindings || standalonePlugins)) {
      const boundResult = await autoBindInstalledPlugin({
        bindings: host?.bindings,
        plugin: saved,
        candidates: discoverClientIds(installOpts?.clients),
        focusClient: installOpts?.focusClient || null,
        standalonePlugins,
        registry,
      });
      autoBound = boundResult.bound || [];
      alreadyBound = Boolean(boundResult.alreadyBound);
      autoBindSkippedReason = boundResult.skippedReason || null;
      if (autoBound.some((b) => b.client === null) && typeof host?.ensurePlugin === 'function') {
        try { await host.ensurePlugin(saved.id, {fresh: !saved.unchanged}); }
        catch (err) { console.error('[plugin-load] ' + saved.id + '：' + err.message); }
      }
      if (autoBound.length) hostReloaded = true;
    }

    const gwState = await gateway.status().catch(() => null);
    if (gwState?.running) {
      if (gwState.needsRefresh) {
        needsGatewayRefresh = true;
      } else if (!saved.unchanged || autoBound.length) {
        if (typeof gateway.reloadInProcess === 'function') {
          try { gatewayReloaded = await gateway.reloadInProcess(); } catch {}
        }
        if (!gatewayReloaded) needsGatewayRestart = true;
      }
    }
    return {
      ...saved, hostReloaded, gatewayReloaded, needsGatewayRestart, needsGatewayRefresh,
      autoBound, alreadyBound, autoBindSkippedReason,
    };
  }

  async function setPluginBinding({providerId, enabled, focusClient = null, clients = null} = {}) {
    if (!host?.bindings) throw Object.assign(new Error('曲库宿主未就绪'), {status: 503, code: 'HOST_UNAVAILABLE'});
    const installed = installedPlugins(root).find((p) => p.id === providerId);
    if (!installed && enabled) throw Object.assign(new Error('未找到对应的插件文件'), {status: 404, code: 'PLUGIN_MISSING'});
    const current = host.bindings.current();
    const changed = [];
    if (enabled) {
      const res = await autoBindInstalledPlugin({
        bindings: host.bindings,
        plugin: installed,
        candidates: discoverClientIds(clients),
        focusClient,
        standalonePlugins,
        registry,
      });
      changed.push(...(res.bound || []));
      if (changed.some((b) => b.client === null) && typeof host?.ensurePlugin === 'function') {
        await host.ensurePlugin(providerId);
      }
    } else {
      for (const client of CLIENTS) {
        if (!current.hasClient(client)) continue;
        const toClear = {};
        for (const item of current.list(client)) {
          if (item.provider === providerId && AUX_SLOT.test(item.slot)) {
            toClear[item.slot] = null;
          }
        }
        if (Object.keys(toClear).length) {
          await host.bindings.upsertClientSlots({client, slots: toClear});
          for (const slot of Object.keys(toClear)) changed.push({client, slot, bound: false});
        }
      }
      if (standalonePlugins.disable(providerId).changed) {
        changed.push({client: null, slot: auxSlotFor('vhost', providerId), bound: false});
      }
    }
    return {providerId, enabled: Boolean(enabled), changed};
  }

  await recordDiagnostic(stateDir, {
    kind: 'panel', action: 'start', status: host ? 'pass' : 'fail',
    ffmpegBundled: Boolean(bundledMediaTool('ffmpeg')), ffprobeBundled: Boolean(bundledMediaTool('ffprobe')),
  });

  const startupVerification = accountsManager.verify().then((results) => {
    const failedCount = results.filter((r) => ['expired', 'unknown', 'error', 'fail'].includes(r.status)).length;
    recordDiagnostic(stateDir, {kind: 'panel', action: 'verify', status: failedCount ? 'fail' : 'pass', count: results.length, failedCount});
  }, (error) => {
    recordDiagnostic(stateDir, {kind: 'panel', action: 'verify', status: 'fail', code: error.code});
    console.error('启动时账号自检失败，请在面板中重新校验。');
  });
  async function syncCatalog() {
    return services?.syncCatalog?.() || {at: new Date().toISOString()};
  }

  async function listProviderPlaylists(providerId, {refresh = false} = {}) {
    if (!services) return {signedIn: false, items: []};
    let provider = null;
    let tempProvider = null;
    try { provider = services.servicesFor(providerId, true)?.provider || null; } catch {}
    if (!provider) {
      const file = resolvePluginFile(pluginsDir, providerId);
      if (!file) return {signedIn: false, items: []};
      const loaded = loadPlugin(file);
      const reg = buildRegistry([loaded], services.api, {cookieProvider: () => services.credentialsFor(providerId)});
      tempProvider = provider = reg[loaded.name] || null;
      if (provider && typeof services.adoptProvider === 'function') {
        services.adoptProvider(providerId, provider);
        tempProvider = null;
      }
    }
    try {
      if (!provider || typeof provider.getUserPlaylists !== 'function') return {signedIn: false, items: []};
      const auth = await services.accountFor(providerId, {required: false});
      if (!auth?.authenticated || !auth.account?.uid) return {signedIn: false, items: []};
      const uid = String(auth.account.uid);
      const rev = auth.accountRevision || services.accountRevisionOf?.(providerId) || '';
      if (refresh) {
        services.catalogCache?.invalidate?.({provider: providerId, accountRevision: rev, kinds: ['library']});
        try { provider.invalidateCache?.({provider: providerId, reason: 'sync'}); } catch {}
      }
      const load = (signal) => services.withAccount({...auth.account, provider: providerId}, () =>
        collectPlaylistSnapshot((page) => provider.getUserPlaylists(uid, {...page, signal}), {pageSize: 100, signal}));
      const snapshot = services.catalogCache?.read
        ? await services.catalogCache.read({
          provider: providerId, accountRevision: rev, kind: 'library',
          rawResourceId: 'panel:' + uid, query: 'panel', offset: 0, limit: 1, load,
        })
        : await load();
      const items = (snapshot?.items || []).map((row) => ({
        id: String(row.id ?? row.uuid ?? ''),
        title: String(row.title || row.name || '未命名歌单'),
        trackCount: Number(row.trackCount ?? row.numberOfTracks ?? 0) || 0,
        createdAt: row.createdAt || null,
        updatedAt: row.trackUpdatedAt || row.updatedAt || row.createdAt || null,
        owned: row.owned !== false && row.favorited !== true,
      })).filter((row) => row.id);
      return {signedIn: true, items};
    } finally {
      if (tempProvider) { try { await tempProvider.close?.(); } catch {} }
    }
  }

  let lastReportedGatewayState = '';
  function reportGatewayState(next) {
    if (!next || next === lastReportedGatewayState) return;
    lastReportedGatewayState = next;
    console.log('[bridge-state] gateway=' + next);
  }

  const clientLogsMod = tryRequire('../../bridge/system/client-logs');
  const collectClientLogs = clientLogsMod?.collectDjClientLogs
    ? (ctx) => clientLogsMod.collectDjClientLogs(ctx)
    : null;

  async function ensurePluginLoaded(providerId) {
    if (!providerId) return false;
    if (typeof host?.ensurePlugin === 'function') {
      try { return await host.ensurePlugin(providerId); } catch {}
    }
    if (services) {
      try { if (services.servicesFor(providerId, true)?.provider) return true; } catch {}
      const file = resolvePluginFile(pluginsDir, providerId);
      if (file) {
        const loaded = loadPlugin(file);
        const reg = buildRegistry([loaded], services.api, {cookieProvider: () => services.credentialsFor(providerId)});
        if (reg[loaded.name] && typeof services.adoptProvider === 'function') {
          services.adoptProvider(providerId, reg[loaded.name]);
          return true;
        }
      }
    }
    return false;
  }

  async function listAllFeeds({refresh = false} = {}) {
    if (!feedEngine) return {};
    for (const p of installedPlugins(root)) {
      if (p.virtualHostOnly) continue;
      try { await ensurePluginLoaded(p.id); } catch {}
    }
    return feedEngine.listAllFeeds({refresh});
  }

  let closing;
  const gatewayStateLabel = (st) => (st?.running ? (st?.netextMode ? 'running-netext' : 'running') : 'stopped');
  const panel = await createPanelServer({
    startupVerification,
    port: options.port, stateDir, rootDir: root, sharedDir, collectClientLogs,
    recovery, integration, registry, networkPlan, extraDomains, gateway, macHelper, macNetExt, slotAccounts, playlistOrder, sectionRoutes, feedEngine, feedMatcher, standalonePlugins, clientPaths,
    bindings: bindingApi(host?.bindings, root), accounts: accountsManager, audioSettings, unavailablePolicy, cacheRoot: path.join(root, '.state', 'cache'),
    pluginsDir, onOpenPluginsDir: () => openFolder(pluginsDir),
    onPickClientPath: (clientId) => integration.pickClientExecutable(clientId),
    onInstallPlugin: installPlugin,
    onSetPluginBinding: setPluginBinding,
    onEnsurePlugin: ensurePluginLoaded,
    onListFeeds: listAllFeeds,
    onSyncCatalog: syncCatalog,
    onListPlaylists: listProviderPlaylists,
    onGatewayState: reportGatewayState,
    onShutdown: async (reason) => stop(reason),
  });
  gateway.status().then((st) => reportGatewayState(gatewayStateLabel(st))).catch(() => reportGatewayState('stopped'));

  // The launcher sends shutdown and closes stdin. Both must await the same cleanup.
  function shutdown(reason = 'shutdown') {
    closing ??= closeResources(reason);
    return closing;
  }
  async function closeResources(reason = 'shutdown') {
    try { await panel.notifyShutdown?.(reason); } catch {}
    try { accountsManager.close?.(); } catch {}
    await panel.close().catch((e) => console.error('关闭控制面板失败：' + e.message));
    await gateway.stop({onlyIfManaged: true}).catch((e) => console.error('停止替换网关失败：' + e.message));
    await Promise.resolve(host?.close?.()).catch((e) => console.error('关闭曲库宿主失败：' + e.message));
    try { services?.close?.(); } catch {}
    const report = await recovery.restore(null, {scope: 'session'});
    await recordDiagnostic(stateDir, {kind: 'panel', action: 'shutdown', status: report.failed.length ? 'fail' : 'pass', failedCount: report.failed.length});
  }
  let forceExitTimer = null;
  const stop = (reason = 'shutdown') => {
    if (!forceExitTimer) {
      forceExitTimer = setTimeout(() => {
        console.error('退出清理超时，强制结束后台进程');
        process.exit(1);
      }, 10_000);
      forceExitTimer.unref?.();
    }
    return shutdown(typeof reason === 'string' ? reason : 'shutdown').then(() => {
      clearTimeout(forceExitTimer);
      process.exit(0);
    }, (error) => {
      clearTimeout(forceExitTimer);
      console.error(error.message);
      process.exit(1);
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (process.env.BRIDGE_APP_MODE === '1' && process.stdin) {
    let buf = '';
    const onParentClosed = () => stop('parent-closed');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const cmd = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (cmd === 'open') openPanel(panel.mintOpenUrl());
        else if (cmd === 'sync-catalog') {
          syncCatalog()
            .then(() => recordDiagnostic(stateDir, {kind: 'panel', action: 'catalog_sync', status: 'pass'}))
            .catch((error) => console.error('同步曲库失败：' + error.message));
        } else if (cmd === 'restore') {
          reportGatewayState('stopping');
          panel.stopBridge().catch((error) => console.error('停止网关失败：' + error.message))
            .finally(() => recovery.restore(null, {scope: 'session'}).catch((error) => console.error('还原失败：' + error.message)))
            .finally(() => gateway.status().then((st) => reportGatewayState(gatewayStateLabel(st))).catch(() => reportGatewayState('stopped')));
        } else if (cmd === 'start-gateway') {
          reportGatewayState('starting');
          panel.startBridge({automatic: false})
            .then((res) => reportGatewayState(gatewayStateLabel(res?.gateway)))
            .catch((error) => {
              console.error('启动网关失败：' + error.message);
              reportGatewayState('stopped');
            });
        } else if (cmd === 'shutdown') stop();
      }
    });
    process.stdin.once('end', onParentClosed);
    process.stdin.once('close', onParentClosed);
    process.stdin.on('error', onParentClosed);
    process.stdin.resume();
  }
  console.log('控制面板 ' + (options.open ? panel.url.split('?')[0] : panel.url));
  if (options.open) openPanel(panel.url);
  return panel;
}

module.exports = {start, runMaintenance, openPanel, resolveSharedDir, autoBindInstalledPlugin, auxSlotFor};
