'use strict';

const {createHash} = require('node:crypto');
const {normalizeTitle, extractArtists} = require('./unavailable-policy');

const FEED_ID_RE = /^[a-z0-9][a-z0-9:_-]{0,63}$/i;
const FEED_LIST_TTL_MS = 30_000;
const FEED_READ_TTL_MS = 60_000;
const FEED_STALE_TTL_MS = 15 * 60 * 1000;
const MAX_FEED_READ_CACHE = 256;
const SNAPSHOT_TTL_MS = 60_000;
const MAX_SNAPSHOTS = 64;
const MERGE_TIMEOUT_MS = 12_000;
const STRICT_READ_ERRORS = new Set([
  'LOGIN_REQUIRED', 'ACCESS_DENIED', 'UNAUTHORIZED', 'FORBIDDEN',
  'ABORT_ERR', 'PLUGIN_MISSING', 'FEED_NOT_FOUND', 'INVALID_ARGUMENT',
]);

function isTransientReadError(error) {
  const code = String(error?.code || '').toUpperCase();
  if (STRICT_READ_ERRORS.has(code)) return false;
  if (error?.status === 401 || error?.status === 403 || error?.status === 404) return false;
  return true;
}

function encodeVirtualId(provider, feed, childId = '') {
  const payload = childId ? `${provider}\0${feed}\0${childId}` : `${provider}\0${feed}`;
  return 'vf:' + Buffer.from(payload, 'utf8').toString('base64url');
}

function decodeVirtualId(value) {
  if (typeof value !== 'string' || !value.startsWith('vf:')) return null;
  try {
    const raw = Buffer.from(value.slice(3), 'base64url').toString('utf8');
    const parts = raw.split('\0');
    if (parts.length < 2 || parts.length > 3 || !parts[0] || !parts[1]) return null;
    return {provider: parts[0], feed: parts[1], childId: parts[2] || ''};
  } catch {
    return null;
  }
}

function deterministicUuid(seed) {
  const hex = createHash('sha1').update('dj-bridge-vfeed:' + String(seed)).digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

function normalizeFeedDescriptor(raw, providerName, {builtin = false} = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!FEED_ID_RE.test(id)) return null;
  const kind = raw.kind === 'collections' ? 'collections' : 'tracks';
  const auth = ['none', 'optional', 'required'].includes(raw.auth) ? raw.auth : 'optional';
  return {
    id,
    provider: providerName,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 80) : id,
    kind,
    group: typeof raw.group === 'string' && raw.group.trim() ? raw.group.trim().slice(0, 32) : (builtin ? '内置' : '扩展'),
    description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 160) : '',
    auth,
    trackCount: Number.isFinite(raw.trackCount) && raw.trackCount > 0 ? Math.round(raw.trackCount) : 0,
    metadataOnly: raw.metadataOnly === true,
    requiresSeed: raw.requiresSeed === true,
    builtin: Boolean(builtin),
  };
}

function normalizeTrackRow(row, providerName, {metadataOnly = false, labelPrefix = ''} = {}) {
  if (!row || typeof row !== 'object') return null;
  const raw = row.item && typeof row.item === 'object' && typeof row.type === 'string' ? row.item : row;
  if (raw.id == null || String(raw.id).trim() === '') return null;
  const rawArtists = Array.isArray(raw.artists)
    ? raw.artists.map((a) => (typeof a === 'string' ? {id: '0', name: a} : {id: String(a?.id ?? 0), name: String(a?.name || '')})).filter((a) => a.name)
    : (typeof raw.artist === 'string' && raw.artist.trim() ? [{id: '0', name: raw.artist.trim()}] : []);
  const rawAlbum = raw.album && typeof raw.album === 'object'
    ? {id: String(raw.album.id ?? 0), title: String(raw.album.title || ''), cover: String(raw.album.cover || raw.cover || '')}
    : {id: '0', title: typeof raw.album === 'string' ? raw.album : '', cover: String(raw.cover || '')};
  let title = String(raw.title || '').trim();
  if (labelPrefix && title && !title.startsWith(labelPrefix)) title = labelPrefix + title;
  const durationMs = Number.isFinite(raw.durationMs) && raw.durationMs >= 0
    ? Math.round(raw.durationMs)
    : (Number.isFinite(raw.duration) && raw.duration >= 0 ? Math.round(raw.duration * 1000) : 0);
  return {
    ...raw,
    id: String(raw.id),
    provider: typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : providerName,
    title,
    artists: rawArtists.length ? rawArtists : [{id: '0', name: '未知艺人'}],
    album: rawAlbum,
    durationMs,
    metadataOnly: raw.metadataOnly === true || metadataOnly === true,
  };
}

