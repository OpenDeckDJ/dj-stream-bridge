'use strict';

const LIBRARY_FRESH_MS = 3 * 60 * 1000;
const LIBRARY_STALE_MS = 15 * 60 * 1000;
const PLAYLIST_FRESH_MS = 3 * 60 * 1000;
const LIKED_FRESH_MS = 2 * 60 * 1000;
const SEARCH_FRESH_MS = 15 * 1000;
const REASON_KINDS = {
  create: ['library', 'search'], update: ['library', 'playlist', 'search'], delete: ['library', 'playlist', 'search'],
  add: ['library', 'playlist', 'search'], remove: ['library', 'playlist', 'search'], like: ['liked', 'playlist', 'search'], unlike: ['liked', 'playlist', 'search'],
};

const abortError = () => Object.assign(new Error('请求已取消'), {name: 'AbortError', code: 'ABORT_ERR'});
const unwrapRow = (row) => (row && typeof row === 'object' && row.item && typeof row.item === 'object' && typeof row.type === 'string' ? row.item : row);
const rawIdentity = (s) => (s && typeof s === 'object' && (s.id != null || s.uuid != null) ? String(s.id ?? s.uuid) : null);
const isRateLimited = (e) => Boolean(e && typeof e === 'object' && (e.status === 429 || e.code === 'rate_limited' || e.code === 'UPSTREAM_RISK_CONTROL'));
const normalizeRevision = (v) => (typeof v === 'string' && v ? (v.startsWith('p1.') ? v : 'p1.' + Buffer.from(v, 'utf8').toString('base64url')) : null);

function playlistAccess(source) {
  const row = source && typeof source === 'object' ? source : {};
  const favorited = row.favorited === true || row.subscribed === true;
  const owned = row.owned === true || (row.owned !== false && !favorited);
  return {owned, favorited, editable: owned ? row.editable !== false : row.editable === true, deletable: owned ? row.deletable !== false : row.deletable === true};
}

const hostVersions = new Map();
const hostKey = (d) => [d?.provider || '', d?.accountRevision || '', d?.rawPlaylistId == null ? '' : String(d.rawPlaylistId)].join('\0');
function hostPlaylistRevision(detail, advance = false) {
  const norm = normalizeRevision(detail?.native);
  if (norm) return norm;
  const key = hostKey(detail);
  const row = hostVersions.get(key) || {n: advance ? 0 : 1};
  if (advance) row.n += 1;
  hostVersions.set(key, row);
  return 'p1.h' + row.n.toString(36);
}
const advanceHostPlaylistRevision = (detail) => hostPlaylistRevision(detail, true);

function dedupePlaylists(rows) {
  const order = [], map = new Map();
  let anon = 0;
  for (const row of rows || []) {
    const source = unwrapRow(row), id = rawIdentity(source);
    const key = id == null ? '\0missing:' + (anon++) : id;
    if (!map.has(key)) {
      map.set(key, source && typeof source === 'object' && id != null ? {...source, ...(({owned, favorited}) => ({owned, favorited}))(playlistAccess(source))} : source);
      order.push(key);
      continue;
    }
    if (id == null) continue;
    const ex = map.get(key), left = playlistAccess(ex), right = playlistAccess(source);
    const owned = left.owned || right.owned, favorited = left.favorited || right.favorited;
    const base = right.owned && !left.owned ? source : ex;
    map.set(key, {...base, title: typeof base.title === 'string' && base.title ? base.title : source.title, owned, favorited, editable: owned ? base.editable !== false : false, deletable: owned ? base.deletable !== false : false});
  }
  return order.map((k) => map.get(k));
}

