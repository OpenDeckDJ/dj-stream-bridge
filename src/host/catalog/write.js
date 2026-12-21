'use strict';

const {createHash} = require('node:crypto');
const ids = require('./source-ids');
const {playlistAccess, normalizeRevision, hostPlaylistRevision, advanceHostPlaylistRevision} = require('./cache');

const MAX_BODY = 65536;
const TTL_MS = 10 * 60 * 1000;
const MAX_PER_ACCOUNT = 1024;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const TEXT = {
  invalid_argument: '请求参数无效', login_required: '请先登录当前曲库',
  forbidden: '无权访问当前资源', access_denied: '无权访问当前曲库内容',
  not_found: '请求的资源不存在', method_not_allowed: '不支持该请求方法',
  binding_conflict: '曲库绑定已变化', account_conflict: '当前账号已变化',
  revision_conflict: '歌单内容已变化', idempotency_conflict: '重复请求的内容不一致',
  ambiguous_item: '无法确定要移除的重复曲目', outcome_unknown: '写入结果无法确认',
  payload_too_large: '请求正文超出大小限制', unsupported_media_type: '请求正文类型不受支持',
  precondition_required: '缺少歌单版本条件', unsupported: '当前曲库不支持该功能',
  playback_low_bitrate: '当前音源码率低于所选音质要求', playback_unavailable: '当前曲目暂不可播放',
  upstream_error: '曲库或音频暂时不可用', rate_limited: '上游请求过于频繁，请稍后再试',
};

const WRITE_METHOD = {
  create: 'createPlaylist', update: 'updatePlaylist', delete: 'deletePlaylist',
  add: 'addPlaylistTracks', remove: 'removePlaylistTracks', like: 'setTrackLiked',
};

const STATUS_TABLE = {
  LOGIN_REQUIRED: [401, 'login_required'], login_required: [401, 'login_required'],
  ACCESS_DENIED: [403, 'access_denied'], access_denied: [403, 'access_denied'],
  FORBIDDEN: [403, 'forbidden'], forbidden: [403, 'forbidden'],
  NOT_FOUND: [404, 'not_found'], not_found: [404, 'not_found'],
  UNSUPPORTED: [501, 'unsupported'], UNSUPPORTED_CAPABILITY: [501, 'unsupported'], unsupported: [501, 'unsupported'],
  INVALID_ARGUMENT: [400, 'invalid_argument'], invalid_argument: [400, 'invalid_argument'],
  ambiguous_item: [409, 'ambiguous_item'], revision_conflict: [409, 'revision_conflict'],
  outcome_unknown: [409, 'outcome_unknown'],
  UPSTREAM_RISK_CONTROL: [429, 'rate_limited'], rate_limited: [429, 'rate_limited'],
  PLAYBACK_LOW_BITRATE: [403, 'playback_low_bitrate'], playback_low_bitrate: [403, 'playback_low_bitrate'],
  PLAYBACK_UNAVAILABLE: [403, 'playback_unavailable'], playback_unavailable: [403, 'playback_unavailable'],
};

const fail = (status, code) => { throw Object.assign(new Error(TEXT[code] || '请求失败'), {status, code}); };
const isTimeout = (e) => Boolean(e && (e.timeout === true || e.code === 'UPSTREAM_TIMEOUT' || e.code === 'ETIMEDOUT' || e.name === 'TimeoutError'));
const isMissing = (e) => Boolean(e && (e.status === 404 || e.code === 'NOT_FOUND' || e.code === 'not_found'));
const header = (req, name) => (typeof req.headers[name] === 'string' ? req.headers[name].trim() : '');
const authenticated = (ctx) => Boolean(ctx?.authenticated === true && ctx.account?.uid != null && ctx.account.uid !== '');
const uidOf = (ctx) => String(ctx.account.uid);
const trackIdOf = (e) => { const item = e?.item && typeof e.item === 'object' ? e.item : e; return item?.id != null ? String(item.id) : ''; };

function providerStatus(error) {
  const fb = {status: 502, code: 'upstream_error', error: TEXT.upstream_error};
  if (!error || typeof error !== 'object') return fb;
  if (isTimeout(error)) return {status: 409, code: 'outcome_unknown', error: TEXT.outcome_unknown};
  if (error.status && typeof error.code === 'string' && TEXT[error.code]) return {status: error.status, code: error.code, error: TEXT[error.code]};
  const hit = STATUS_TABLE[error.code];
  return hit ? {status: error.status || hit[0], code: hit[1], error: TEXT[hit[1]]} : fb;
}

function normalizeFailure(error) {
  if (error?.status && typeof error.code === 'string' && TEXT[error.code]) return error;
  const m = providerStatus(error);
  return Object.assign(new Error(m.error), {status: m.status, code: m.code});
}