function normalizeCollectionRow(row, providerName, feedId, {labelPrefix = ''} = {}) {
  if (!row || typeof row !== 'object') return null;
  const rawId = row.id != null ? String(row.id).trim() : '';
  if (!rawId) return null;
  let title = String(row.title || row.name || rawId).trim();
  if (labelPrefix && title && !title.startsWith(labelPrefix)) title = labelPrefix + title;
  return {
    id: encodeVirtualId(providerName, feedId, rawId),
    rawId,
    provider: providerName,
    feed: feedId,
    title,
    description: typeof row.description === 'string' ? row.description : '',
    cover: typeof row.cover === 'string' ? row.cover : (typeof row.image === 'string' ? row.image : ''),
    trackCount: Number.isFinite(row.trackCount) ? row.trackCount : (Number.isFinite(row.numberOfTracks) ? row.numberOfTracks : 0),
    isAlbum: row.isAlbum === true || row.kind === 'album',
    isArtist: row.isArtist === true || row.kind === 'artist',
    readonly: true,
    owned: false,
    editable: false,
    deletable: false,
  };
}

function dedupeKeyForTrack(track) {
  const normT = normalizeTitle(track.title || '');
  const primaryArtist = (extractArtists(track)[0] || '').toLowerCase().replace(/\s+/g, '');
  if (normT && primaryArtist) return `meta:${normT}\0${primaryArtist}`;
  return `id:${track.provider}\0${track.id}`;
}

function builtinFeedsFor(providerName, provider, {chartId = null, curatedIds = []} = {}) {
  if (!provider || typeof provider !== 'object') return [];
  const out = [];
  if (typeof provider.getLikedTracks === 'function') {
    out.push(normalizeFeedDescriptor({
      id: 'builtin:liked',
      title: '我喜欢的音乐',
      kind: 'tracks',
      group: '个人曲库',
      description: '当前账号收藏的红心曲目',
      auth: 'required',
    }, providerName, {builtin: true}));
  }
  if (chartId && typeof provider.getPlaylistTracks === 'function') {
    out.push(normalizeFeedDescriptor({
      id: 'builtin:chart',
      title: '热门榜单',
      kind: 'tracks',
      group: '榜单',
      description: '插件内置的默认热门榜单',
      auth: 'optional',
    }, providerName, {builtin: true}));
  }
  if (typeof provider.getUserPlaylists === 'function') {
    out.push(normalizeFeedDescriptor({
      id: 'builtin:playlists',
      title: '全部歌单',
      kind: 'collections',
      group: '个人曲库',
      description: '当前账号下的自建与收藏歌单',
      auth: 'required',
    }, providerName, {builtin: true}));
  }
  if (Array.isArray(curatedIds) && curatedIds.length > 0 && typeof provider.getPlaylist === 'function') {
    out.push(normalizeFeedDescriptor({
      id: 'builtin:curated',
      title: '精选歌单合集',
      kind: 'collections',
      group: '发现',
      description: '插件声明的精选与榜单歌单集合',
      auth: 'optional',
    }, providerName, {builtin: true}));
  }
  return out.filter(Boolean);
}