async function collectPlaylistSnapshot(loadPage, {pageSize = 100, concurrency = 4, signal} = {}) {
  let reported = null;
  async function readAt(offset) {
    if (signal?.aborted) throw abortError();
    for (let attempt = 0; ; attempt++) {
      const page = await loadPage({limit: pageSize, offset, signal});
      const batch = page?.items;
      const t = page?.totalNumberOfItems ?? page?.total;
      if (t != null && Number.isFinite(Number(t))) reported = Number(t);
      const wrongPage = page?.offset != null && Number(page.offset) !== offset;
      const prematureEnd = !batch?.length && reported != null && offset < reported;
      if (Array.isArray(batch) && !wrongPage && !prematureEnd) return {page, batch};
      if (signal?.aborted) throw abortError();
      if (attempt) throw Object.assign(new Error('歌单分页未完整返回，请刷新重试'), {code: 'UPSTREAM_ERROR', status: 502});
    }
  }
  const first = await readAt(0);
  const items = [...first.batch];
  let offset = first.batch.length;
  const effectiveLimit = first.page.limit > 0 ? Math.min(pageSize, first.page.limit) : pageSize;

  if (first.batch.length && (reported != null ? offset < reported : first.batch.length >= effectiveLimit)) {
    if (reported != null && reported > offset) {
      if (reported > 20000) throw Object.assign(new Error('歌单分页超出读取上限'), {code: 'UPSTREAM_ERROR', status: 502});
      const step = Math.max(1, first.batch.length);
      const offsets = [];
      for (let o = offset; o < reported; o += step) offsets.push(o);
      const pages = new Array(offsets.length);
      const workers = Math.max(1, Math.min(concurrency, offsets.length));
      let cursor = 0;
      await Promise.all(Array.from({length: workers}, async () => {
        while (cursor < offsets.length) {
          const idx = cursor++;
          pages[idx] = await readAt(offsets[idx]);
        }
      }));
      for (const entry of pages) {
        if (entry?.batch?.length) items.push(...entry.batch);
      }
      offset = offsets[offsets.length - 1] + (pages[pages.length - 1]?.batch?.length || 0);
    }
    while (reported != null ? offset < reported : true) {
      if (offset >= 20000) throw Object.assign(new Error('歌单分页超出读取上限'), {code: 'UPSTREAM_ERROR', status: 502});
      const {page, batch} = await readAt(offset);
      if (!batch.length) break;
      items.push(...batch);
      offset += batch.length;
      const lim = page.limit > 0 ? Math.min(pageSize, page.limit) : pageSize;
      if (reported != null ? offset >= reported : batch.length < lim) break;
    }
  }
  const deduped = dedupePlaylists(items), total = reported == null ? null : deduped.length;
  return {items: deduped, totalNumberOfItems: total, total, limit: deduped.length, offset: 0};
}

function sliceSnapshot(snapshot, limit, offset) {
  const items = (snapshot?.items || []).slice(offset, offset + limit);
  const total = snapshot && snapshot.totalNumberOfItems !== undefined ? snapshot.totalNumberOfItems : items.length;
  return {...(snapshot || {}), items, limit, offset, total, totalNumberOfItems: total};
}

function dedupeTracks(rows) {
  const seen = new Set(), out = [];
  for (const row of rows || []) {
    const id = rawIdentity(unwrapRow(row));
    if (id == null || !seen.has(id)) { if (id != null) seen.add(id); out.push(row); }
  }
  return out;
}

