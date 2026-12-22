'use strict';

const {createCatalog} = require('./catalog/formats');
const {catalogURL, capabilitiesOf, readCatalog, assertNoBody, assertQuery} = require('./catalog/read');
const {createOnlineSource} = require('./catalog/online-source');
const {createPlaybackTable} = require('./catalog/playback');
const {createAudioSettingsStore} = require('./catalog/audio-settings');

const LEGACY = {
  INVALID_ARGUMENT: 'invalid_argument', LOGIN_REQUIRED: 'login_required', ACCESS_DENIED: 'access_denied',
  PLAYBACK_UNAVAILABLE: 'playback_unavailable', PLAYBACK_LOW_BITRATE: 'playback_unavailable',
  NOT_FOUND: 'not_found', UPSTREAM_RISK_CONTROL: 'rate_limited',
  UNSUPPORTED_CAPABILITY: 'unsupported', UNSUPPORTED: 'unsupported',
  UPSTREAM_ERROR: 'upstream_error', UPSTREAM_TIMEOUT: 'upstream_error',
};

const ERRORS = {
  invalid_argument: [400, '请求参数无效'], invalid_path: [400, '请求路径不合法'],
  login_required: [401, '请先登录当前曲库'], forbidden: [403, '无权访问当前资源'],
  access_denied: [403, '无权访问当前曲库内容'], playback_unavailable: [403, '当前曲目不可播放'],
  slot_not_found: [404, '未绑定的曲库入口'], not_found: [404, '请求的资源不存在'],
  stale_binding: [404, '曲库绑定已变化'], method_not_allowed: [405, '不支持该请求方法'],
  binding_conflict: [409, '曲库绑定已变化'], account_conflict: [409, '当前账号已变化'],
  revision_conflict: [409, '歌单内容已变化'], idempotency_conflict: [409, '重复请求的内容不一致'],
  ambiguous_item: [409, '无法确定要移除的重复曲目'], outcome_unknown: [409, '写入结果无法确认'],
  payload_too_large: [413, '请求正文超出大小限制'], unsupported_media_type: [415, '请求正文类型不受支持'],
  range_not_satisfiable: [416, '请求范围无效'], precondition_required: [428, '缺少歌单版本条件'],
  rate_limited: [429, '上游请求过于频繁，请稍后再试'], unsupported: [501, '当前曲库不支持该功能'],
  login_unavailable: [501, '请在宿主中完成登录'], logout_unavailable: [501, '当前宿主未提供退出登录操作'],
  upstream_error: [502, '曲库或音频暂时不可用'], client_lookup_failed: [503, '无法识别本机客户端进程'],
};

const BY_STATUS = {
  400: 'invalid_argument', 401: 'login_required', 403: 'forbidden', 404: 'not_found',
  405: 'method_not_allowed', 416: 'range_not_satisfiable', 429: 'rate_limited',
  501: 'unsupported', 502: 'upstream_error', 503: 'client_lookup_failed',
};

const pluginEntries = (plugins) => (plugins?.current instanceof Map ? plugins.current : plugins);

function slotsFor(client, slots, req, bindings) {
  const snap = req.bindingSnapshot || bindings?.current?.() || null;
  if (typeof snap?.list !== 'function') return slots;
  return new Map(snap.list(client).map((i) => [i.slot, i.provider]));
}

function describeError(error) {
  const src = error && typeof error === 'object' ? error : {};
  const mapped = LEGACY[src.code] || (Object.hasOwn(ERRORS, src.code) ? src.code : null);
  const status = mapped ? ERRORS[mapped][0] : (Object.hasOwn(BY_STATUS, src.status) ? src.status : 502);
  const code = mapped || BY_STATUS[status] || 'upstream_error';
  return {status, body: {code, error: ERRORS[code]?.[1] || '请求失败'}};
}

