'use strict';

const {sendAudio, serveLocalFile, serveLiveStream} = require('./media');
const {verifiedPlayback} = require('./audio-file');
const {assertNoBody, assertQuery, pageWindow} = require('./read');
const ids = require('./source-ids');
const {createLoginFlowCoordinator} = require('../accounts/login-flows');
const {createCatalogCache, dedupePlaylists, dedupeTracks, playlistAccess, hostPlaylistRevision} = require('./cache');
const {createCatalogWriter} = require('./write');
const {createAudioSettingsStore} = require('./audio-settings');
const {applyUnavailablePolicy} = require('./unavailable-policy');

const LOGIN_TIMEOUT_MS = 180000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AVAILABILITY = new Set(['full', 'preview', 'unavailable', 'unknown']);
const REASONS = new Set(['login_required', 'subscription_required', 'region_restricted', 'removed', 'preview_only', 'unavailable']);
const SECRET_QUERY = /(?:^|[_-])(?:token|cookie|sig|sign|signature|auth|authorization|key|apikey|secret|credential|session|expires|exp|policy|vkey|uid|uin|ticket|nonce)(?:$|[_-])|^x-(?:amz|oss|cos|goog)-|^q-(?:sign|signature|ak)/i;

const fail = (status, code, message) => { throw Object.assign(new Error(message), {status, code}); };
const slotLabel = (slot) => (slot === 'one' ? '曲库 1' : slot === 'two' ? '曲库 2' : '曲库 ' + slot);
const isAuthenticated = (c) => c?.authenticated === true;
const hasPersonalUid = (c) => isAuthenticated(c) && c.account?.uid != null && c.account.uid !== '';
const uidOf = (c) => String(c.account.uid);
const unwrap = (row) => (row && typeof row === 'object' && row.item && typeof row.item === 'object' && typeof row.type === 'string' ? row.item : row);
const headerValue = (req, name) => (typeof req.headers[name] === 'string' ? req.headers[name].trim() : '');
const aborted = (signal, res) => Boolean(signal?.aborted || res.destroyed || res.writableEnded || res.catalogAborted);
const requireMethod = (req, method) => { if (req.method !== method) fail(405, 'method_not_allowed', '不支持该请求方法'); };