function jsonMedia(value) {
  if (typeof value !== 'string' || !value) return false;
  const [type, ...params] = value.split(';').map((p) => p.trim());
  if (type.toLowerCase() !== 'application/json') return false;
  for (const param of params) {
    if (!param) continue;
    const eq = param.indexOf('=');
    const name = (eq === -1 ? param : param.slice(0, eq)).trim().toLowerCase();
    const raw = eq === -1 ? '' : param.slice(eq + 1).trim().toLowerCase().replace(/^"|"$/g, '');
    if (name === 'charset' && raw && raw !== 'utf-8') return false;
  }
  return true;
}

function decodeSegment(segment) {
  try { return decodeURIComponent(segment); }
  catch (e) { if (e instanceof URIError) fail(400, 'invalid_argument'); throw e; }
}

function matchWrite(route) {
  if (route === '/playlists') return {op: 'create'};
  let m = /^\/playlists\/([^/]+)$/.exec(route);
  if (m) return {op: 'playlist', playlistId: decodeSegment(m[1])};
  m = /^\/playlists\/([^/]+)\/items$/.exec(route);
  if (m) return {op: 'add', playlistId: decodeSegment(m[1])};
  m = /^\/playlists\/([^/]+)\/items\/([^/]+)$/.exec(route);
  if (m) return {op: 'remove', playlistId: decodeSegment(m[1]), itemId: decodeSegment(m[2])};
  m = /^\/me\/liked\/([^/]+)$/.exec(route);
  return m ? {op: 'like', trackId: decodeSegment(m[1])} : null;
}

function allowedMethod(op, method) {
  return (op === 'create' || op === 'add') ? method === 'POST'
    : op === 'remove' ? method === 'DELETE'
      : op === 'playlist' ? (method === 'PATCH' || method === 'DELETE')
        : op === 'like' && (method === 'PUT' || method === 'DELETE');
}

function normalizeName(value) {
  if (typeof value !== 'string') fail(400, 'invalid_argument');
  const trimmed = value.trim().normalize('NFC'), points = [...trimmed];
  if (points.length < 1 || points.length > 100) fail(400, 'invalid_argument');
  for (const ch of points) {
    const c = ch.codePointAt(0);
    if (c <= 0x1f || c === 0x7f || (c >= 0x80 && c <= 0x9f)) fail(400, 'invalid_argument');
  }
  return trimmed;
}

function entityTag(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return null;
  const inner = text.slice(1, -1);
  return !inner || inner === '*' || /[\s"]/.test(inner) ? null : inner;
}

function bindingOf(ctx) {
  const live = ctx.bindings?.current?.() || null;
  const snap = live || ctx.req?.bindingSnapshot || null;
  const item = snap?.get?.(ctx.client, ctx.slot) || null;
  if (item && item.provider === ctx.providerName) {
    return {bindingId: item.bindingId || ids.bindingId(ctx.slot, ctx.providerName), bindingRevision: Number.isInteger(item.bindingRevision) ? item.bindingRevision : 1};
  }
  return live ? null : {bindingId: ctx.bindingId || ids.bindingId(ctx.slot, ctx.providerName), bindingRevision: Number.isInteger(ctx.bindingRevision) ? ctx.bindingRevision : 1};
}

function numOrNull(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of keys) if (typeof obj[k] === 'number' && Number.isFinite(obj[k]) && obj[k] >= 0) return obj[k];
  return null;
}

async function readBody(req, required) {
  const declared = req.headers['content-length'];
  if (declared !== undefined && !/^(0|[1-9][0-9]*)$/.test(declared)) fail(400, 'invalid_argument');
  const len = declared === undefined ? null : Number(declared);
  if (len !== null && len > MAX_BODY) fail(413, 'payload_too_large');
  const framed = req.headers['transfer-encoding'] !== undefined || (len !== null && len > 0);
  if (!required) { if (framed) fail(400, 'invalid_argument'); return null; }
  if (!framed) fail(400, 'invalid_argument');
  if (!jsonMedia(req.headers['content-type'])) fail(415, 'unsupported_media_type');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > MAX_BODY) fail(413, 'payload_too_large');
    chunks.push(chunk);
  }
  if (len !== null && size !== len) fail(400, 'invalid_argument');
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { fail(400, 'invalid_argument'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail(400, 'invalid_argument');
  return parsed;
}

function parseScoped(parser, value) {
  try { return parser(value); }
  catch (e) { if (e?.status === 400) throw e; fail(400, 'invalid_argument'); }
}

function trackRefs(ctx, values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 100) fail(400, 'invalid_argument');
  const seen = new Set(), out = [];
  for (const value of values) {
    if (typeof value !== 'string') fail(400, 'invalid_argument');
    const parsed = parseScoped(ids.parseUniqueId, value);
    if (parsed.slot !== ctx.slot || parsed.provider !== ctx.providerName) fail(409, 'binding_conflict');
    if (!seen.has(parsed.rawTrackId)) { seen.add(parsed.rawTrackId); out.push(parsed.rawTrackId); }
  }
  if (!out.length) fail(400, 'invalid_argument');
  return out;
}