function createCatalogCache(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const sleep = typeof options.sleep === 'function' ? options.sleep : (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(abortError()); };
    signal?.addEventListener('abort', onAbort, {once: true});
  });
  const freshMs = {library: options.libraryFreshMs ?? LIBRARY_FRESH_MS, playlist: options.playlistFreshMs ?? PLAYLIST_FRESH_MS, liked: options.likedFreshMs ?? LIKED_FRESH_MS, search: options.searchFreshMs ?? SEARCH_FRESH_MS};
  const staleMs = {library: options.libraryStaleMs ?? LIBRARY_STALE_MS};
  const maxConcurrent = options.maxConcurrent ?? 6, maxBackground = options.maxBackground ?? 2;
  const ratePerSecond = options.ratePerSecond ?? 12, burst = options.burst ?? 16;
  const retryDelays = options.retryDelays || [1000, 2000, 4000], maxEntries = options.maxEntries ?? 4096;

  const entries = new Map(), inflight = new Map(), refreshInflight = new Map();
  const epochs = new Map(), providerEpochs = new Map(), limiters = new Map(), invalidators = new Map();
  let lastPruneAt = -Infinity;

  const scopeKey = (p, a, k, r) => [p, a || '', k, r || ''].join('\0');
  const currentEpoch = (req) => {
    const whole = epochs.get(scopeKey(req.provider, req.accountRevision, req.kind, '')) || 0;
    return req.rawResourceId ? whole + (epochs.get(scopeKey(req.provider, req.accountRevision, req.kind, req.rawResourceId)) || 0) : whole;
  };
  const cacheKey = (r) => [r.provider, r.accountRevision || '', r.kind, r.rawResourceId || '', r.resourceRevision || '', r.query || '', r.offset, r.limit].join('\0');
  const providerEpoch = (p) => providerEpochs.get(p) || 0;

  function limiter(provider, accountRevision) {
    const key = provider + '\0' + (accountRevision || '');
    let e = limiters.get(key);
    if (!e) limiters.set(key, (e = {active: 0, background: 0, waiting: [], tokens: burst, refilledAt: now(), timer: null}));
    return e;
  }

  function pump(provider, accountRevision) {
    const e = limiter(provider, accountRevision);
    if (e.timer) { clearTimeout(e.timer); e.timer = null; }
    const cur = now();
    e.tokens = Math.min(burst, e.tokens + (Math.max(0, cur - e.refilledAt) / 1000) * ratePerSecond);
    e.refilledAt = cur;
    e.waiting = e.waiting.filter((i) => (!i.signal?.aborted ? true : (i.reject(abortError()), false)));
    while (e.waiting.length && e.active < maxConcurrent && e.tokens >= 1) {
      let idx = e.waiting.findIndex((i) => !i.background);
      if (idx === -1) { if (e.background >= maxBackground) break; idx = e.waiting.findIndex((i) => i.background); }
      if (idx === -1) break;
      const item = e.waiting.splice(idx, 1)[0];
      e.tokens -= 1; e.active += 1;
      if (item.background) e.background += 1;
      item.start();
    }
    if (!e.waiting.length || e.tokens >= 1 || e.active >= maxConcurrent) return;
    if (!e.waiting.some((i) => !i.background) && e.background >= maxBackground) return;
    e.timer = setTimeout(() => { e.timer = null; pump(provider, accountRevision); }, Math.max(1, Math.ceil((1 - e.tokens) / ratePerSecond * 1000)));
    e.timer.unref?.();
  }

  function schedule(request, run) {
    const e = limiter(request.provider, request.accountRevision);
    return new Promise((resolve, reject) => {
      if (request.signal?.aborted) return reject(abortError());
      const item = {
        background: request.background === true, signal: request.signal, reject,
        start() {
          let settled = false;
          const done = () => {
            if (settled) return; settled = true;
            e.active = Math.max(0, e.active - 1);
            if (item.background) e.background = Math.max(0, e.background - 1);
            pump(request.provider, request.accountRevision);
          };
          Promise.resolve().then(() => run(request.signal)).then((v) => { done(); resolve(v); }, (err) => { done(); reject(err); });
        },
      };
      e.waiting.push(item);
      pump(request.provider, request.accountRevision);
    });
  }

  async function loadWithRetry(request, signal) {
    for (let attempt = 0; ; attempt += 1) {
      try { return await request.load(signal); }
      catch (err) {
        const delay = isRateLimited(err) ? (Number.isFinite(err.retryAfterMs) ? err.retryAfterMs : retryDelays[attempt]) : null;
        if (delay == null || attempt >= 3 || signal?.aborted) throw err;
        await sleep(delay, signal);
      }
    }
  }

  function pruneEntries(force = false) {
    const cur = now();
    if (!force && entries.size <= maxEntries && cur - lastPruneAt < 5000) return;
    lastPruneAt = cur;
    for (const [k, e] of entries) if (cur - e.storedAt > (staleMs[e.kind] ?? freshMs[e.kind] ?? PLAYLIST_FRESH_MS)) entries.delete(k);
    if (entries.size <= maxEntries) return;
    for (const [k] of [...entries.entries()].sort((a, b) => a[1].storedAt - b[1].storedAt).slice(0, entries.size - maxEntries)) entries.delete(k);
  }

  function join(request, key, gen, pGen) {
    let group = inflight.get(key);
    if (!group || group.epoch !== gen || group.providerEpoch !== pGen) {
      const controller = new AbortController();
      group = {epoch: gen, controller, waiters: 0, provider: request.provider, accountRevision: request.accountRevision || '', kind: request.kind, rawResourceId: request.rawResourceId || '', providerEpoch: pGen, promise: null};
      group.promise = schedule({...request, signal: controller.signal}, (sig) => loadWithRetry(request, sig))
        .then((value) => {
          if (providerEpoch(request.provider) === pGen && currentEpoch(request) === gen) {
            entries.set(key, {value, storedAt: now(), epoch: gen, providerEpoch: pGen, provider: request.provider, accountRevision: request.accountRevision || '', kind: request.kind, rawResourceId: request.rawResourceId || ''});
            if (entries.size > maxEntries) pruneEntries(true);
          }
          return value;
        })
        .finally(() => { if (inflight.get(key) === group) inflight.delete(key); });
      group.promise.catch(() => {});
      inflight.set(key, group);
    }
    if (request.signal?.aborted) return Promise.reject(abortError());
    group.waiters += 1;
    let released = false;
    const release = (cancel) => { if (!released) { released = true; if (--group.waiters <= 0 && cancel) group.controller.abort(); } };
    return new Promise((resolve, reject) => {
      const onAbort = () => { request.signal?.removeEventListener('abort', onAbort); release(true); reject(abortError()); };
      request.signal?.addEventListener('abort', onAbort, {once: true});
      group.promise.then(
        (v) => { request.signal?.removeEventListener('abort', onAbort); release(false); resolve(v); },
        (e) => { request.signal?.removeEventListener('abort', onAbort); release(false); reject(e); },
      );
    });
  }

  function read(request) {
    pruneEntries();
    const key = cacheKey(request), gen = currentEpoch(request), pGen = providerEpoch(request.provider), cached = entries.get(key);
    if (cached && cached.epoch === gen && cached.providerEpoch === pGen) {
      const age = now() - cached.storedAt, fresh = freshMs[request.kind] ?? freshMs.playlist;
      if (age >= 0 && age <= fresh) return Promise.resolve(cached.value);
      if (staleMs[request.kind] != null && age <= staleMs[request.kind]) {
        if (!refreshInflight.has(key)) {
          // 后台刷新不绑定本次调用方 HTTP 连接的 signal，避免响应立即返回后把后台刷新中止（ABORT_ERR）。
          const job = join({...request, background: true, signal: undefined}, key, gen, pGen).finally(() => { if (refreshInflight.get(key) === job) refreshInflight.delete(key); });
          refreshInflight.set(key, job);
          job.catch(() => {});
        }
        return Promise.resolve(cached.value);
      }
      entries.delete(key);
    }
    return join(request, key, gen, pGen);
  }

  function matches(entry, d) {
    if (entry.provider !== d.provider || (d.accountRevision && entry.accountRevision !== d.accountRevision)) return false;
    if (!d.kinds || d.kinds.includes('all')) return true;
    if (!d.kinds.includes(entry.kind)) return false;
    return !(d.rawResourceId && entry.rawResourceId && entry.kind !== 'library' && entry.kind !== 'search' && entry.rawResourceId !== d.rawResourceId);
  }

  function invalidate(detail) {
    const scope = {provider: detail.provider, accountRevision: detail.accountRevision, kinds: detail.kinds || REASON_KINDS[detail.reason] || ['all'], rawResourceId: detail.rawResourceId || ''};
    const kinds = scope.kinds.includes('all') ? ['library', 'playlist', 'liked', 'search'] : scope.kinds;
    const accounts = scope.accountRevision ? [scope.accountRevision] : [''];
    if (!scope.accountRevision) {
      for (const k of epochs.keys()) if (k.startsWith(detail.provider + '\0')) { const a = k.split('\0')[1]; if (!accounts.includes(a)) accounts.push(a); }
    }
    for (const acc of accounts) for (const kind of kinds) {
      const k = scopeKey(detail.provider, acc, kind, kind === 'playlist' && scope.rawResourceId ? scope.rawResourceId : '');
      epochs.set(k, (epochs.get(k) || 0) + 1);
    }
    for (const [k, e] of [...entries.entries()]) if (matches(e, scope)) entries.delete(k);
    if (detail.abortInflight) {
      for (const [k, g] of [...inflight.entries()]) if (matches(g, scope)) { g.controller.abort(); inflight.delete(k); }
    }
    invalidators.get(detail.provider)?.(detail);
  }

  function invalidateProvider(provider, extra = {}) {
    providerEpochs.set(provider, providerEpoch(provider) + 1);
    for (const [k, g] of [...inflight.entries()]) if (g.provider === provider) { g.controller.abort(); inflight.delete(k); }
    for (const k of [...refreshInflight.keys()]) if (k.startsWith(provider + '\0')) refreshInflight.delete(k);
    invalidate({provider, reason: extra.reason || 'logout', kinds: ['all'], abortInflight: true});
  }

  return {
    read, invalidate, invalidateProvider, currentEpoch, dedupePlaylists, dedupeTracks,
    isRefreshing: (request) => {
      const key = cacheKey(request);
      return inflight.has(key) || refreshInflight.has(key);
    },
    size: () => (pruneEntries(true), entries.size),
    registerInvalidator: (provider, fn) => (invalidators.set(provider, fn), () => { if (invalidators.get(provider) === fn) invalidators.delete(provider); }),
    clear() {
      entries.clear();
      for (const g of inflight.values()) g.controller.abort();
      inflight.clear(); refreshInflight.clear(); epochs.clear(); providerEpochs.clear();
    },
  };
}

module.exports = {
  createCatalogCache, collectPlaylistSnapshot, sliceSnapshot, dedupePlaylists, dedupeTracks,
  playlistAccess, normalizeRevision, hostPlaylistRevision, advanceHostPlaylistRevision,
  LIBRARY_FRESH_MS, LIBRARY_STALE_MS, PLAYLIST_FRESH_MS, LIKED_FRESH_MS, SEARCH_FRESH_MS,
};