function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if ((host.startsWith('[') && host.endsWith(']')) || /^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return !host.includes('.');
  const a = Number(m[1]), b = Number(m[2]);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function chartOf(ctx) {
  const v = typeof ctx.entry?.chartId === 'string' ? ctx.entry.chartId : ctx.provider?.chartPlaylistId;
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function capabilityMap(ctx) {
  const p = ctx.provider || {}, has = (m) => typeof p[m] === 'function', svc = ctx.services;
  return {
    login: svc?.loginAvailable?.(ctx.providerName) === true,
    logout: svc?.logoutAvailable?.(ctx.providerName) === true,
    search: has('searchTracks'), folders: true, userPlaylists: has('getUserPlaylists'),
    likedTracks: has('getLikedTracks'), chart: chartOf(ctx) != null && has('getPlaylistTracks'),
    playback: has('resolvePlayback'), anonymousBrowse: p.anonymousBrowse === true || ctx.entry?.anonymousBrowse === true,
    writes: {
      createPlaylist: Boolean(svc && has('createPlaylist')), updatePlaylist: Boolean(svc && has('updatePlaylist')),
      deletePlaylist: Boolean(svc && has('deletePlaylist')), addTracks: Boolean(svc && has('addPlaylistTracks')),
      removeTracks: Boolean(svc && has('removePlaylistTracks')), setTrackLiked: Boolean(svc && has('setTrackLiked')),
    },
  };
}

async function loadAccount(ctx) {
  if (typeof ctx.services?.accountFor === 'function') return ctx.services.accountFor(ctx.providerName, {required: false});
  if (typeof ctx.account === 'function') {
    const s = await ctx.account();
    const ok = Boolean(s && (s.authenticated === true || (s.authenticated !== false && ((s.uid != null && s.uid !== '') || (typeof s.cookie === 'string' && s.cookie.trim() !== '')))));
    return {authenticated: ok, account: ok ? s : null};
  }
  return {authenticated: false, account: null};
}

function runAs(ctx, context, work) {
  const wrap = ctx.services?.withAccount || ctx.withAccount;
  if (typeof wrap !== 'function') return work();
  const a = context?.account;
  return wrap(a && typeof a === 'object' && ctx.providerName ? {...a, provider: ctx.providerName} : a, work);
}

function rawKey(id) {
  const v = typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? String(id) : id;
  if (typeof v !== 'string' || !v || v.includes('\0') || v.normalize('NFC') !== v) fail(502, 'upstream_error', '曲库或音频暂时不可用');
  const bytes = Buffer.from(v, 'utf8');
  if (!bytes.length || bytes.length > ids.MAX_RAW_BYTES || bytes.toString('utf8') !== v) fail(502, 'upstream_error', '曲库或音频暂时不可用');
  return v;
}

function coverOf(row) {
  if (!row || row.coverPublic === false) return null;
  const candidates = [row.publicCoverUrl, ...(row.coverPublic === true ? [row.coverUrl, row.cover, row.album?.cover] : [])];
  for (const c of candidates) {
    if (typeof c !== 'string' || !c || c === 'none') continue;
    let url;
    try { url = new URL(c); } catch { continue; }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || isPrivateHost(url.hostname)) continue;
    if (![...url.searchParams.entries()].some(([k, v]) => SECRET_QUERY.test(String(k)) || String(v).length > 96)) return url.href;
  }
  return null;
}

function projectPlaylist(source, slot, providerName, accountRevision) {
  const access = playlistAccess(source), rawId = rawKey(source.id);
  return {
    path: ids.folderPath(slot, providerName, 'playlist', rawId), kind: 'playlist',
    name: typeof source.title === 'string' ? source.title : (typeof source.name === 'string' ? source.name : ''),
    revision: hostPlaylistRevision({provider: providerName, accountRevision, rawPlaylistId: rawId, native: source.revision}),
    total: typeof source.trackCount === 'number' ? source.trackCount : (typeof source.count === 'number' ? source.count : null),
    ...access,
  };
}

function projectTrack(row, slot, providerName) {
  const s = unwrap(row);
  if (!s || typeof s !== 'object') fail(502, 'upstream_error', '曲库或音频暂时不可用');
  const artist = Array.isArray(s.artists)
    ? s.artists.map((i) => (typeof i === 'string' ? i : (typeof i?.name === 'string' ? i.name : ''))).filter(Boolean).join(', ')
    : (typeof s.artist === 'string' ? s.artist : '');
  const rounded = typeof s.durationMs === 'number' && Number.isFinite(s.durationMs) && s.durationMs >= 0 ? Math.round(s.durationMs) : 0;
  return {
    uniqueId: ids.uniqueId(slot, providerName, rawKey(s.id)),
    title: typeof s.title === 'string' ? s.title : '', artist,
    album: typeof s.album === 'string' ? s.album : (typeof s.album?.title === 'string' ? s.album.title : ''),
    coverUrl: coverOf(s), durationMs: Number.isSafeInteger(rounded) ? rounded : 0,
    bpm: typeof s.bpm === 'number' && Number.isFinite(s.bpm) ? s.bpm : null,
    key: Number.isInteger(s.key) && s.key >= 1 && s.key <= 24 ? s.key : null,
    year: Number.isInteger(s.year) && s.year >= 1000 && s.year <= 9999 ? s.year : null,
  };
}

function readTotal(page, offset) {
  if (!page || !Array.isArray(page.items) || !Number.isSafeInteger(page.total) || page.total < 0 || (!page.items.length && offset < page.total)) {
    fail(502, 'upstream_error', '曲库或音频暂时不可用');
  }
  return page.total;
}

const pageBody = (ctx, offset, limit, total, items) => ({
  slot: ctx.slot, bindingId: ids.bindingId(ctx.slot, ctx.providerName),
  offset, limit, total, nextOffset: offset + items.length < total ? offset + items.length : null, items,
});

function cancelSignal(req, res) {
  const c = new AbortController();
  const stop = () => { res.catalogAborted = true; if (!c.signal.aborted) c.abort(); };
  res.on('close', () => { if (!res.writableEnded) stop(); });
  req.on('aborted', stop);
  return c.signal;
}

function loopbackPage(value) {
  if (typeof value !== 'string') return null;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port && !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

function createOnlineSource(options = {}) {
  const describe = typeof options.describeError === 'function' ? options.describeError : null;
  const loginFlows = options.loginFlows || createLoginFlowCoordinator({loginTimeoutMs: options.loginTimeoutMs > 0 ? options.loginTimeoutMs : LOGIN_TIMEOUT_MS});
  const catalogCache = options.catalogCache || createCatalogCache();
  const writer = options.writer || createCatalogWriter();
  const audioSettings = options.audioSettings || createAudioSettingsStore();
  const unbindResults = new Map();

  function bindingState(ctx) {
    const item = (ctx.req?.bindingSnapshot || ctx.bindings?.current?.())?.get?.(ctx.client, ctx.slot) || null;
    if (item && item.provider === ctx.providerName) {
      return {bindingId: item.bindingId || ids.bindingId(ctx.slot, ctx.providerName), bindingRevision: Number.isInteger(item.bindingRevision) ? item.bindingRevision : 1};
    }
    let bindingId = ctx.bindingId || '';
    if (!bindingId && ctx.providerName) { try { bindingId = ids.bindingId(ctx.slot, ctx.providerName); } catch {} }
    return {bindingId, bindingRevision: Number.isInteger(ctx.bindingRevision) ? ctx.bindingRevision : 1};
  }

  const accountRevisionFor = (ctx, context) => (isAuthenticated(context) ? loginFlows.observeAccount(ctx.providerName, context) : null);
  const cachedRead = (ctx, req, load) => catalogCache.read({
    provider: ctx.providerName, accountRevision: req.accountRevision || '', kind: req.kind,
    rawResourceId: req.rawResourceId || '', resourceRevision: req.resourceRevision || '',
    query: req.query || '', offset: req.offset, limit: req.limit, signal: req.signal,
    load: (signal) => load(req.context, signal),
  });

  async function loadSnapshot(ctx, request, loadPage, pageSize) {
    const rows = [];
    let offset = 0, total = 0, revision = null;
    const abortErr = () => Object.assign(new Error('请求已取消'), {name: 'AbortError', code: 'ABORT_ERR'});
    for (let i = 0; i < 500; i += 1) {
      if (request.signal?.aborted || ctx.res.catalogAborted) throw abortErr();
      const page = await cachedRead(ctx, {...request, offset, limit: pageSize}, (_c, inner) => loadPage(offset, pageSize, inner || request.signal));
      if (request.signal?.aborted || ctx.res.catalogAborted) throw abortErr();
      total = readTotal(page, offset);
      if (typeof page.revision === 'string' && page.revision) revision = page.revision;
      if (offset >= total) return {rows, total, revision};
      const slice = page.items.slice(0, pageSize);
      if (!slice.length) fail(502, 'upstream_error', '曲库或音频暂时不可用');
      rows.push(...slice);
      if ((offset += slice.length) >= total) return {rows, total, revision};
    }
    fail(502, 'upstream_error', '曲库或音频暂时不可用');
  }

  async function session(ctx) {
    requireMethod(ctx.req, 'GET'); assertQuery(ctx.url, []);
    const binding = bindingState(ctx);
    loginFlows.dropMismatch(ctx.client, ctx.slot, binding.bindingId);
    const context = await loadAccount(ctx), signedIn = isAuthenticated(context);
    if (signedIn) loginFlows.releaseProvider(ctx.providerName);
    ctx.json(200, {
      slot: ctx.slot, bindingId: binding.bindingId, label: slotLabel(ctx.slot),
      authenticated: signedIn, accountRevision: signedIn ? accountRevisionFor(ctx, context) : null,
      bindingRevision: binding.bindingRevision, capabilities: capabilityMap(ctx),
    });
  }

  async function login(ctx) {
    requireMethod(ctx.req, 'POST'); assertNoBody(ctx.req); assertQuery(ctx.url, []);
    const binding = bindingState(ctx);
    loginFlows.dropMismatch(ctx.client, ctx.slot, binding.bindingId);
    if (isAuthenticated(await loadAccount(ctx))) { loginFlows.releaseProvider(ctx.providerName); return ctx.json(200, {authenticated: true}); }
    const svc = ctx.services;
    if (svc?.loginAvailable?.(ctx.providerName) !== true || typeof svc.beginSlotLogin !== 'function') fail(501, 'login_unavailable', '请在宿主中完成登录');
    const started = await loginFlows.acquire({
      client: ctx.client, slot: ctx.slot, providerName: ctx.providerName, bindingId: binding.bindingId, bindingRevision: binding.bindingRevision,
      start: (deadline, signal) => Promise.resolve().then(() => svc.beginSlotLogin(ctx.providerName, {slot: ctx.slot, client: ctx.client, deadline, signal})).then((res) => {
        if (signal?.aborted) fail(404, 'stale_binding', '曲库绑定已变化');
        if (res?.authenticated === true) return {authenticated: true};
        const loginUrl = loopbackPage(res?.loginUrl), pollAfterMs = res?.pollAfterMs == null ? 1500 : res.pollAfterMs;
        if (!loginUrl || !Number.isSafeInteger(pollAfterMs) || pollAfterMs < 200 || pollAfterMs > 10000) fail(502, 'upstream_error', '曲库或音频暂时不可用');
        return {authenticated: false, loginUrl, pollAfterMs};
      }),
    });
    if (typeof ctx.currentProvider === 'function' && ctx.currentProvider() !== ctx.providerName) {
      loginFlows.dropMismatch(ctx.client, ctx.slot, ids.bindingId(ctx.slot, ctx.currentProvider() || ctx.providerName));
      fail(404, 'stale_binding', '曲库绑定已变化');
    }
    if (started.authenticated) {
      loginFlows.releaseProvider(ctx.providerName);
      if (!isAuthenticated(await loadAccount(ctx))) fail(502, 'upstream_error', '曲库或音频暂时不可用');
      return ctx.json(200, {authenticated: true});
    }
    ctx.json(202, {authenticated: false, loginUrl: started.loginUrl, pollAfterMs: started.pollAfterMs});
  }

  async function logout(ctx) {
    requireMethod(ctx.req, 'POST'); assertNoBody(ctx.req); assertQuery(ctx.url, []);
    const svc = ctx.services;
    if (svc?.logoutAvailable?.(ctx.providerName) !== true || typeof svc.logoutProvider !== 'function') fail(501, 'logout_unavailable', '当前宿主未提供退出登录操作');
    const before = await loadAccount(ctx), revision = isAuthenticated(before) ? accountRevisionFor(ctx, before) : null, issuedBefore = Date.now();
    const outcome = await svc.logoutProvider(ctx.providerName, {expectedRevision: revision, accountRevision: revision, issuedBefore});
    if (outcome?.stale === true) return ctx.json(200, {authenticated: true});
    loginFlows.forgetAccount(ctx.providerName, revision);
    loginFlows.cancelProvider(ctx.providerName, Object.assign(new Error('已退出当前曲库账号'), {status: 401, code: 'login_required'}));
    catalogCache.invalidateProvider(ctx.providerName, {abortInflight: true});
    try { ctx.provider?.invalidateCache?.({provider: ctx.providerName, reason: 'logout', accountRevision: revision}); } catch {}
    if (revision != null) ctx.playback?.revokeAccount?.(ctx.providerName, revision, issuedBefore);
    ctx.json(200, {authenticated: false});
  }

  async function unbind(ctx) {
    requireMethod(ctx.req, 'POST'); assertNoBody(ctx.req); assertQuery(ctx.url, []);
    const site = ctx.req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') fail(403, 'forbidden', '无权访问当前资源');
    const bindingHdr = headerValue(ctx.req, 'x-bridge-binding-id'), revHdr = headerValue(ctx.req, 'x-bridge-binding-revision'), idem = headerValue(ctx.req, 'idempotency-key');
    if (!UUID_V4.test(idem) || !/^(0|[1-9][0-9]*)$/.test(revHdr)) fail(400, 'invalid_argument', '请求参数无效');
    let parsed;
    try { parsed = ids.parseBindingId(bindingHdr); } catch { fail(400, 'invalid_argument', '请求参数无效'); }
    if (parsed.slot !== ctx.slot) fail(400, 'invalid_argument', '请求参数无效');
    const scope = ctx.client + '\0' + ctx.slot + '\0' + idem, fp = bindingHdr + '\0' + revHdr;
    const existing = unbindResults.get(scope);
    if (existing && existing.expiresAt > Date.now()) {
      if (existing.fingerprint !== fp) fail(409, 'idempotency_conflict', '重复请求的内容不一致');
      return ctx.json(existing.status, existing.body);
    }
    const item = (ctx.req.bindingSnapshot || ctx.bindings?.current?.())?.get?.(ctx.client, ctx.slot) || null;
    if (!item || typeof ctx.bindings?.writeSlot !== 'function') fail(404, 'slot_not_found', '未绑定的曲库入口');
    if (item.bindingId !== bindingHdr || item.bindingRevision !== Number(revHdr)) fail(409, 'binding_conflict', '曲库绑定已变化');
    const result = await ctx.bindings.writeSlot({client: ctx.client, slot: ctx.slot, provider: null, expectedBindingId: bindingHdr, expectedBindingRevision: Number(revHdr)});
    const body = {slot: result.slot, bound: false}, now = Date.now();
    for (const [k, v] of unbindResults) if (v.expiresAt <= now) unbindResults.delete(k);
    while (unbindResults.size >= 1024) unbindResults.delete(unbindResults.keys().next().value);
    unbindResults.set(scope, {fingerprint: fp, status: 200, body, expiresAt: now + 600000});
    ctx.json(200, body);
  }

  async function folders(ctx) {
    requireMethod(ctx.req, 'GET'); assertQuery(ctx.url, ['limit', 'offset']);
    const signal = cancelSignal(ctx.req, ctx.res), {limit, offset} = pageWindow(ctx.url.searchParams, 100);
    const context = await loadAccount(ctx);
    if (aborted(signal, ctx.res)) return;
    const slotPolicy = ctx.services?.slotAccountPolicy?.(ctx.providerName, {client: ctx.client, slot: ctx.slot}) || null;
    const libProfiles = slotPolicy?.hasOverride && slotPolicy.libraryProfiles.length ? slotPolicy.libraryProfiles : null;
    const hasPersonal = hasPersonalUid(context) || Boolean(libProfiles?.some((p) => p.uid)), caps = capabilityMap(ctx);
    const fixed = [...(hasPersonal && caps.likedTracks ? [{kind: 'liked', name: '我喜欢'}] : []), ...(caps.chart ? [{kind: 'chart', name: '榜单'}] : [])];

    // 支持板块编排（virtualdj:<slot>:folders）与插件自声明的非内置 Feed 文件夹
    const feedFolders = [];
    const feedEngine = ctx.services?.feedEngine || null;
    if (feedEngine) {
      try {
        const hit = feedEngine.resolveRoute(ctx.client, ctx.slot, 'folders');
        if (hit) {
          const res = await feedEngine.executeSectionRoute({
            client: ctx.client, slot: ctx.slot, section: 'folders',
            route: hit.route, routeRevision: hit.revision, primaryProvider: ctx.providerName,
            limit: 100, offset: 0, signal,
          });
          for (const col of Array.isArray(res?.items) ? res.items : []) {
            if (!col?.id) continue;
            feedFolders.push({
              path: ids.folderPath(ctx.slot, ctx.providerName, 'feed', col.id),
              kind: 'playlist',
              name: col.title || col.id,
              total: Number.isFinite(col.trackCount) && col.trackCount > 0 ? col.trackCount : null,
              owned: false, editable: false, deletable: false, readonly: true,
            });
          }
        } else if (typeof ctx.provider?.listFeeds === 'function') {
          const declared = (await feedEngine.listFeedsForProvider(ctx.providerName, {signal}))
            .filter((f) => !f.builtin && f.kind === 'tracks' && !f.requiresSeed);
          for (const f of declared) {
            const vid = feedEngine.encodeVirtualId(ctx.providerName, f.id);
            feedFolders.push({
              path: ids.folderPath(ctx.slot, ctx.providerName, 'feed', vid),
              kind: 'playlist',
              name: f.title || f.id,
              total: null,
              owned: false, editable: false, deletable: false, readonly: true,
            });
          }
        }
      } catch {}
    }

    const combinedFixed = [
      ...fixed.map((f) => ({path: ids.folderPath(ctx.slot, ctx.providerName, f.kind), name: f.name, kind: f.kind})),
      ...feedFolders,
    ];
    const fixedItems = combinedFixed.slice(offset, offset + limit), plOff = Math.max(0, offset - combinedFixed.length), plLim = limit - fixedItems.length;
    const accountRevision = slotPolicy?.policyKey || (hasPersonal ? (accountRevisionFor(ctx, context) || '') : '');
    let plRows = [], plTotal = 0;
    if (hasPersonal && caps.userPlaylists) {
      if (libProfiles && libProfiles.length > 1) {
        const settled = await Promise.allSettled(libProfiles.map(async (prof) => {
          const profCtx = {authenticated: true, account: {...prof, provider: ctx.providerName}};
          const snap = await loadSnapshot(ctx, {context: profCtx, accountRevision: 'p:' + prof.id + ':' + (prof.revision || ''), kind: 'library', signal},
            (po, pl, inner) => runAs(ctx, profCtx, () => ctx.provider.getUserPlaylists(prof.uid, {limit: pl, offset: po, signal: inner})), 200);
          return {prof, rows: snap.rows || []};
        }));
        const seen = new Set(), combined = [];
        for (const res of settled) {
          if (res.status !== 'fulfilled') continue;
          const {prof, rows} = res.value;
          const tag = slotPolicy.mergeLabel !== false ? (prof.label || prof.nick || prof.uid || prof.id) : '';
          for (const row of rows) {
            const s = unwrap(row);
            const rid = s?.id != null ? String(s.id) : null;
            if (rid) {
              if (seen.has(rid)) continue;
              seen.add(rid);
              ctx.services?.rememberPlaylistOwner?.(ctx.providerName, rid, prof.id);
            }
            if (tag && s) {
              const pfx = '[' + tag + '] ';
              const next = {...s};
              if (typeof next.title === 'string' && next.title && !next.title.startsWith(pfx)) next.title = pfx + next.title;
              if (typeof next.name === 'string' && next.name && !next.name.startsWith(pfx)) next.name = pfx + next.name;
              combined.push(row?.playlist ? {...row, playlist: next} : next);
            } else combined.push(row);
          }
        }
        const ordered = ctx.services?.playlistOrder?.apply?.(ctx.providerName, combined) || combined;
        plTotal = ordered.length;
        if (plLim > 0 && plOff < plTotal) plRows = ordered.slice(plOff, plOff + plLim);
      } else {
        const effCtx = libProfiles?.[0] ? {authenticated: true, account: {...libProfiles[0], provider: ctx.providerName}} : context;
        const effUid = libProfiles?.[0]?.uid || uidOf(context);
        const snap = await loadSnapshot(ctx, {context: effCtx, accountRevision, kind: 'library', signal},
          (po, pl, inner) => runAs(ctx, effCtx, () => ctx.provider.getUserPlaylists(effUid, {limit: pl, offset: po, signal: inner})), 200);
        if (aborted(signal, ctx.res)) return;
        const merged = dedupePlaylists(snap.rows);
        if (libProfiles?.[0]?.id) {
          for (const row of merged) {
            const s = unwrap(row);
            if (s?.id != null) ctx.services?.rememberPlaylistOwner?.(ctx.providerName, String(s.id), libProfiles[0].id);
          }
        }
        const ordered = ctx.services?.playlistOrder?.apply?.(ctx.providerName, merged) || merged;
        plTotal = ordered.length;
        if (plLim > 0 && plOff < plTotal) plRows = ordered.slice(plOff, plOff + plLim);
      }
    }
    const items = [...fixedItems];
    for (const row of plRows) {
      const s = unwrap(row);
      if (!s || typeof s !== 'object') fail(502, 'upstream_error', '曲库或音频暂时不可用');
      items.push(projectPlaylist(s, ctx.slot, ctx.providerName, accountRevision));
    }
    ctx.json(200, pageBody(ctx, offset, limit, combinedFixed.length + plTotal, items));
  }

  async function folderItems(ctx) {
    requireMethod(ctx.req, 'GET'); assertQuery(ctx.url, ['path', 'limit', 'offset']);
    const folderPath = ctx.url.searchParams.get('path');
    if (!folderPath) fail(400, 'invalid_argument', '查询参数无效');
    const signal = cancelSignal(ctx.req, ctx.res), {limit, offset} = pageWindow(ctx.url.searchParams, 100);
    const parsed = ids.assertCurrent(ids.parseFolderPath(folderPath), ctx.slot, ctx.providerName);
    const context = await loadAccount(ctx);
    if (aborted(signal, ctx.res)) return;
    const revAcc = hasPersonalUid(context) ? (accountRevisionFor(ctx, context) || '') : '';
    const policyStore = ctx.services?.unavailablePolicy || null;
    const matcher = ctx.services?.unavailableMatcher || null;
    const policy = policyStore?.get?.() || null;
    const filterAndApply = (rows) => {
      if (!policy) return rows;
      const out = [];
      for (const row of rows) {
        const s = unwrap(row);
        if (!s || typeof s !== 'object') { out.push(row); continue; }
        const matchState = matcher?.getCachedMatch?.(ctx.providerName, String(s.id));
        const next = applyUnavailablePolicy(s, policy, matchState, {allowHide: true});
        if (!next) continue;
        out.push(row && row.item && typeof row.type === 'string' ? {...row, item: next} : next);
      }
      return out;
    };
    const hideUnavailable = policy?.mode === 'hide';
    let page, resourceId = parsed.kind, kept, total;
    if (parsed.kind === 'feed') {
      const feedEngine = ctx.services?.feedEngine || null;
      if (!feedEngine) fail(404, 'not_found', '文件夹不存在');
      const hit = feedEngine.resolveRoute(ctx.client, ctx.slot, 'folders');
      const res = await feedEngine.readVirtualCollectionTracks(parsed.rawFeedId, {
        client: ctx.client, slot: ctx.slot, primaryProvider: ctx.providerName,
        matchProvider: hit?.route?.matchProvider || ctx.providerName,
        limit, offset, signal,
      });
      if (!res) fail(404, 'not_found', '文件夹不存在');
      resourceId = parsed.rawFeedId;
      total = Number.isSafeInteger(res.total) ? res.total : (offset + (res.items || []).length);
      kept = filterAndApply(res.items || []);
      page = {revision: 'feed:' + (hit?.revision || 0)};
    } else if (parsed.kind === 'chart') {
      if (typeof ctx.provider.getPlaylistTracks !== 'function') fail(501, 'unsupported', '当前曲库不支持榜单');
      const chartId = chartOf(ctx);
      if (!chartId) fail(404, 'not_found', '文件夹不存在');
      resourceId = chartId;
      if (hideUnavailable) {
        const snap = await loadSnapshot(ctx, {context, accountRevision: revAcc, kind: 'playlist', rawResourceId: chartId, signal},
          (po, pl, inner) => runAs(ctx, context, () => ctx.provider.getPlaylistTracks(chartId, {limit: pl, offset: po, signal: inner || signal})), Math.max(limit, 100));
        if (aborted(signal, ctx.res)) return;
        const merged = filterAndApply(dedupeTracks(snap.rows));
        total = merged.length; kept = merged.slice(offset, offset + limit); page = {revision: snap.revision};
      } else {
        page = await cachedRead(ctx, {context, accountRevision: revAcc, kind: 'playlist', rawResourceId: chartId, offset, limit, signal},
          (_c, inner) => runAs(ctx, context, () => ctx.provider.getPlaylistTracks(chartId, {limit, offset, signal: inner || signal})));
        total = readTotal(page, offset);
        const rawSlice = offset < total ? page.items.slice(0, limit) : [];
        kept = filterAndApply(dedupeTracks(rawSlice));
        total -= rawSlice.length - kept.length;
      }
    } else if (parsed.kind === 'liked') {
      if (!hasPersonalUid(context)) fail(401, 'login_required', '请先登录当前曲库');
      if (typeof ctx.provider.getLikedTracks !== 'function') fail(501, 'unsupported', '当前曲库不支持喜欢的曲目');
      const snap = await loadSnapshot(ctx, {context, accountRevision: revAcc, kind: 'liked', rawResourceId: 'liked', signal},
        (po, pl, inner) => runAs(ctx, context, () => ctx.provider.getLikedTracks(uidOf(context), {limit: pl, offset: po, signal: inner})), limit);
      if (aborted(signal, ctx.res)) return;
      const merged = filterAndApply(dedupeTracks(snap.rows));
      total = merged.length; kept = merged.slice(offset, offset + limit); page = {revision: snap.revision};
    } else {
      if (!isAuthenticated(context)) fail(401, 'login_required', '请先登录当前曲库');
      if (typeof ctx.provider.getPlaylistTracks !== 'function') fail(501, 'unsupported', '当前曲库不支持歌单');
      resourceId = parsed.rawPlaylistId;
      const ownerProf = ctx.services?.resolvePlaylistOwner?.(ctx.providerName, resourceId)
        || ctx.services?.slotAccountPolicy?.(ctx.providerName, {client: ctx.client, slot: ctx.slot})?.libraryProfiles?.[0] || null;
      const plCtx = ownerProf ? {authenticated: true, account: {...ownerProf, provider: ctx.providerName}} : context;
      const plRev = ownerProf ? ('p:' + ownerProf.id + ':' + (ownerProf.revision || '')) : revAcc;
      if (hideUnavailable) {
        const snap = await loadSnapshot(ctx, {context: plCtx, accountRevision: plRev, kind: 'playlist', rawResourceId: resourceId, signal},
          (po, pl, inner) => runAs(ctx, plCtx, () => ctx.provider.getPlaylistTracks(resourceId, {limit: pl, offset: po, signal: inner || signal})), Math.max(limit, 100));
        if (aborted(signal, ctx.res)) return;
        const merged = filterAndApply(snap.rows);
        total = merged.length; kept = merged.slice(offset, offset + limit); page = {revision: snap.revision};
      } else {
        page = await cachedRead(ctx, {context: plCtx, accountRevision: plRev, kind: 'playlist', rawResourceId: resourceId, offset, limit, signal},
          (_c, inner) => runAs(ctx, plCtx, () => ctx.provider.getPlaylistTracks(resourceId, {limit, offset, signal: inner || signal})));
        total = readTotal(page, offset);
        kept = filterAndApply(offset < total ? page.items.slice(0, limit) : []);
      }
    }
    if (aborted(signal, ctx.res)) return;
    const revision = hostPlaylistRevision({provider: ctx.providerName, accountRevision: revAcc, rawPlaylistId: resourceId, native: page.revision});
    const items = kept.map((row, index) => {
      const s = unwrap(row) || {};
      const trackProvider = parsed.kind === 'feed' && typeof s.provider === 'string' && s.provider ? s.provider : ctx.providerName;
      const track = projectTrack(row, ctx.slot, trackProvider);
      let upstream = null;
      if (typeof s.entryId === 'string' && s.entryId) { try { upstream = rawKey(s.entryId); } catch {} }
      return {
        ...track, itemId: ids.itemId(ctx.slot, trackProvider, resourceId, revision, offset + index, rawKey(s.id), upstream),
        position: offset + index, liked: typeof s.liked === 'boolean' ? s.liked : null,
        availability: AVAILABILITY.has(s.availability) ? s.availability : 'unknown',
        availabilityReason: REASONS.has(s.availabilityReason) ? s.availabilityReason : null,
      };
    });
    const body = pageBody(ctx, offset, limit, total, items);
    if (parsed.kind === 'playlist') body.revision = revision;
    ctx.json(200, body);
  }

  async function search(ctx) {
    requireMethod(ctx.req, 'GET'); assertQuery(ctx.url, ['view', 'q', 'limit', 'offset']);
    if (ctx.url.searchParams.get('view') !== 'source') fail(400, 'invalid_argument', '查询参数无效');
    const rawQ = ctx.url.searchParams.get('q'), q = rawQ == null ? '' : rawQ.trim();
    if (rawQ == null || [...q].length < 1 || [...q].length > 256) fail(400, 'invalid_argument', '查询参数无效');
    const {limit, offset} = pageWindow(ctx.url.searchParams, 50);
    if (typeof ctx.provider.searchTracks !== 'function') fail(501, 'unsupported', '当前曲库不支持搜索');
    const signal = cancelSignal(ctx.req, ctx.res), context = await loadAccount(ctx);
    if (aborted(signal, ctx.res)) return;
    try {
      const snap = await loadSnapshot(ctx, {context, accountRevision: isAuthenticated(context) ? (accountRevisionFor(ctx, context) || '') : '', kind: 'search', query: q, signal},
        (po, pl, inner) => runAs(ctx, context, () => ctx.provider.searchTracks(q, {limit: pl, offset: po, signal: inner || signal})), limit);
      const rawMerged = dedupeTracks(snap.rows);
      const policy = ctx.services?.unavailablePolicy?.get?.() || null;
      const matcher = ctx.services?.unavailableMatcher || null;
      const merged = policy ? rawMerged.reduce((acc, row) => {
        const s = unwrap(row);
        if (!s || typeof s !== 'object') { acc.push(row); return acc; }
        const next = applyUnavailablePolicy(s, policy, matcher?.getCachedMatch?.(ctx.providerName, String(s.id)), {allowHide: true});
        if (next) acc.push(row && row.item && typeof row.type === 'string' ? {...row, item: next} : next);
        return acc;
      }, []) : rawMerged;
      if (aborted(signal, ctx.res)) return;
      ctx.json(200, pageBody(ctx, offset, limit, merged.length, merged.slice(offset, offset + limit).map((row) => projectTrack(row, ctx.slot, ctx.providerName))));
    } catch (e) { if (!aborted(signal, ctx.res)) throw e; }
  }

  async function streamUrl(ctx) {
    requireMethod(ctx.req, 'GET'); assertQuery(ctx.url, ['uniqueId']);
    const value = ctx.url.searchParams.get('uniqueId');
    if (!value) fail(400, 'invalid_argument', '查询参数无效');
    const parsed = ids.parseUniqueId(value);
    const isForeign = parsed.provider !== ctx.providerName;
    if (isForeign) {
      if (parsed.slot !== ctx.slot) fail(404, 'stale_binding', '曲库绑定已变化');
      const allowedForeign = ctx.services?.sectionRoutes?.referencedProviders?.({client: ctx.client, slot: ctx.slot})?.has?.(parsed.provider);
      if (!allowedForeign) fail(404, 'stale_binding', '曲库绑定已变化');
    } else {
      ids.assertCurrent(parsed, ctx.slot, ctx.providerName);
    }
    const targetName = parsed.provider;
    const targetProvider = isForeign ? ctx.services?.servicesFor?.(targetName, true)?.provider : ctx.provider;
    if (!targetProvider || typeof targetProvider.resolvePlayback !== 'function') fail(501, 'unsupported', '当前曲库不支持播放');
    if (typeof ctx.playback?.create !== 'function') fail(501, 'unsupported', '当前宿主未提供播放');
    const targetCtx = isForeign ? {...ctx, providerName: targetName, provider: targetProvider} : ctx;
    const context = await loadAccount(targetCtx), revBefore = isAuthenticated(context) ? accountRevisionFor(targetCtx, context) : null;
    const slotPolicy = ctx.services?.slotAccountPolicy?.(targetName, {client: ctx.client, slot: ctx.slot}) || null;
    const pbCtx = slotPolicy?.hasOverride && slotPolicy.playbackProfile
      ? {authenticated: true, account: {...slotPolicy.playbackProfile, provider: targetName}} : context;
    const settings = ctx.services?.audioSettings || audioSettings;
    const playOpts = {
      authenticated: isAuthenticated(pbCtx),
      level: settings.levelFor(),
      allowLow: settings.allowLow(),
    };
    const matcher = ctx.services?.unavailableMatcher || null;
    const offer = matcher
      ? await matcher.resolveWithFallback({
        provider: targetProvider, providerName: targetName, rawId: parsed.rawTrackId,
        opts: playOpts, run: (fn) => runAs(targetCtx, pbCtx, fn),
        resolveOriginal: () => runAs(targetCtx, pbCtx, () => targetProvider.resolvePlayback(parsed.rawTrackId, playOpts)),
      })
      : await runAs(targetCtx, pbCtx, () => targetProvider.resolvePlayback(parsed.rawTrackId, playOpts));
    return verifiedPlayback(offer, settings, async (source, audioFile, live) => {
      if (revBefore) {
        const retired = loginFlows.isRetired?.(targetName, revBefore), after = await loadAccount(targetCtx);
        if (retired || !isAuthenticated(after) || loginFlows.currentAccount(targetName) !== revBefore || accountRevisionFor(targetCtx, after) !== revBefore) {
          fail(401, 'login_required', '请先登录当前曲库');
        }
      }
      let media;
      try { media = new URL(source?.url || ''); } catch { fail(403, 'playback_unavailable', '当前曲目不可播放'); }
      if (media.protocol !== 'http:' && media.protocol !== 'https:') fail(403, 'playback_unavailable', '当前曲目不可播放');
      const record = ctx.playback.create({
        client: ctx.client, slot: ctx.slot, bindingId: ids.bindingId(ctx.slot, ctx.providerName),
        rawTrackId: parsed.rawTrackId, providerName: targetName, accountRevision: revBefore, source, audioFile, live,
      });
      ctx.json(200, {url: 'http://127.0.0.1:' + ctx.req.socket.localPort + '/v1/audio/' + record.id, mimeType: typeof source.mimeType === 'string' && source.mimeType ? source.mimeType : null});
    }, {allowLive: true});
  }

  const ROUTES = {'/unbind': unbind, '/session': session, '/login': login, '/logout': logout, '/folders': folders, '/folders/items': folderItems, '/stream-url': streamUrl};

  return {
    async route(ctx) {
      loginFlows.dropMismatch(ctx.client, ctx.slot, bindingState(ctx).bindingId);
      if (ctx.route === '/unbind') { await unbind(ctx); return true; }
      if (await writer.route({...ctx, catalogCache, loadAccount: () => loadAccount(ctx), runAs: (c, w) => runAs(ctx, c, w), accountRevisionFor: (c) => accountRevisionFor(ctx, c)})) return true;
      if (ctx.route === '/search/tracks') { if (!ctx.url.searchParams.has('view')) return false; await search(ctx); return true; }
      const fn = ROUTES[ctx.route];
      if (!fn) return false;
      await fn(ctx);
      return true;
    },
    async audio({req, res, url, client, playback, mediaOptions}) {
      if (req.method !== 'GET' && req.method !== 'HEAD') fail(405, 'method_not_allowed', '不支持该请求方法');
      assertNoBody(req); assertQuery(url, []);
      const match = /^\/v1\/audio\/([A-Za-z0-9_-]{8,128})$/.exec(url.pathname);
      if (!match) fail(404, 'not_found', '播放实例不存在或已过期');
      cancelSignal(req, res);
      let record;
      if (typeof playback.acquireFor === 'function') {
        const acq = playback.acquireFor(match[1], client);
        if (acq.status === 'missing') fail(404, 'not_found', '播放实例不存在或已过期');
        if (acq.status === 'forbidden') fail(403, 'forbidden', '客户端身份不符');
        if (acq.status === 'revoked') fail(401, 'login_required', '请先登录当前曲库');
        record = acq.record;
      } else {
        record = playback.acquire(match[1]);
        if (!record) fail(404, 'not_found', '播放实例不存在或已过期');
        if (record.client !== client) { playback.release(record.id); fail(403, 'forbidden', '客户端身份不符'); }
      }
      const range = req.headers.range || '-';
      try {
        if (record.audioFile) await serveLocalFile(req, res, record.audioFile, record.source.mimeType);
        else if (record.live) await serveLiveStream(req, res, record.live);
        else {
          const options = client === 'virtualdj' && record.source.mimeType === 'audio/flac'
            ? {contentType: 'audio/flac', ...mediaOptions} : mediaOptions;
          await sendAudio(record.source, req, res, options);
        }
        console.error('playback ' + record.id + ' complete ' + res.statusCode + ' ' + range);
      } catch (e) {
        const cause = e?.mediaCause;
        const timedOut = cause === 'timeout' || (!cause && (e?.timeout === true || e?.code === 'UPSTREAM_TIMEOUT' || e?.name === 'TimeoutError'));
        const cancelled = cause === 'client_abort' || (!cause && !timedOut && Boolean(req.aborted || res.catalogAborted || e?.name === 'AbortError' || e?.code === 'ABORT_ERR'));
        const status = cancelled ? (res.headersSent ? res.statusCode : 0) : (res.headersSent ? res.statusCode : (describe ? describe(e).status : 502));
        console.error('playback ' + record.id + ' ' + (cancelled ? 'cancelled' : timedOut ? 'timeout' : 'error') + ' ' + status + ' ' + range);
        throw e;
      } finally { playback.release(record.id); }
    },
  };
}

module.exports = {createOnlineSource};