function normalizeResourceId(providerName, rawId) {
  if (!rawId) return '';
  const stripped = String(rawId).replace(/^pl_/, '');
  const pfx = providerName ? providerName + ':' : '';
  return pfx && stripped.startsWith(pfx) ? stripped.slice(pfx.length) : stripped;
}

function releasePluginCache(target, payload) {
  const cache = target?.cache || target?.catalogCache;
  const provider = target?.provider;
  const providerName = target?.providerName || payload.provider;
  const normId = normalizeResourceId(providerName, payload.rawResourceId || payload.rawPlaylistId || '');
  const normalized = normId ? {...payload, rawResourceId: normId, rawPlaylistId: normId} : payload;
  cache?.invalidate?.(normalized);
  if (typeof target?.broadcastSync === 'function') {
    try { target.broadcastSync(); } catch {}
  }
  if (typeof provider?.invalidateCache !== 'function') return;
  try { provider.invalidateCache(normalized); }
  catch (error) {
    const msg = '[catalog-write] invalidateCache failed: ' + (error?.message || String(error));
    if (typeof target?.log === 'function') target.log(msg); else console.error(msg);
    if (typeof cache?.invalidateProvider === 'function') return cache.invalidateProvider(providerName, {reason: 'plugin-invalidate-failed'});
    if (typeof cache?.invalidate === 'function') return cache.invalidate({...normalized, kinds: ['all'], abortInflight: true, reason: 'plugin-invalidate-failed'});
    fail(502, 'upstream_error');
  }
}