function createFeedEngine({services, feedMatcher = null, sectionRoutes = null, feedReadTtlMs = FEED_READ_TTL_MS} = {}) {
  const feedListCache = new Map();
  const snapshotCache = new Map();
  const feedReadCache = new Map();
  const feedReadInflight = new Map();

  function putSnapshot(key, value) {
    if (snapshotCache.size >= MAX_SNAPSHOTS) snapshotCache.delete(snapshotCache.keys().next().value);
    snapshotCache.set(key, {value, expiresAt: Date.now() + SNAPSHOT_TTL_MS});
  }

  function getSnapshot(key) {
    const hit = snapshotCache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) { snapshotCache.delete(key); return null; }
    return hit.value;
  }

  function putFeedRead(key, value) {
    if (feedReadTtlMs <= 0) return value;
    if (feedReadCache.size >= MAX_FEED_READ_CACHE) feedReadCache.delete(feedReadCache.keys().next().value);
    const now = Date.now();
    feedReadCache.set(key, {value, freshUntil: now + feedReadTtlMs, staleUntil: now + Math.max(feedReadTtlMs * 5, FEED_STALE_TTL_MS)});
    return value;
  }

  function getFeedRead(key, {allowStale = false} = {}) {
    const hit = feedReadCache.get(key);
    if (!hit) return null;
    const now = Date.now();
    if (hit.freshUntil > now) return hit.value;
    if (allowStale && hit.staleUntil > now) return hit.value;
    if (hit.staleUntil <= now) feedReadCache.delete(key);
    return null;
  }

  function clearCache(providerName = null) {
    if (providerName) {
      feedListCache.delete(providerName);
      snapshotCache.clear();
      const prefix = providerName + '\0';
      for (const k of feedReadCache.keys()) if (k.startsWith(prefix)) feedReadCache.delete(k);
    } else {
      feedListCache.clear();
      snapshotCache.clear();
      feedReadCache.clear();
    }
  }

  function getProvider(providerName) {
    if (!providerName || !services || typeof services.servicesFor !== 'function') return null;
    try {
      return services.servicesFor(providerName, true)?.provider || null;
    } catch {
      return null;
    }
  }

  async function resolveProviderAccount(providerName, {client = null, slot = null} = {}) {
    const authKind = services?.authKindOf?.(providerName) || 'cookie';
    if (authKind === 'none') {
      return {authenticated: true, uid: 'local', account: {uid: 'local', cookie: '', provider: providerName}, revision: 'none'};
    }
    const slotPolicy = typeof services?.slotAccountPolicy === 'function'
      ? services.slotAccountPolicy(providerName, client && slot ? {client, slot} : undefined)
      : null;
    const lib = slotPolicy?.libraryProfiles?.[0] || null;
    if (lib && lib.cookie) {
      return {
        authenticated: true,
        uid: String(lib.uid || ''),
        account: {...lib, provider: providerName},
        revision: String(lib.accountRevision || lib.revision || lib.id || 'slot'),
      };
    }
    if (typeof services?.accountFor === 'function') {
      const ctx = await services.accountFor(providerName, {required: false});
      if (ctx?.authenticated && ctx.account) {
        return {
          authenticated: true,
          uid: String(ctx.account.uid || ''),
          account: {...ctx.account, provider: providerName},
          revision: String(ctx.accountRevision || ctx.account.accountRevision || 'acc'),
        };
      }
    }
    return {authenticated: false, uid: '', account: null, revision: 'anon'};
  }

  function runWithProviderAccount(providerName, acc, work) {
    if (typeof services?.withAccount === 'function' && acc?.account) {
      return services.withAccount({...acc.account, provider: providerName}, work);
    }
    return work();
  }

  async function listFeedsForProvider(providerName, {signal, refresh = false} = {}) {
    const provider = getProvider(providerName);
    if (!provider) return [];
    const hit = !refresh && feedListCache.get(providerName);
    if (hit && hit.expiresAt > Date.now()) return hit.feeds;

    const chartId = typeof services?.chartIdOf === 'function' ? services.chartIdOf(providerName) : (provider.chartPlaylistId || null);
    const curatedIds = typeof services?.curatedIdsOf === 'function' ? services.curatedIdsOf(providerName) : (provider.curatedPlaylistIds || []);
    const built = builtinFeedsFor(providerName, provider, {chartId, curatedIds});
    const declared = [];
    if (typeof provider.listFeeds === 'function') {
      try {
        const acc = await resolveProviderAccount(providerName);
        const rawList = await runWithProviderAccount(providerName, acc, () => provider.listFeeds({
          account: acc.authenticated ? {uid: acc.uid} : null,
          signal,
        }));
        const seen = new Set(built.map((f) => f.id));
        for (const item of Array.isArray(rawList) ? rawList : []) {
          const norm = normalizeFeedDescriptor(item, providerName, {builtin: false});
          if (norm && !seen.has(norm.id)) {
            seen.add(norm.id);
            declared.push(norm);
          }
        }
      } catch {}
    }
    const feeds = [...declared, ...built];
    feedListCache.set(providerName, {feeds, expiresAt: Date.now() + FEED_LIST_TTL_MS});
    return feeds;
  }

  async function listAllFeeds({signal, refresh = false} = {}) {
    const names = Array.isArray(services?.providerNames) ? services.providerNames : [];
    const out = {};
    await Promise.all(names.map(async (name) => {
      out[name] = await listFeedsForProvider(name, {signal, refresh});
    }));
    return out;
  }

  async function readSingleFeed(providerName, feedId, {
    client = null, slot = null, limit = 50, offset = 0, cursor = null, itemId = null, childId = null, seedTrack = null,
    matchProvider = null, labelPrefix = '', signal = null, forceRematch = false,
  } = {}) {
    const targetItemId = childId ?? itemId ?? null;
    const provider = getProvider(providerName);
    if (!provider) throw Object.assign(new Error('插件未加载：' + providerName), {status: 404, code: 'PLUGIN_MISSING'});

    const feeds = await listFeedsForProvider(providerName, {signal});
    const meta = feeds.find((f) => f.id === feedId) || null;
    const acc = await resolveProviderAccount(providerName, {client, slot});

    if (meta?.auth === 'required' && !acc.authenticated) {
      throw Object.assign(new Error('请先登录 ' + providerName), {status: 401, code: 'LOGIN_REQUIRED', platform: providerName});
    }

    const useReadCache = feedReadTtlMs > 0 && !forceRematch && !seedTrack;
    const cacheKey = useReadCache
      ? [providerName, feedId, acc.revision, targetItemId || '', limit, offset, cursor || '', matchProvider || '', labelPrefix || ''].join('\0')
      : null;

    if (cacheKey) {
      const fresh = getFeedRead(cacheKey);
      if (fresh) return fresh;
    }

    const executeFetch = async (effectiveSignal) => {
      const run = (work) => runWithProviderAccount(providerName, acc, work);
      const chartId = typeof services?.chartIdOf === 'function' ? services.chartIdOf(providerName) : (provider.chartPlaylistId || null);
      const curatedIds = typeof services?.curatedIdsOf === 'function' ? services.curatedIdsOf(providerName) : (provider.curatedPlaylistIds || []);

      let rawResult = null;
      let outputKind = targetItemId ? 'tracks' : (meta?.kind || 'tracks');

      if (feedId === 'builtin:liked') {
        if (!acc.authenticated) throw Object.assign(new Error('请先登录 ' + providerName), {status: 401, code: 'LOGIN_REQUIRED', platform: providerName});
        rawResult = await run(() => provider.getLikedTracks(acc.uid, {limit, offset, signal: effectiveSignal}));
        outputKind = 'tracks';
      } else if (feedId === 'builtin:chart') {
        if (!chartId) rawResult = {items: [], total: 0, limit, offset};
        else rawResult = await run(() => provider.getPlaylistTracks(chartId, {limit, offset, signal: effectiveSignal}));
        outputKind = 'tracks';
      } else if (feedId === 'builtin:playlists') {
        if (!acc.authenticated) throw Object.assign(new Error('请先登录 ' + providerName), {status: 401, code: 'LOGIN_REQUIRED', platform: providerName});
        if (targetItemId) {
          rawResult = await run(() => provider.getPlaylistTracks(targetItemId, {limit, offset, signal: effectiveSignal}));
          outputKind = 'tracks';
        } else {
          rawResult = await run(() => provider.getUserPlaylists(acc.uid, {limit, offset, signal: effectiveSignal}));
          outputKind = 'collections';
        }
      } else if (feedId === 'builtin:curated') {
        if (targetItemId) {
          rawResult = await run(() => provider.getPlaylistTracks(targetItemId, {limit, offset, signal: effectiveSignal}));
          outputKind = 'tracks';
        } else {
          const slice = curatedIds.slice(offset, offset + limit);
          const rows = [];
          for (const pid of slice) {
            try {
              const pl = await run(() => provider.getPlaylist(pid));
              if (pl) rows.push(pl);
            } catch {}
          }
          rawResult = {items: rows, total: curatedIds.length, limit, offset};
          outputKind = 'collections';
        }
      } else if (typeof provider.readFeed === 'function') {
        rawResult = await run(() => provider.readFeed(feedId, {
          uid: acc.uid || '',
          limit,
          offset,
          cursor: cursor || null,
          childId: targetItemId,
          itemId: targetItemId,
          seedTrack: seedTrack || null,
          signal: effectiveSignal,
        }));
      } else {
        throw Object.assign(new Error('插件不支持内容源：' + feedId), {status: 404, code: 'FEED_NOT_FOUND'});
      }

      const rawItems = Array.isArray(rawResult?.items) ? rawResult.items : [];
      const total = Number.isSafeInteger(rawResult?.total) && rawResult.total >= 0
        ? rawResult.total
        : (Number.isSafeInteger(rawResult?.totalNumberOfItems) && rawResult.totalNumberOfItems >= 0
          ? rawResult.totalNumberOfItems
          : offset + rawItems.length);

      if (outputKind === 'collections') {
        const collections = rawItems
          .map((row) => normalizeCollectionRow(row, providerName, feedId, {labelPrefix}))
          .filter(Boolean);
        return {kind: 'collections', items: collections, total, limit, offset, provider: providerName, feed: feedId, accountRevision: acc.revision};
      }

      const needsMatch = Boolean(meta?.metadataOnly || typeof provider.resolvePlayback !== 'function');
      let tracks = rawItems
        .map((row) => normalizeTrackRow(row, providerName, {metadataOnly: needsMatch, labelPrefix}))
        .filter(Boolean);

      const effectiveMatchTarget = matchProvider && matchProvider !== providerName ? matchProvider : null;
      if (effectiveMatchTarget && feedMatcher && tracks.some((t) => t.metadataOnly)) {
        const targetProv = getProvider(effectiveMatchTarget);
        if (targetProv && typeof targetProv.searchTracks === 'function') {
          const targetAcc = await resolveProviderAccount(effectiveMatchTarget, {client, slot});
          tracks = await feedMatcher.resolveTrackBatch(providerName, tracks, effectiveMatchTarget, {
            provider: targetProv,
            run: (fn) => runWithProviderAccount(effectiveMatchTarget, targetAcc, fn),
            signal: effectiveSignal,
            forceRematch,
          });
        }
      }

      return {kind: 'tracks', items: tracks, total, limit, offset, provider: providerName, feed: feedId, accountRevision: acc.revision};
    };

    if (!cacheKey) return executeFetch(signal);

    let entry = feedReadInflight.get(cacheKey);
    if (!entry) {
      const ac = new AbortController();
      entry = {waiters: 0, ac, promise: null};
      entry.promise = (async () => {
        try {
          return putFeedRead(cacheKey, await executeFetch(ac.signal));
        } catch (err) {
          if (isTransientReadError(err)) {
            const stale = getFeedRead(cacheKey, {allowStale: true});
            if (stale) return stale;
          }
          throw err;
        } finally {
          feedReadInflight.delete(cacheKey);
        }
      })();
      feedReadInflight.set(cacheKey, entry);
    }

    entry.waiters += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.waiters -= 1;
      if (entry.waiters <= 0) entry.ac.abort();
    };
    if (signal?.aborted) {
      release();
      throw Object.assign(new Error('请求已取消'), {name: 'AbortError', code: 'ABORT_ERR'});
    }
    const onAbort = () => release();
    signal?.addEventListener?.('abort', onAbort, {once: true});
    try {
      return await entry.promise;
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      if (!released) {
        released = true;
        entry.waiters -= 1;
      }
    }
  }

  async function readVirtualCollectionTracks(virtualId, {
    client = null, slot = null, primaryProvider = null, matchProvider = null,
    limit = 50, offset = 0, signal = null, forceRematch = false,
  } = {}) {
    const decoded = decodeVirtualId(virtualId);
    if (!decoded) return null;
    return readSingleFeed(decoded.provider, decoded.feed, {
      client, slot, limit, offset,
      itemId: decoded.childId || null,
      matchProvider: matchProvider || primaryProvider,
      signal, forceRematch,
    });
  }

  async function executeSectionRoute({
    client = null, slot = null, section = '', route = null, routeRevision = 0,
    primaryProvider = null, limit = 50, offset = 0, seedTrack = null, signal = null, forceRematch = false,
  } = {}) {
    if (!route && section) {
      const resolved = resolveRoute(client, slot, section, {primaryProvider});
      if (resolved) {
        route = resolved.route;
        routeRevision = resolved.revision;
      }
    }
    if (!route || !Array.isArray(route.sources) || !route.sources.length) return null;
    const matchTarget = route.matchProvider || primaryProvider || null;

    if (route.mode === 'single' || (route.sources.length === 1 && route.mode !== 'subfolders')) {
      const src = route.sources[0];
      const prefix = route.labelPrefix && src.label ? `[${src.label}] ` : '';
      const res = await readSingleFeed(src.provider, src.feed, {
        client, slot, limit, offset, seedTrack, matchProvider: matchTarget, labelPrefix: prefix, signal, forceRematch,
      });
      return {...res, mode: route.mode, activeSource: src};
    }

    if (route.mode === 'fallback') {
      const pinKey = `fb:${routeRevision}:${client || '*'}:${slot || '*'}:${section}`;
      let pinned = offset > 0 ? getSnapshot(pinKey) : null;
      if (pinned) {
        const prefix = route.labelPrefix && pinned.label ? `[${pinned.label}] ` : '';
        const res = await readSingleFeed(pinned.provider, pinned.feed, {
          client, slot, limit, offset, seedTrack, matchProvider: matchTarget, labelPrefix: prefix, signal, forceRematch,
        });
        return {...res, mode: 'fallback', activeSource: pinned};
      }
      let lastError = null;
      for (const src of route.sources) {
        try {
          const prefix = route.labelPrefix && src.label ? `[${src.label}] ` : '';
          const res = await readSingleFeed(src.provider, src.feed, {
            client, slot, limit, offset, seedTrack, matchProvider: matchTarget, labelPrefix: prefix, signal, forceRematch,
          });
          if (res.items.length > 0) {
            putSnapshot(pinKey, src);
            return {...res, mode: 'fallback', activeSource: src};
          }
        } catch (err) {
          lastError = err;
        }
      }
      if (lastError && route.sources.length === 1) throw lastError;
      return {kind: 'tracks', items: [], total: 0, limit, offset, mode: 'fallback', activeSource: null};
    }

    if (route.mode === 'subfolders') {
      const snapKey = `sub:${routeRevision}:${client || '*'}:${slot || '*'}:${section}`;
      let allCollections = offset > 0 ? getSnapshot(snapKey) : null;
      if (!allCollections) {
        const built = [];
        for (const src of route.sources) {
          const feeds = await listFeedsForProvider(src.provider, {signal});
          const meta = feeds.find((f) => f.id === src.feed) || null;
          if (!meta || meta.kind === 'tracks') {
            built.push({
              id: encodeVirtualId(src.provider, src.feed),
              rawId: src.feed,
              provider: src.provider,
              feed: src.feed,
              title: src.label || meta?.title || src.feed,
              description: meta?.description || '',
              cover: '',
              trackCount: meta?.trackCount || 0,
              readonly: true,
              owned: false,
              editable: false,
              deletable: false,
              virtualUuid: deterministicUuid(`${client || '*'}:${slot || '*'}:${section}:${src.provider}:${src.feed}`),
            });
          } else {
            try {
              const prefix = route.labelPrefix && src.label ? `[${src.label}] ` : '';
              const res = await readSingleFeed(src.provider, src.feed, {
                client, slot, limit: Math.min(route.limitPerSource || 100, 100), offset: 0,
                matchProvider: matchTarget, labelPrefix: prefix, signal,
              });
              for (const col of res.items) {
                built.push({
                  ...col,
                  virtualUuid: deterministicUuid(`${client || '*'}:${slot || '*'}:${section}:${col.id}`),
                });
              }
            } catch {}
          }
        }
        allCollections = built;
        putSnapshot(snapKey, allCollections);
      }
      return {
        kind: 'collections',
        items: allCollections.slice(offset, offset + limit),
        total: allCollections.length,
        limit,
        offset,
        mode: 'subfolders',
        activeSources: route.sources,
      };
    }

    // mode === 'merge': bounded immutable snapshot across sources with deterministic order & dedupe
    const snapKey = `merge:${routeRevision}:${client || '*'}:${slot || '*'}:${section}:${seedTrack?.id || ''}`;
    let merged = offset > 0 ? getSnapshot(snapKey) : null;
    if (!merged) {
      const cap = Math.min(Math.max(route.limitPerSource || 150, 10), 300);
      const deadline = AbortSignal.timeout(MERGE_TIMEOUT_MS);
      const mergedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const settled = await Promise.allSettled(route.sources.map(async (src) => {
        const prefix = route.labelPrefix && src.label ? `[${src.label}] ` : '';
        const res = await readSingleFeed(src.provider, src.feed, {
          client, slot, limit: cap, offset: 0, seedTrack, matchProvider: matchTarget,
          labelPrefix: prefix, signal: mergedSignal, forceRematch,
        });
        return {src, res};
      }));
      const combined = [];
      const seen = new Set();
      let kind = 'tracks';
      const activeSources = [];
      for (const entry of settled) {
        if (entry.status !== 'fulfilled') continue;
        const {src, res} = entry.value;
        if (res.items.length) activeSources.push(src);
        if (res.kind === 'collections') kind = 'collections';
        for (const item of res.items) {
          if (route.dedupe !== false) {
            const key = res.kind === 'collections' ? `col:${item.id}` : dedupeKeyForTrack(item);
            if (seen.has(key)) continue;
            seen.add(key);
          }
          combined.push(item);
        }
      }
      merged = {kind, items: combined, activeSources};
      putSnapshot(snapKey, merged);
    }
    return {
      kind: merged.kind,
      items: merged.items.slice(offset, offset + limit),
      total: merged.items.length,
      limit,
      offset,
      mode: 'merge',
      activeSources: merged.activeSources,
    };
  }

  function defaultSectionMapFor(providerName) {
    const provider = getProvider(providerName);
    const raw = provider?.defaultSections;
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  }

  function isDefaultOptOut(value) {
    return value === null || value === false || value === '';
  }

  function normalizeDefaultSources(rawSources, providerName) {
    const sources = [];
    for (const item of Array.isArray(rawSources) ? rawSources : []) {
      if (typeof item === 'string') {
        if (FEED_ID_RE.test(item)) sources.push({provider: providerName, feed: item});
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const feed = item.feed;
      if (typeof feed !== 'string' || !FEED_ID_RE.test(feed)) continue;
      sources.push({
        provider: item.provider || providerName,
        feed,
        ...(item.label ? {label: String(item.label)} : {}),
      });
    }
    return sources;
  }

  function defaultRouteForSection(providerName, slot, section, {client = null} = {}) {
    const map = defaultSectionMapFor(providerName);
    if (!map || !section) return null;
    let rawSpec;
    if (client && map.clients && typeof map.clients === 'object' && map.clients[client] && typeof map.clients[client] === 'object') {
      const clientMap = map.clients[client];
      const byClientSlot = slot && clientMap[slot] && typeof clientMap[slot] === 'object' ? clientMap[slot][section] : undefined;
      const picked = byClientSlot !== undefined ? byClientSlot : clientMap[section];
      if (isDefaultOptOut(picked)) return null;
      if (picked !== undefined) rawSpec = picked;
    }
    if (rawSpec === undefined) {
      const bySlot = slot && map[slot] && typeof map[slot] === 'object' ? map[slot][section] : undefined;
      const picked = bySlot !== undefined ? bySlot : map[section];
      if (isDefaultOptOut(picked)) return null;
      rawSpec = picked;
    }
    if (typeof rawSpec === 'string') {
      if (!FEED_ID_RE.test(rawSpec)) return null;
      return {
        mode: 'single',
        dedupe: true,
        labelPrefix: false,
        limitPerSource: 150,
        matchProvider: null,
        sources: [{provider: providerName, feed: rawSpec}],
      };
    }
    if (Array.isArray(rawSpec)) {
      const sources = normalizeDefaultSources(rawSpec, providerName);
      if (!sources.length) return null;
      return {
        mode: 'subfolders',
        dedupe: true,
        labelPrefix: false,
        limitPerSource: 100,
        matchProvider: null,
        sources,
      };
    }
    if (rawSpec && typeof rawSpec === 'object' && Array.isArray(rawSpec.sources)) {
      const sources = normalizeDefaultSources(rawSpec.sources, providerName);
      if (!sources.length) return null;
      const mode = ['single', 'fallback', 'subfolders', 'merge'].includes(rawSpec.mode)
        ? rawSpec.mode
        : (sources.length > 1 ? 'subfolders' : 'single');
      return {
        mode,
        dedupe: rawSpec.dedupe !== false,
        labelPrefix: Boolean(rawSpec.labelPrefix),
        limitPerSource: Number.isFinite(rawSpec.limitPerSource) ? rawSpec.limitPerSource : 150,
        matchProvider: rawSpec.matchProvider || null,
        sources,
      };
    }
    return null;
  }

  function defaultFeedForSection(providerName, slot, section, client = null) {
    const route = defaultRouteForSection(providerName, slot, section, {client});
    return route?.sources?.[0]?.feed || null;
  }

  function resolveRoute(client, slot, section, {primaryProvider = null} = {}) {
    const explicit = sectionRoutes ? sectionRoutes.resolve(client, slot, section) : null;
    if (explicit) return explicit;
    if (primaryProvider) {
      const defRoute = defaultRouteForSection(primaryProvider, slot, section, {client});
      if (defRoute) {
        return {
          key: 'default:' + (client || '*') + ':' + (slot || '*') + ':' + section,
          revision: 0,
          wildcard: true,
          isDefault: true,
          route: defRoute,
        };
      }
    }
    return null;
  }

  async function coerceToCollections(secResult, {client = null, slot = null, section = 'featured', signal = null} = {}) {
    if (!secResult) return null;
    if (secResult.kind === 'collections') return secResult;
    const src = secResult.activeSource || secResult.activeSources?.[0] || null;
    const prov = src?.provider || secResult.provider || '';
    const feed = src?.feed || secResult.feed || '';
    if (!prov || !feed) return {...secResult, kind: 'collections', items: [], total: 0};
    let meta = null;
    try {
      const list = await listFeedsForProvider(prov, {signal});
      meta = list.find((f) => f.id === feed) || null;
    } catch {}
    const firstCover = secResult.items?.[0]?.album?.cover || secResult.items?.[0]?.cover || '';
    const col = {
      id: encodeVirtualId(prov, feed),
      rawId: feed,
      provider: prov,
      feed,
      title: src?.label || meta?.title || feed,
      description: meta?.description || '',
      cover: firstCover,
      trackCount: Number.isFinite(secResult.total) ? secResult.total : (secResult.items?.length || 0),
      readonly: true,
      owned: false,
      editable: false,
      deletable: false,
      virtualUuid: deterministicUuid(`${client || '*'}:${slot || '*'}:${section}:${prov}:${feed}`),
    };
    return {
      ...secResult,
      kind: 'collections',
      items: [col],
      total: 1,
    };
  }

  async function coerceToTracks(secResult, {
    client = null, slot = null, primaryProvider = null, matchProvider = null,
    limit = 50, offset = 0, signal = null,
  } = {}) {
    if (!secResult) return null;
    if (secResult.kind === 'tracks') return secResult;
    const firstCol = secResult.items?.[0];
    if (!firstCol?.id) return {...secResult, kind: 'tracks', items: [], total: 0};
    const drilled = await readVirtualCollectionTracks(firstCol.id, {
      client, slot, primaryProvider, matchProvider: matchProvider || primaryProvider, limit, offset, signal,
    });
    return drilled || {...secResult, kind: 'tracks', items: [], total: 0};
  }

  function listAllDefaults() {
    const names = Array.isArray(services?.providerNames) ? services.providerNames : [];
    const out = {};
    for (const name of names) {
      const map = defaultSectionMapFor(name);
      if (map) out[name] = map;
    }
    return out;
  }

  return {
    listFeedsForProvider,
    listAllFeeds,
    listAllDefaults,
    defaultRouteForSection,
    defaultFeedForSection,
    readSingleFeed,
    readVirtualCollectionTracks,
    executeSectionRoute,
    coerceToCollections,
    coerceToTracks,
    resolveRoute,
    clearCache,
    encodeVirtualId,
    decodeVirtualId,
    deterministicUuid,
  };
}

module.exports = {
  createFeedEngine,
  builtinFeedsFor,
  encodeVirtualId,
  decodeVirtualId,
  deterministicUuid,
  normalizeFeedDescriptor,
};