function slotHandler(client, slots, plugins, idMapPath, options = {}) {
  const {account, withAccount, services, bindings, mediaOptions, loginTimeoutMs} = options;
  const audioSettings = options.audioSettings || services?.audioSettings || createAudioSettingsStore();
  const playback = options.playback || createPlaybackTable();
  services?.attachPlayback?.(playback);
  const online = createOnlineSource({describeError, loginTimeoutMs, loginFlows: options.loginFlows, catalogCache: options.catalogCache, writer: options.writer, audioSettings});
  const catalogs = new Map();

  const handler = async (req, res) => {
    function json(status, value) {
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      const body = JSON.stringify(value);
      res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'});
      res.end(body);
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const active = slotsFor(client, slots, req, bindings), url = catalogURL(req);
      if (!url) return json(403, {code: 'forbidden', error: '拒绝外部来源'});
      const framed = req.headers['transfer-encoding'] !== undefined || (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0');
      if ((req.method === 'GET' || req.method === 'HEAD') && framed) assertNoBody(req);
      if (url.pathname === '/v1/audio' || url.pathname.startsWith('/v1/audio/')) return await online.audio({req, res, json, url, client, playback, mediaOptions});
      if (url.pathname === '/v1/slots') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, {code: 'method_not_allowed', error: '曲库插槽只读'});
        assertQuery(url, []);
        const entries = pluginEntries(plugins);
        const visible = {};
        for (const [slot, name] of active.entries()) {
          const entry = entries?.get?.(name);
          if (/^(?:vhost|ext)-/.test(slot) && entry?.provider?.virtualHostOnly) continue;
          visible[slot] = name;
        }
        return json(200, visible);
      }
      const match = /^\/v1\/slots\/([a-z0-9-]+)(\/.*)$/.exec(url.pathname);
      if (match && !active.has(match[1]) && match[2] === '/unbind' && req.method === 'POST') {
        return await online.route({req, res, json, url, route: '/unbind', client, slot: match[1], providerName: '', provider: {}, entry: null, services, account, withAccount, playback, bindings, bindingRevision: 0, currentProvider: () => null});
      }
      if (!match || !active.has(match[1])) return json(404, {code: 'slot_not_found', error: '未绑定的曲库入口'});
      const [, slot, route] = match, name = active.get(slot), entry = pluginEntries(plugins).get(name);
      if (!entry) return json(404, {code: 'slot_not_found', error: '未绑定的曲库入口'});
      const bound = (req.bindingSnapshot || bindings?.current?.())?.get?.(client, slot) || null;
      const inSlot = (work) => (typeof services?.withSlotContext === 'function' ? services.withSlotContext({client, slot}, work) : work());
      if (await inSlot(() => online.route({
        req, res, json, url, route, client, slot, providerName: name, provider: entry.provider, entry,
        services, account, withAccount, playback, bindings, bindingId: bound?.bindingId,
        bindingRevision: Number.isInteger(bound?.bindingRevision) ? bound.bindingRevision : 1,
        currentProvider: () => slotsFor(client, slots, {bindingSnapshot: null}, bindings).get(slot),
      }))) return;

      if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, {code: 'method_not_allowed', error: '曲库插槽只读'});
      const {provider, chartId} = entry;
      if (route === '/capabilities') {
        const c = capabilitiesOf(name, provider);
        return json(200, {provider: name, search: c.search, track: c.track, playlist: c.playlist, userPlaylists: c.userPlaylists, likedTracks: c.likedTracks, playback: c.playback});
      }
      if (!catalogs.has(name)) catalogs.set(name, createCatalog(client, provider, {providerName: name, chartId, idMapPath}));
      const personal = route === '/me/playlists' || route === '/me/liked', playbackRoute = /^\/tracks\/[^/]+\/(?:source|audio)$/.test(route);
      let accountContext;
      if (personal || playbackRoute) {
        if (typeof services?.accountFor === 'function') accountContext = await services.accountFor(name, {required: personal});
        else if (typeof account === 'function') {
          const s = await account();
          const ok = Boolean(s && (s.authenticated === true || (s.authenticated !== false && ((s.uid != null && s.uid !== '') || (typeof s.cookie === 'string' && s.cookie.trim() !== '')))));
          accountContext = {authenticated: ok, account: ok ? s : null};
        }
      }
      const wrap = services?.withAccount || withAccount;
      const run = (work) => (wrap && accountContext ? wrap(accountContext.account && typeof accountContext.account === 'object' ? {...accountContext.account, provider: name} : accountContext.account, work) : work());
      return await run(() => readCatalog({
        req, res, json, url, route, provider, catalog: catalogs.get(name), accountContext, audioSettings,
        resolvePlayback: (id, auth) => provider.resolvePlayback(id, {
          authenticated: Boolean(auth?.authenticated),
          level: audioSettings.levelFor(),
          allowLow: audioSettings.allowLow(),
        }),
      }));
    } catch (error) {
      if (res.catalogAborted || res.destroyed || res.headersSent || res.writableEnded || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
        if (!res.writableEnded && !res.destroyed) res.destroy();
        return;
      }
      const d = describeError(error);
      json(d.status, d.body);
    }
  };
  handler.close = () => {
    for (const c of catalogs.values()) { try { c?.close?.(); } catch {} }
    catalogs.clear();
  };
  return handler;
}

module.exports = {slotHandler, describeError};