function createCatalogWriter(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = options.ttlMs || TTL_MS;
  const maxPerAccount = options.maxPerAccount || MAX_PER_ACCOUNT;
  const records = new Map(), byAccount = new Map(), queues = new Map();

  function dropRecord(scope) {
    const rec = records.get(scope);
    if (!rec) return;
    records.delete(scope);
    const list = byAccount.get(rec.accountKey), i = list ? list.indexOf(scope) : -1;
    if (i !== -1) list.splice(i, 1);
  }

  function claim(accountKey, scope, fingerprint) {
    for (const [k, rec] of [...records.entries()]) if (rec && !rec.pending && rec.expiresAt <= now()) dropRecord(k);
    const existing = records.get(scope);
    if (existing && (existing.pending || existing.expiresAt > now())) {
      if (existing.fingerprint !== fingerprint) fail(409, 'idempotency_conflict');
      return {owner: false, record: existing};
    }
    if (existing) dropRecord(scope);
    let list = byAccount.get(accountKey);
    if (!list) byAccount.set(accountKey, (list = []));
    while (list.length >= maxPerAccount) {
      const done = list.find((s) => records.get(s) && !records.get(s).pending);
      if (!done) fail(429, 'rate_limited');
      dropRecord(done);
    }
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    const record = {fingerprint, pending: true, accountKey, expiresAt: 0, promise, resolve, createdAt: now()};
    records.set(scope, record);
    list.push(scope);
    return {owner: true, record};
  }

  const settle = (record, outcome) => {
    record.pending = false;
    record.expiresAt = now() + ttlMs;
    record.result = outcome;
    record.resolve(outcome);
  };

  function enqueue(key, work) {
    let slot = queues.get(key);
    if (!slot) queues.set(key, (slot = {tail: Promise.resolve(), depth: 0}));
    slot.depth += 1;
    const run = slot.tail.then(work, work);
    const done = () => { if (--slot.depth === 0 && queues.get(key) === slot) queues.delete(key); };
    slot.tail = run.then(done, done);
    return run;
  }

  const runAs = (ctx, context, work) => (typeof ctx.runAs === 'function' ? ctx.runAs(context, work) : work());

  async function readPages(ctx, context, load) {
    const items = [], seen = new Set();
    let offset = 0, total = null, revision = null;
    for (let i = 0; i < 500; i += 1) {
      if (seen.has(offset)) return {complete: false, changed: true, items, total, revision};
      seen.add(offset);
      const page = await runAs(ctx, context, () => load(offset));
      if (!page || !Array.isArray(page.items) || !Number.isSafeInteger(page.total) || page.total < 0) return {complete: false, items, total, revision};
      if (total == null) total = page.total;
      else if (page.total !== total) return {complete: false, changed: true, items, total: page.total, revision};
      const norm = normalizeRevision(page.revision);
      if (norm) {
        if (revision && norm !== revision) return {complete: false, changed: true, items, total, revision: norm};
        revision = norm;
      }
      for (const row of page.items) { const item = row?.item || row; if (item) items.push(item); }
      if (offset >= total) return {complete: items.length === total, changed: items.length !== total, items, total, revision};
      if (!page.items.length) return {complete: false, items, total, revision};
      offset += page.items.length;
    }
    return {complete: offset >= total && items.length === total, changed: offset < total || items.length !== total, items, total, revision};
  }

  const readPlaylists = (ctx, context) => (typeof ctx.provider.getUserPlaylists === 'function'
    ? readPages(ctx, context, (offset) => ctx.provider.getUserPlaylists(uidOf(context), {limit: 200, offset})) : null);
  const readTracks = (ctx, context, id) => (typeof ctx.provider.getPlaylistTracks === 'function'
    ? readPages(ctx, context, (offset) => ctx.provider.getPlaylistTracks(id, {limit: 200, offset})) : null);

  async function readPlaylistStatus(ctx, context, rawId) {
    if (typeof ctx.provider.getPlaylist === 'function') {
      const row = await runAs(ctx, context, () => ctx.provider.getPlaylist(rawId));
      return {complete: true, item: row?.item || row || null};
    }
    const lists = await readPlaylists(ctx, context);
    return lists?.complete ? {complete: true, item: lists.items.find((r) => String(r.id) === rawId) || null} : {complete: false, item: null};
  }

  const trackCounts = (items) => {
    const m = new Map();
    for (const row of items || []) if (row?.id != null) m.set(String(row.id), (m.get(String(row.id)) || 0) + 1);
    return m;
  };

  function playlistBody(ctx, rawId, source, name) {
    const access = playlistAccess(source || {});
    return {
      bindingId: ids.bindingId(ctx.slot, ctx.providerName),
      playlist: {
        path: ids.folderPath(ctx.slot, ctx.providerName, 'playlist', rawId), kind: 'playlist',
        name: typeof name === 'string' ? name : (typeof source?.title === 'string' ? source.title : ''),
        revision: advanceHostPlaylistRevision({provider: ctx.providerName, accountRevision: ctx.accountRevision, rawPlaylistId: rawId, native: source?.revision}),
        total: numOrNull(source, ['trackCount', 'count', 'total']),
        editable: access.editable, deletable: access.deletable,
      },
    };
  }

  const itemMutationBody = (ctx, rawId, updated, countKey) => ({
    bindingId: ids.bindingId(ctx.slot, ctx.providerName),
    path: ids.folderPath(ctx.slot, ctx.providerName, 'playlist', rawId),
    revision: advanceHostPlaylistRevision({provider: ctx.providerName, accountRevision: ctx.accountRevision, rawPlaylistId: rawId, native: updated?.revision || null}),
    total: numOrNull(updated, ['trackCount', 'count', 'total']),
    changed: numOrNull(updated, [countKey]),
  });

  async function recheck(ctx, spec) {
    const binding = bindingOf(ctx);
    if (!binding || binding.bindingId !== spec.bindingId || binding.bindingRevision !== spec.bindingRevision) fail(409, 'binding_conflict');
    const context = typeof ctx.loadAccount === 'function' ? await ctx.loadAccount() : {authenticated: false, account: null};
    if (!authenticated(context)) fail(401, 'login_required');
    const accRev = typeof ctx.accountRevisionFor === 'function' ? ctx.accountRevisionFor(context) : null;
    if (!accRev || accRev !== spec.accountRevision) fail(409, 'account_conflict');
    return context;
  }

  async function guarded(work, confirm) {
    try { return await work(); }
    catch (error) {
      if (!isTimeout(error)) throw error;
      try {
        const verdict = await confirm();
        if (verdict?.ok) return verdict.value;
        if (verdict?.failed) throw error;
      } catch (readError) {
        if (readError?.code === 'outcome_unknown' || readError === error) throw readError;
      }
      fail(409, 'outcome_unknown');
    }
  }

  async function execute(ctx, spec, context) {
    const provider = ctx.provider || {};
    const requiredFn = spec.op === 'playlist' ? (spec.method === 'DELETE' ? 'deletePlaylist' : 'updatePlaylist') : WRITE_METHOD[spec.op];
    if (!requiredFn || typeof provider[requiredFn] !== 'function') fail(501, 'unsupported');
    const notify = (detail) => releasePluginCache({provider, cache: ctx.catalogCache, providerName: ctx.providerName, log: ctx.log},
      {...detail, provider: ctx.providerName, accountRevision: ctx.accountRevision});
    context = await recheck(ctx, spec);

    if (spec.op === 'create') {
      const before = await readPlaylists(ctx, context);
      const beforeIds = before?.complete ? new Set(before.items.map((r) => String(r.id))) : null;
      const created = await guarded(() => runAs(ctx, context, () => provider.createPlaylist(spec.name)), async () => {
        const after = await readPlaylists(ctx, context);
        if (!beforeIds || !after?.complete) return {unknown: true};
        const fresh = after.items.filter((r) => r && !beforeIds.has(String(r.id)) && (r.title === spec.name || r.name === spec.name));
        return fresh.length === 1 ? {ok: true, value: fresh[0]} : fresh.length === 0 ? {failed: true} : {unknown: true};
      });
      const rawId = created?.id != null ? String(created.id) : null;
      if (!rawId) fail(502, 'upstream_error');
      const body = playlistBody(ctx, rawId, created, spec.name);
      notify({reason: 'create'});
      return {status: 201, body};
    }

    const rawId = spec.rawPlaylistId;
    return enqueue(ctx.providerName + '\0' + ctx.accountRevision + '\0' + (rawId || spec.op), async () => {
      context = await recheck(ctx, spec);
      if (spec.op === 'like') {
        const confirmed = await guarded(() => runAs(ctx, context, () => provider.setTrackLiked(spec.rawTrackId, spec.liked)), async () => {
          let after = {known: false};
          if (typeof provider.isTrackLiked === 'function') {
            const val = await runAs(ctx, context, () => provider.isTrackLiked(spec.rawTrackId));
            if (typeof val === 'boolean') after = {known: true, liked: val};
            else if (typeof val?.liked === 'boolean') after = {known: true, liked: val.liked};
          } else if (typeof provider.getLikedTracks === 'function') {
            const page = await readPages(ctx, context, (offset) => provider.getLikedTracks(uidOf(context), {limit: 200, offset}));
            if (page?.complete) after = {known: true, liked: page.items.some((r) => r && String(r.id) === spec.rawTrackId)};
          }
          return !after.known ? {unknown: true} : after.liked === spec.liked ? {ok: true, value: {liked: spec.liked}} : {failed: true};
        });
        notify({reason: spec.liked ? 'like' : 'unlike', rawTrackIds: [spec.rawTrackId]});
        return {status: 200, body: {bindingId: ids.bindingId(ctx.slot, ctx.providerName), uniqueId: ids.uniqueId(ctx.slot, ctx.providerName, spec.rawTrackId), liked: typeof confirmed?.liked === 'boolean' ? confirmed.liked : spec.liked}};
      }

      const status = await readPlaylistStatus(ctx, context, rawId);
      const current = status.complete ? status.item : null;
      if (!current) fail(404, 'not_found');
      const revision = hostPlaylistRevision({provider: ctx.providerName, accountRevision: ctx.accountRevision, rawPlaylistId: rawId, native: current.revision});
      if (!revision || revision !== spec.precondition) fail(409, 'revision_conflict');
      const access = playlistAccess(current);

      if (spec.op === 'playlist' && spec.method === 'DELETE') {
        if (!access.deletable) fail(403, 'access_denied');
        await guarded(() => runAs(ctx, context, () => provider.deletePlaylist(rawId)), async () => {
          const again = await readPlaylistStatus(ctx, context, rawId);
          return !again.complete ? {unknown: true} : !again.item ? {ok: true, value: {deleted: true}} : {failed: true};
        });
        notify({reason: 'delete', rawResourceId: rawId, rawPlaylistId: rawId});
        return {status: 200, body: {bindingId: ids.bindingId(ctx.slot, ctx.providerName), path: ids.folderPath(ctx.slot, ctx.providerName, 'playlist', rawId), deleted: true}};
      }
      if (!access.editable) fail(403, 'access_denied');
      if (spec.op === 'playlist') {
        const updated = await guarded(() => runAs(ctx, context, () => provider.updatePlaylist(rawId, {name: spec.name})), async () => {
          const again = (await readPlaylistStatus(ctx, context, rawId)).item;
          return !again ? {unknown: true} : (again.title === spec.name || again.name === spec.name) ? {ok: true, value: again} : {failed: true};
        });
        notify({reason: 'update', rawResourceId: rawId, rawPlaylistId: rawId});
        return {status: 200, body: playlistBody(ctx, rawId, updated || current, spec.name)};
      }
      if (spec.op === 'add') {
        const beforeCounts = current.trackCount === 0 ? new Map() : (() => null)();
        const pre = beforeCounts ? {complete: true, counts: beforeCounts} : await readTracks(ctx, context, rawId).then((r) => (r?.complete ? {complete: true, counts: trackCounts(r.items)} : null));
        const updated = await guarded(() => runAs(ctx, context, () => provider.addPlaylistTracks(rawId, spec.trackIds)), async () => {
          const tracks = await readTracks(ctx, context, rawId);
          if (!pre?.complete || !tracks?.complete) return {unknown: true};
          const after = trackCounts(tracks.items);
          const deltas = spec.trackIds.map((id) => ({before: pre.counts.get(id) || 0, delta: (after.get(id) || 0) - (pre.counts.get(id) || 0)}));
          if (deltas.some((d) => d.delta < 0)) return {unknown: true};
          const inc = deltas.reduce((s, d) => s + d.delta, 0);
          if (inc === 0) return deltas.some((d) => d.before > 0) ? {unknown: true} : {failed: true};
          if (deltas.some((d) => d.delta <= 0)) return {unknown: true};
          return {ok: true, value: {revision: tracks.revision, trackCount: tracks.total, added: deltas.every((d) => d.delta === 1) ? inc : null}};
        });
        notify({reason: 'add', rawResourceId: rawId, rawPlaylistId: rawId, rawTrackIds: spec.trackIds});
        return {status: 200, body: itemMutationBody(ctx, rawId, updated, 'added')};
      }

      const item = parseScoped(ids.parseItemId, spec.itemId);
      if (item.slot !== ctx.slot || item.provider !== ctx.providerName) fail(409, 'binding_conflict');
      if (item.rawPlaylistId !== rawId) fail(404, 'not_found');
      if (item.revision !== spec.precondition) fail(409, 'revision_conflict');
      const tracks = await readTracks(ctx, context, rawId);
      if (!tracks?.complete) fail(409, tracks?.changed ? 'revision_conflict' : 'ambiguous_item');
      if ((tracks.revision || revision) !== spec.precondition) fail(409, 'revision_conflict');
      if (!Number.isInteger(item.position) || item.position < 0 || item.position >= tracks.items.length) fail(404, 'not_found');
      const located = tracks.items[item.position];
      if (!located || String(located.id) !== item.rawTrackId) fail(409, 'revision_conflict');
      const upstream = located.entryId || located.upstreamItemId || null;
      if (item.upstreamItemId && (!upstream || String(upstream) !== item.upstreamItemId)) fail(409, 'revision_conflict');
      const copies = tracks.items.filter((r) => r && String(r.id) === item.rawTrackId).length;
      if (copies !== 1) fail(409, 'ambiguous_item');
      const updated = await guarded(() => runAs(ctx, context, () => provider.removePlaylistTracks(rawId, [item.rawTrackId])), async () => {
        const again = await readTracks(ctx, context, rawId);
        if (!again?.complete) return {unknown: true};
        const left = again.items.filter((r) => r && String(r.id) === item.rawTrackId).length;
        return left === copies - 1 ? {ok: true, value: {revision: again.revision, trackCount: again.total, removed: 1}}
          : left === copies ? {failed: true} : {unknown: true};
      });
      notify({reason: 'remove', rawResourceId: rawId, rawPlaylistId: rawId, rawTrackIds: [item.rawTrackId]});
      return {status: 200, body: itemMutationBody(ctx, rawId, updated, 'removed')};
    });
  }

  async function perform(ctx, matched) {
    const site = ctx.req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') fail(403, 'forbidden');
    if ([...ctx.url.searchParams.keys()].length) fail(400, 'invalid_argument');
    const method = ctx.req.method;
    if (!allowedMethod(matched.op, method)) fail(405, 'method_not_allowed');
    const body = await readBody(ctx.req, matched.op === 'create' || matched.op === 'add' || (matched.op === 'playlist' && method === 'PATCH'));
    const params = {};
    if (matched.op === 'create' || (matched.op === 'playlist' && method === 'PATCH')) {
      if (Object.keys(body).some((k) => k !== 'name')) fail(400, 'invalid_argument');
      params.name = normalizeName(body.name);
    } else if (matched.op === 'add') {
      if (Object.keys(body).some((k) => k !== 'trackIds')) fail(400, 'invalid_argument');
      params.trackIds = trackRefs(ctx, body.trackIds);
    } else if (body) fail(400, 'invalid_argument');

    const bindingHdr = header(ctx.req, 'x-bridge-binding-id');
    const revHdr = header(ctx.req, 'x-bridge-binding-revision');
    const accHdr = header(ctx.req, 'x-bridge-account-revision');
    const idempotency = header(ctx.req, 'idempotency-key');
    if (!UUID_V4.test(idempotency) || !/^a1\.[A-Za-z0-9_-]{4,80}$/.test(accHdr) || !/^(0|[1-9][0-9]*)$/.test(revHdr)) fail(400, 'invalid_argument');
    const parsedBinding = parseScoped(ids.parseBindingId, bindingHdr);
    const binding = bindingOf(ctx);
    if (!binding || parsedBinding.slot !== ctx.slot || parsedBinding.provider !== ctx.providerName || bindingHdr !== binding.bindingId || Number(revHdr) !== binding.bindingRevision) {
      fail(409, 'binding_conflict');
    }
    const context = typeof ctx.loadAccount === 'function' ? await ctx.loadAccount() : {authenticated: false, account: null};
    if (!authenticated(context)) fail(401, 'login_required');
    const accountRevision = typeof ctx.accountRevisionFor === 'function' ? ctx.accountRevisionFor(context) : null;
    if (!accountRevision || accountRevision !== accHdr) fail(409, 'account_conflict');

    let rawPlaylistId = null, rawTrackId = null, precondition = null;
    if (matched.playlistId) {
      const p = parseScoped(ids.parseFolderPath, matched.playlistId);
      if (p.kind !== 'playlist') fail(404, 'not_found');
      if (p.slot !== ctx.slot || p.provider !== ctx.providerName) fail(409, 'binding_conflict');
      rawPlaylistId = p.rawPlaylistId;
    }
    if (matched.trackId) {
      const p = parseScoped(ids.parseUniqueId, matched.trackId);
      if (p.slot !== ctx.slot || p.provider !== ctx.providerName) fail(409, 'binding_conflict');
      rawTrackId = p.rawTrackId;
    }
    if (matched.op === 'add' || matched.op === 'remove' || matched.op === 'playlist') {
      const rawIf = header(ctx.req, 'if-match');
      if (!rawIf) fail(428, 'precondition_required');
      precondition = entityTag(rawIf);
      if (!precondition) fail(400, 'invalid_argument');
    }

    const spec = {
      op: matched.op, method, name: params.name, trackIds: params.trackIds, rawPlaylistId, rawTrackId,
      itemId: matched.itemId, liked: method === 'PUT', precondition,
      bindingId: binding.bindingId, bindingRevision: binding.bindingRevision, accountRevision,
    };
    const scope = [ctx.client, ctx.slot, binding.bindingRevision, ctx.providerName, accountRevision, idempotency].join('\0');
    const fingerprint = createHash('sha256').update(JSON.stringify({
      method, route: ctx.route, precondition: precondition || null,
      params: {name: params.name || null, trackIds: params.trackIds || null, rawPlaylistId, rawTrackId, itemId: matched.itemId || null, liked: matched.op === 'like' ? method === 'PUT' : null},
    })).digest('hex');
    const claimed = claim(ctx.providerName + '\0' + accountRevision, scope, fingerprint);
    if (!claimed.owner) {
      const outcome = await claimed.record.promise;
      if (!outcome?.ok) throw outcome.error;
      return ctx.json(outcome.value.status, outcome.value.body);
    }
    try {
      const result = await execute({...ctx, accountRevision}, spec, context);
      settle(claimed.record, {ok: true, value: result});
      ctx.json(result.status, result.body);
    } catch (error) {
      const mapped = normalizeFailure(error);
      if (claimed.record.pending) settle(claimed.record, {ok: false, error: mapped});
      throw mapped;
    }
  }

  async function route(ctx) {
    const matched = matchWrite(ctx.route);
    if (!matched) return false;
    if ((ctx.req.method === 'GET' || ctx.req.method === 'HEAD') && (matched.op === 'playlist' || matched.op === 'add')) return false;
    await perform(ctx, matched);
    return true;
  }

  return {route, claim, records, queues};
}

async function loadCatalogPlaylist(catalog, id) {
  try {
    const row = await catalog.playlist(id);
    if (!row) fail(404, 'not_found');
    return row;
  } catch (e) { if (isMissing(e)) fail(404, 'not_found'); throw e; }
}

async function loadCatalogTracks(catalog, id) {
  const first = await catalog.playlistTracks(id, {limit: 100, offset: 0});
  const items = [...(first?.items || [])];
  const reported = Number(first?.totalNumberOfItems ?? first?.total ?? items.length);
  for (let offset = items.length; offset < reported && offset <= 10000;) {
    const batch = (await catalog.playlistTracks(id, {limit: 100, offset}))?.items || [];
    if (!batch.length) break;
    items.push(...batch);
    offset += batch.length;
  }
  return items;
}

async function resolveTrack(fn, value) {
  if (typeof fn !== 'function') fail(404, 'not_found');
  let raw;
  try { raw = await fn(value); }
  catch (e) { if (isMissing(e) || e?.code === 'INVALID_ARGUMENT' || e?.code === 'invalid_argument') fail(404, 'not_found'); throw e; }
  if (raw == null || String(raw) === '') fail(404, 'not_found');
  return String(raw);
}

async function applyProviderWrite(detail) {
  const provider = detail.provider || {};
  if (detail.op === 'favoritePlaylist') fail(501, 'unsupported');
  const method = WRITE_METHOD[detail.op];
  if (!method || typeof provider[method] !== 'function') fail(501, 'unsupported');
  let result;
  try {
    const calls = {
      create: () => provider.createPlaylist(detail.name, detail.patch || {}),
      update: () => provider.updatePlaylist(detail.playlistId, {name: detail.name}),
      delete: () => provider.deletePlaylist(detail.playlistId),
      add: () => provider.addPlaylistTracks(detail.playlistId, detail.trackIds),
      remove: () => provider.removePlaylistTracks(detail.playlistId, detail.trackIds),
      like: () => provider.setTrackLiked(detail.trackId, detail.liked === true),
    };
    result = await calls[detail.op]();
  } catch (e) { if (isTimeout(e)) fail(409, 'outcome_unknown'); throw e; }
  if (result == null) fail(502, 'upstream_error');
  if (detail.op === 'create' && !(result.id != null && String(result.id).trim())) fail(502, 'upstream_error');
  if (detail.op === 'delete' && result.deleted === false) fail(502, 'upstream_error');
  if (detail.op === 'like' && typeof result.liked === 'boolean' && result.liked !== (detail.liked === true)) fail(502, 'upstream_error');
  releasePluginCache(detail, {
    provider: detail.providerName, accountRevision: detail.accountRevision,
    reason: detail.op === 'like' ? (detail.liked === true ? 'like' : 'unlike') : detail.op,
    rawResourceId: detail.playlistId || '', rawPlaylistId: detail.playlistId || '',
    rawTrackIds: detail.trackIds || (detail.trackId ? [detail.trackId] : undefined), uid: detail.uid,
  });
  return result;
}

async function commitCatalogWrite(detail) {
  const {op, catalog, provider = {}} = detail;
  if (op === 'favoritePlaylist' || op === 'create') return applyProviderWrite(detail);
  if (op === 'like') {
    if (typeof provider.setTrackLiked !== 'function') fail(501, 'unsupported');
    const trackId = typeof detail.resolveTrackId === 'function' ? await resolveTrack(detail.resolveTrackId, detail.trackId) : detail.trackId;
    return applyProviderWrite({...detail, trackId});
  }
  if (typeof catalog?.playlist !== 'function') fail(404, 'not_found');
  const catalogId = detail.catalogPlaylistId || detail.playlistId;
  const current = await loadCatalogPlaylist(catalog, catalogId);
  const access = playlistAccess(current);
  if (op === 'delete' ? !access.deletable : !access.editable) fail(403, 'access_denied');
  const revision = typeof current.revision === 'string' && current.revision ? current.revision : null;
  if (detail.expectedRevision && revision && detail.expectedRevision !== revision) fail(409, 'revision_conflict');
  if (op === 'update' || op === 'delete') return applyProviderWrite(detail);
  if (op === 'add') {
    const seen = new Set(), trackIds = [];
    for (const id of detail.trackIds || []) {
      const raw = await resolveTrack(detail.resolveTrackId, id);
      if (!seen.has(raw)) { seen.add(raw); trackIds.push(raw); }
    }
    if (!trackIds.length) fail(404, 'not_found');
    return applyProviderWrite({...detail, trackIds});
  }
  if (op === 'remove' && Number.isInteger(detail.position)) {
    const items = await loadCatalogTracks(catalog, catalogId);
    if (detail.position < 0 || detail.position >= items.length) fail(404, 'not_found');
    const identity = trackIdOf(items[detail.position]);
    if (!identity) fail(404, 'not_found');
    if (items.filter((e) => trackIdOf(e) === identity).length !== 1) fail(409, 'ambiguous_item');
    return applyProviderWrite({...detail, trackIds: [await resolveTrack(detail.resolveTrackId, identity)]});
  }
  if (op === 'remove') return applyProviderWrite({...detail, trackIds: [await resolveTrack(detail.resolveTrackId, detail.trackId)]});
  return applyProviderWrite(detail);
}

module.exports = {createCatalogWriter, applyProviderWrite, commitCatalogWrite, providerStatus, TEXT};
