'use strict';

// TIDAL v1 façade for legacy DJ clients' built-in streaming entry (Serato / djay / rekordbox / VirtualDJ).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const {inspectAudio, parseFlacHeader, parseMp3Header, isLc, resolveLocalAudioPath, hashFileSha256} = require('../../host/catalog/audio-file');
const {serveLiveStream} = require('../../host/catalog/media');
const {createEncoder} = require('./audio-source');
const {inspectAac} = require('./aac-fmp4');
const {createCatalogCache} = require('../../host/catalog/cache');
const {commitCatalogWrite, providerStatus} = require('../../host/catalog/write');
const {DEFAULT_CUK, issueTidalJwt} = require('./kuvo');
const {createAudioSettingsStore, assertBitrate} = require('../../host/catalog/audio-settings');
const {createUnavailablePolicyStore, createUnavailableMatcher, applyUnavailablePolicy} = require('../../host/catalog/unavailable-policy');
const {createPlaybackDiagnostics} = require('./playback-diagnostics');
const shared = require('./shared');

const {pageOf: page, emptyPage, resolveFfmpeg, pruneAudioCache,
  defaultUserCacheDir, ensureWritableCacheDir, isPermissionError,
  readAudioCache, markAudioCache, serveLocalFile, requestSignal, readJsonBody, normalizeBridgeClient,
  clientFromOAuth, proxyCover, trackMeta, copyPlaylistMeta, resolvePrimaryProvider,
  createFileLogger, createLoginGate, maybeServeLoginGatePage, appLabelForRedirect, handoffPage, inspectTrackAvailability, createGatewayHelpers} = shared;

const DEFAULT_AUDIO_DIR = () => defaultUserCacheDir('dj-bridge-gateway');
const LOCAL_TOKEN = 'dj-music-bridge-local';
const AUTH_CODE = 'local-auth-code';
const MIME = {flac: 'audio/flac', m4a: 'audio/mp4', mp3: 'audio/mpeg'};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 固定顺序的官方精选 UUID 槽位：按插件声明的 curatedPlaylistIds 一一映射，超出部分返回 404，避免 DJ 软件显示多个重复榜单。
const EDITORIAL_UUIDS = [
  '2a943025-3673-4599-b62b-12c9614c0c05',
  '8c20978f-74eb-4a27-b28c-3dcda62ef51a',
  '406948b1-a8d4-493d-9672-90df47580540',
  '3dd419f2-ab69-4c94-b418-9e8f7595c684',
  'edf3b7d2-cb42-41d7-93c0-afa2a395521b',
  'b425db02-07e5-4628-bbb8-b4b1cfeef57f',
  '9412ba5b-4db0-4824-9f35-4f5f930f2738',
  'f618a107-87e1-4af6-b66c-7fb8908508bb',
  'e4d5a592-5957-421c-8106-a28616a5feff',
  '4261748a-4287-4758-aaab-6d5be3e99e52',
];
const TRACK_EXTRA = {
  audioQuality: 'LOSSLESS', audioModes: ['STEREO'], mediaMetadata: {tags: ['LOSSLESS']},
  streamStartDate: '2020-01-01T00:00:00.000+0000', premiumStreamingOnly: false,
  copyright: '', popularity: 50, replayGain: 0, peak: 1.0,
};

const definedTotal = (a, b, fb) => (a !== undefined ? a : (b !== undefined ? b : fb));
const pagePreservingNull = (items, total, limit, offset) => (total !== null ? page(items, total, limit, offset)
  : {limit: Number.isFinite(limit) ? limit : items.length, offset: Number.isFinite(offset) ? offset : 0, totalNumberOfItems: null, items});
const streamingFlags = (track, av) => (av === 'unavailable' ? {allowStreaming: false, streamReady: false}
  : av === 'preview' ? {allowStreaming: track.allowStreaming !== false, streamReady: false}
    : {allowStreaming: true, streamReady: true});

function safeInt31(value, fallback = 0) {
  if (value == null || value === '' || value === 0 || value === '0') return fallback;
  const text = String(value);
  if (/^[1-9]\d{0,9}$/.test(text)) {
    const n = Number(text);
    if (n > 0 && n <= 2147483647) return n;
  }
  let h = 2166136261;
  for (const ch of text) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return (h & 0x7fffffff) || 1;
}

function hasRealArtistId(value) {
  if (value == null) return false;
  const s = String(value).trim();
  return s !== '' && s !== '0';
}

function normalizeTidalArtist(artist) {
  if (!artist || typeof artist !== 'object') return artist;
  const seed = hasRealArtistId(artist.id) ? artist.id : ('art:' + (artist.name || 'unknown'));
  return {...artist, id: safeInt31(seed, 1)};
}

function trackBody(track) {
  const album = track.album || {};
  const rawId = String(track.id);
  const meta = trackMeta(track);
  const artist = normalizeTidalArtist(track.artist);
  const artists = Array.isArray(track.artists) ? track.artists.map(normalizeTidalArtist) : track.artists;
  return {
    id: /^-?\d+$/.test(rawId) ? Number(rawId) : rawId,
    title: track.title, duration: track.duration,
    trackNumber: track.trackNumber || 1, volumeNumber: track.volumeNumber || 1,
    version: null, explicit: false, artist, artists,
    album: {
      id: safeInt31(album.id, 0), title: album.title || '未知专辑', cover: album.cover || 'none',
      videoCover: null, numberOfTracks: 1, releaseDate: '2020-01-01',
    },
    url: 'https://listen.tidal.com/track/' + track.id,
    ...meta, ...TRACK_EXTRA, ...streamingFlags(track, meta.availability),
  };
}

function tidalTimestamp(value, fallback = '2024-01-01T00:00:00.000+0000') {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const s = value.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?[+-]\d{4}$/.test(s)) return s;
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) return fallback;
  return d.toISOString().replace(/Z$/, '+0000');
}

function latestIso(...vals) {
  let best = '', bestMs = -Infinity;
  for (const v of vals) {
    if (typeof v !== 'string' || !v.trim()) continue;
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > bestMs) { bestMs = ms; best = v.trim(); }
  }
  return best;
}

function playlistBody(row, {ownedUserId} = {}) {
  const uuid = row.uuid || (row.id != null ? 'pl_' + row.id : '');
  const img = row.image || null;
  const creator = row.creator || {id: 1, name: 'bridge'};
  const ts = '2024-01-01T00:00:00.000+0000';
  const orderedTs = row._orderedAt ? tidalTimestamp(row._orderedAt, '') : '';
  const created = orderedTs || tidalTimestamp(row.created || row.createdAt, ts);
  const lastUpdated = orderedTs || tidalTimestamp(row.lastUpdated || latestIso(row.updatedAt, row.trackUpdatedAt), created);
  const lastItemAddedAt = orderedTs || tidalTimestamp(row.lastItemAddedAt || row.trackUpdatedAt || row.updatedAt, lastUpdated);
  let creatorId = safeInt31(creator.id, 1);
  if (ownedUserId != null) {
    const isOwned = row.owned === true || (row.owned !== false && !row.favorited);
    if (isOwned) creatorId = ownedUserId;
    else if (creatorId === ownedUserId) creatorId = ownedUserId + 1;
  }
  return copyPlaylistMeta({
    uuid, title: row.title, numberOfTracks: row.numberOfTracks ?? row.trackCount ?? 0,
    numberOfVideos: 0, description: row.description || '', duration: 0,
    lastUpdated, created, lastItemAddedAt,
    image: img, squareImage: row.squareImage ?? img,
    type: row.type === 'EDITORIAL' ? 'EDITORIAL' : 'USER', publicPlaylist: true, sharingLevel: 'PUBLIC',
    url: 'https://listen.tidal.com/playlist/' + uuid,
    creator: {id: creatorId, name: creator.name || 'bridge', type: 'USER'},
  }, row);
}

const unwrapTrack = (e) => trackBody(e && e.item ? e.item : e);
const wrapTrack = (e) => ({...(e && e.item ? e : {type: 'track', cut: null}), item: unwrapTrack(e)});
const debugFlags = () => {
  try { return JSON.parse(fs.readFileSync(process.env.BRIDGE_FLAGS_FILE || '/tmp/dj-bridge-flags', 'utf8')); }
  catch { return {}; }
};

function createTidalGateway({services, providerName, audioDir, ffmpeg, log: logPath, cukStore, strictCatalog: strictCatalogOption} = {}) {
  const fallbackAudioDir = DEFAULT_AUDIO_DIR();
  let resolvedAudioDir = ensureWritableCacheDir(audioDir || fallbackAudioDir, fallbackAudioDir);
  const strictCatalog = strictCatalogOption === true || (strictCatalogOption == null && process.env.BRIDGE_STRICT_CATALOG === '1');
  const ffmpegBin = resolveFfmpeg(ffmpeg);
  const primary = resolvePrimaryProvider(services, providerName);
  const {catalog, provider} = services.servicesFor(primary);
  const libraryCache = services.catalogCache || createCatalogCache();
  const gw = createGatewayHelpers({services, primary, catalog, libraryCache, logPath, cacheScope: 'tidal'});
  const audioSettings = services.audioSettings || createAudioSettingsStore();
  const unavailablePolicy = services.unavailablePolicy || createUnavailablePolicyStore();
  const unavailableMatcher = services.unavailableMatcher || createUnavailableMatcher(unavailablePolicy);
  const loginGate = createLoginGate({services, provider: primary});

  function rawTrackIdOf(track) {
    if (!track || track.id == null) return '';
    try { return String(catalog.resolveTrackId(track.id)); } catch { return String(track.id); }
  }

  function applyEntryPolicy(entry, {allowHide = true} = {}) {
    const inner = entry && entry.item ? entry.item : entry;
    if (!inner || typeof inner !== 'object') return entry;
    const rawId = rawTrackIdOf(inner);
    const matchState = unavailableMatcher.getCachedMatch(primary, rawId);
    const next = applyUnavailablePolicy(inner, unavailablePolicy.get(), matchState, {allowHide});
    if (!next) return null;
    return entry && entry.item ? {...entry, item: next} : next;
  }

  const knownTidalArtists = new Map();
  function rememberTrackArtists(rawTrack, formattedTrack, owner = primary) {
    const raw = rawTrack && rawTrack.item ? rawTrack.item : rawTrack;
    const formatted = formattedTrack && formattedTrack.item ? formattedTrack.item
      : (formattedTrack && formattedTrack.track ? formattedTrack.track : formattedTrack);
    if (!formatted || typeof formatted !== 'object') return;
    const rawArtists = Array.isArray(raw?.artists) ? raw.artists : (raw?.artist ? [raw.artist] : []);
    const fmtArtists = Array.isArray(formatted.artists) ? formatted.artists : (formatted.artist ? [formatted.artist] : []);
    const count = Math.max(rawArtists.length, fmtArtists.length);
    for (let i = 0; i < count; i += 1) {
      const rawArt = rawArtists[i] && typeof rawArtists[i] === 'object' ? rawArtists[i] : {};
      const fmtArt = fmtArtists[i] && typeof fmtArtists[i] === 'object' ? fmtArtists[i] : {};
      const realRawId = hasRealArtistId(rawArt.id) ? String(rawArt.id).trim() : '';
      const rec = {
        rawArtistId: realRawId,
        name: fmtArt.name || rawArt.name || '',
        provider: owner,
      };
      for (const key of [fmtArt.id, realRawId]) {
        if (key == null || key === '') continue;
        const mapKey = String(key);
        if (knownTidalArtists.size >= 2048 && !knownTidalArtists.has(mapKey)) {
          knownTidalArtists.delete(knownTidalArtists.keys().next().value);
        }
        knownTidalArtists.set(mapKey, rec);
      }
    }
  }

  function mapTrackList(items, mapFn) {
    const out = [];
    for (const entry of Array.isArray(items) ? items : []) {
      const next = applyEntryPolicy(entry, {allowHide: true});
      if (next) {
        const mapped = mapFn(next);
        out.push(mapped);
        rememberTrackArtists(next, mapped, (next && next.item ? next.item.provider : next?.provider) || primary);
      }
    }
    return out;
  }

  function adjustedTotal(rawItems, mappedItems, rawTotal, offset) {
    if (rawTotal == null) return null;
    if (mappedItems.length === rawItems.length) return rawTotal;
    if (offset === 0 && rawItems.length >= rawTotal) return mappedItems.length;
    return rawTotal;
  }
  const chartIdOf = (name) => (typeof services.chartIdOf === 'function' ? services.chartIdOf(name) : (provider.chartPlaylistId || null));
  const curatedIdsOf = (name) => {
    if (typeof services.curatedIdsOf === 'function') return services.curatedIdsOf(name);
    if (Array.isArray(provider.curatedPlaylistIds) && provider.curatedPlaylistIds.length) return provider.curatedPlaylistIds;
    const single = chartIdOf(name);
    return single ? [single] : [];
  };
  const editorialSlots = new Map();
  function resolveEditorialId(uuid, curatedIds) {
    if (!curatedIds.length) return null;
    const lower = String(uuid).toLowerCase();
    const fixedIdx = EDITORIAL_UUIDS.indexOf(lower);
    if (fixedIdx >= 0) return curatedIds[fixedIdx] || null;
    if (editorialSlots.has(lower)) return editorialSlots.get(lower);
    const used = new Set(editorialSlots.values());
    const next = curatedIds.find((item) => !used.has(item)) || null;
    editorialSlots.set(lower, next);
    return next;
  }
  const cukState = cukStore || {cuk: DEFAULT_CUK, get() { return this.cuk; }, set(v) { if (v && String(v).trim()) this.cuk = String(v).trim(); }};
  const recentPlans = new Map(), jobs = new Map(), streamSources = new Map();

  const json = (res, status, body) => (res.setHeader('X-DJ-Music-Bridge', primary), shared.sendJson(res, status, body));
  const log = createFileLogger(logPath, 'TIDAL_GATEWAY_LOG');
  const {record, observeFfmpeg} = createPlaybackDiagnostics(logPath, 'tidal');
  const requestClient = (req) => {
    if (req._bridgeClient) return req._bridgeClient;
    const ua = String(req.headers?.['user-agent'] || '');
    if (/rekordbox/i.test(ua)) return 'rekordbox';
    if (/serato/i.test(ua)) return 'serato';
    if (/djay/i.test(ua)) return 'djay';
    if (/virtualdj/i.test(ua)) return 'virtualdj';
    return null;
  };
  const wantsFlac = (req) => (requestClient(req) ? requestClient(req) !== 'djay' : !/djay/i.test(String(req.headers['user-agent'] || '')));
  const requestedQuality = (req) => {
    const raw = String(new URL(req.url, 'https://api.tidal.com').searchParams.get('audioquality') || '').toUpperCase();
    return ['LOW', 'HIGH', 'LOSSLESS', 'HI_RES'].includes(raw) ? raw : '';
  };
  // 默认以 DJ 桥全局音质设置为准（无视 DJ 软件自身的音质下拉）；若关闭忽略开关，则按客户端请求档位解析。
  const sourceLevel = (quality, req) => {
    const cfg = audioSettings.get();
    if (cfg.ignoreClientQuality !== false) return cfg.quality;
    if (req && wantsFlac(req) && quality !== 'LOW') return 'lossless';
    return audioSettings.levelFor(quality);
  };
  const stripPlaylistPrefix = (v) => String(v == null ? '' : v).replace(/^pl_/, '');

  function rememberPlan(req, id, quality) {
    if (!quality) return;
    recentPlans.set((wantsFlac(req) ? 'strict' : 'djay') + ':' + id, {quality, at: Date.now()});
    if (recentPlans.size > 512) recentPlans.delete(recentPlans.keys().next().value);
  }
  function recallQuality(req, id) {
    const key = (wantsFlac(req) ? 'strict' : 'djay') + ':' + id;
    const hit = recentPlans.get(key);
    if (!hit) return '';
    if (Date.now() - hit.at > 300000) { recentPlans.delete(key); return ''; }
    return hit.quality;
  }

  function markAccountInvalid() {
    try {
      const snap = services.accounts?.snapshot?.();
      if (snap && snap !== 'expired') services.accounts.expireIfCurrent(snap);
    } catch {}
  }

  function isTransientSectionError(error) {
    const code = String(error?.code || '').toUpperCase();
    if (['LOGIN_REQUIRED', 'ACCESS_DENIED', 'UNAUTHORIZED', 'FORBIDDEN', 'ABORT_ERR'].includes(code)) return false;
    if (error?.status === 401 || error?.status === 403) return false;
    return true;
  }

  function sendSecondarySectionError(res, safePath, error, fallbackBody) {
    if (!isTransientSectionError(error)) return sendStrict(res, error);
    log('[tidal-degrade] ' + safePath + ' code=' + (error?.code || 'ERR') + ' -> fallback empty');
    return json(res, 200, fallbackBody);
  }

  function sendStrict(res, error) {
    const code = error?.code;
    if (code === 'ABORT_ERR' && (res.destroyed || res.writableEnded)) return;
    if (code === 'ACCESS_DENIED') markAccountInvalid();
    const map = {
      LOGIN_REQUIRED: [401, 'login_required', error?.message || '未登录'],
      ACCESS_DENIED: [403, 'access_denied', error?.message || '拒绝访问'],
      UPSTREAM_RISK_CONTROL: [429, 'upstream_risk_control', error?.message || '上游限流'],
      UNSUPPORTED: [501, 'unsupported', '当前曲库不支持该功能'],
      UNSUPPORTED_CAPABILITY: [501, 'unsupported', '当前曲库不支持该功能'],
      unsupported: [501, 'unsupported', '当前曲库不支持该功能'],
      NOT_FOUND: [404, 'not_found', error?.message || '请求的资源不存在'],
      not_found: [404, 'not_found', error?.message || '请求的资源不存在'],
      PLAYBACK_LOW_BITRATE: [error?.status || 403, 'playback_low_bitrate', error?.message],
      PLAYBACK_UNAVAILABLE: [error?.status || 403, 'playback_unavailable', error?.message],
      playback_unavailable: [error?.status || 403, 'playback_unavailable', error?.message],
    };
    const hit = map[code];
    if (hit) return json(res, hit[0], {error: hit[2], code: hit[1]});
    log('[tidal-err] 502 ' + (code || error?.message || 'upstream_error'));
    return json(res, 502, {error: '曲库或音频暂时不可用', code: 'upstream_error'});
  }

  async function readCreatedPlaylist(id) {
    try { return await catalog.playlist(id); }
    catch (error) { if (String(id).includes(':')) throw error; return catalog.playlist(primary + ':' + id); }
  }

  const foreignHelpers = new Map();
  function targetForProvider(ownerProvider) {
    const name = ownerProvider && ownerProvider !== primary ? ownerProvider : primary;
    if (name === primary) return {providerName: primary, provider, catalog, gw};
    if (!foreignHelpers.has(name)) {
      const svc = services.servicesFor(name);
      const helper = createGatewayHelpers({services, primary: name, catalog: svc.catalog, libraryCache, logPath, cacheScope: 'tidal-' + name});
      foreignHelpers.set(name, {providerName: name, provider: svc.provider, catalog: svc.catalog, gw: helper});
    }
    return foreignHelpers.get(name);
  }

  function resolveAnyTrackRef(id) {
    if (typeof catalog.lookupTrackId === 'function') {
      const hit = catalog.lookupTrackId(id);
      if (hit && hit.provider && hit.raw) return {provider: hit.provider, rawId: hit.raw};
    }
    return {provider: primary, rawId: catalog.resolveTrackId(id)};
  }

  async function fetchTrackForRef(ref, {forPlayback = false} = {}) {
    const t = targetForProvider(ref.provider);
    const runner = forPlayback ? (fn) => t.gw.runWithPlaybackAccount(fn) : (fn) => t.gw.runWithAccount(fn);
    if (typeof t.provider?.getTrack === 'function') {
      const rawRow = await runner(() => t.provider.getTrack(ref.rawId));
      const projected = typeof catalog.projectTrackFor === 'function'
        ? catalog.projectTrackFor(ref.provider, {...rawRow, id: ref.rawId})
        : {...rawRow, id: ref.rawId};
      return {rawRow, projected};
    }
    const projected = await runner(() => t.catalog.track(ref.rawId));
    return {rawRow: projected, projected};
  }

  function projectFeedTrack(row) {
    if (!row || typeof row !== 'object') return null;
    const owner = typeof row.provider === 'string' && row.provider ? row.provider : primary;
    const projected = typeof catalog.projectTrackFor === 'function'
      ? catalog.projectTrackFor(owner, row)
      : {...row, id: row.id};
    const matchState = unavailableMatcher.getCachedMatch(owner, String(row.id));
    const next = applyUnavailablePolicy(projected, unavailablePolicy.get(), matchState, {allowHide: true});
    if (!next) return null;
    const formatted = trackBody(next);
    rememberTrackArtists(row, formatted, owner);
    return formatted;
  }

  const virtualPlaylists = new Map();
  const virtualEntities = new Map();
  function registerVirtualPlaylist(col, section = 'featured') {
    const uuid = col.virtualUuid || services?.feedEngine?.deterministicUuid?.(`${primary}:${section}:${col.id}`) || col.id;
    const entry = {...col, uuid, section};
    if (virtualPlaylists.size >= 512) virtualPlaylists.delete(virtualPlaylists.keys().next().value);
    virtualPlaylists.set(String(uuid).toLowerCase(), entry);
    return playlistBody({
      uuid,
      title: col.title,
      numberOfTracks: col.trackCount || 0,
      description: col.description || '',
      image: col.cover ? 'n2_' + Buffer.from(col.cover, 'utf8').toString('hex') : null,
      type: section === 'featured' || section === 'genres' || section === 'moods' ? 'EDITORIAL' : 'USER',
      readonly: true, owned: false, editable: false, deletable: false,
      creator: {id: 2, name: col.provider || 'bridge'},
    });
  }
  function registerVirtualEntity(col, kind) {
    const numId = safeInt31('ve:' + kind + ':' + col.id, 1);
    if (virtualEntities.size >= 512) virtualEntities.delete(virtualEntities.keys().next().value);
    virtualEntities.set(String(numId), {...col, numId, kind});
    const cover = col.cover ? 'n2_' + Buffer.from(col.cover, 'utf8').toString('hex') : null;
    if (kind === 'artist') {
      return {id: numId, name: col.title || '艺人', picture: cover, type: 'MAIN', url: 'https://listen.tidal.com/artist/' + numId};
    }
    const artistName = String(col.description || col.artistName || col.artist || col.provider || 'Various Artists').trim() || 'Various Artists';
    const artistId = safeInt31('art:' + artistName, 1);
    const count = Number(col.trackCount) > 0 ? Math.round(Number(col.trackCount)) : 20;
    return {
      id: numId, title: col.title || '专辑', numberOfTracks: count, numberOfVolumes: 1,
      duration: 0, cover: cover || 'none', videoCover: null, releaseDate: '2020-01-01',
      artist: {id: artistId, name: artistName, type: 'MAIN'},
      artists: [{id: artistId, name: artistName, type: 'MAIN'}],
      audioQuality: 'LOSSLESS', allowStreaming: true, streamReady: true,
    };
  }

  async function playbackSource(id, level, {trackPromise} = {}) {
    const started = Date.now();
    const ref = resolveAnyTrackRef(id);
    const t = targetForProvider(ref.provider);
    const account = t.gw.playbackAccount();
    const run = (fn) => (typeof services.withAccount === 'function' ? services.withAccount(account ? {...account, provider: t.providerName} : null, fn) : fn());
    let source;
    try {
      const rawId = ref.rawId;
      let checked;
      if (trackPromise) {
        try {
          const row = await trackPromise;
          if (row?.availability === 'preview') checked = {state: 'preview', track: row};
          else if (row?.availability === 'unavailable') checked = {state: 'unavailable', track: row};
          else checked = {state: 'ok', track: row || null};
        } catch (error) {
          checked = (error?.code === 'PLAYBACK_UNAVAILABLE' || error?.code === 'playback_unavailable')
            ? {state: 'unavailable', track: null} : {state: 'ok', track: null};
        }
      } else if (typeof t.provider?.getTrack === 'function') {
        try {
          const row = await run(() => t.provider.getTrack(rawId));
          if (row?.availability === 'preview') checked = {state: 'preview', track: row};
          else if (row?.availability === 'unavailable') checked = {state: 'unavailable', track: row};
          else checked = {state: 'ok', track: row || null};
        } catch (error) {
          checked = (error?.code === 'PLAYBACK_UNAVAILABLE' || error?.code === 'playback_unavailable')
            ? {state: 'unavailable', track: null} : {state: 'ok', track: null};
        }
      } else {
        checked = await inspectTrackAvailability(t.catalog, id, run);
      }
      if (checked.state === 'preview') {
        throw Object.assign(new Error('曲目不可播放'), {status: 403, code: 'PLAYBACK_UNAVAILABLE'});
      }
      const policy = unavailablePolicy.get();
      const cachedMatch = unavailableMatcher.getCachedMatch(t.providerName, rawId);
      if (checked.state === 'unavailable' && (!policy.autoMatch || cachedMatch === null)) {
        throw Object.assign(new Error('曲目不可播放'), {status: 403, code: 'PLAYBACK_UNAVAILABLE'});
      }
      const allowLow = audioSettings.allowLow();
      const opts = {authenticated: Boolean(account), level, allowLow};
      source = await unavailableMatcher.resolveWithFallback({
        provider: t.provider, providerName: t.providerName, rawId,
        origTrack: checked.track ? {...checked.track, id: String(rawId)} : null,
        opts, run, skipOriginal: checked.state === 'unavailable',
        resolveOriginal: () => run(() => t.provider.resolvePlayback(rawId, opts)),
      });
    } catch (error) {
      record(error?.code === 'PLAYBACK_LOW_BITRATE' ? 'bitrate' : 'source', 'failed', {started, quality: level, error});
      if (t.providerName === primary && account && ['UPSTREAM_RISK_CONTROL', 'ACCESS_DENIED', 'LOGIN_REQUIRED'].includes(error?.code)) markAccountInvalid();
      throw error;
    }
    return {source, owner: t.providerName, rawId: ref.rawId};
  }

  function manifestFor(id, container) {
    const codecs = container === 'flac' ? 'flac' : container === 'm4a' ? 'mp4a.40.2' : 'mp3';
    return Buffer.from(JSON.stringify({
      mimeType: MIME[container], codecs, encryptionType: 'NONE', encryptionKey: '',
      urls: ['https://api.tidal.com/stream/p/' + encodeURIComponent(primary) + '/' + id + '.' + container],
    })).toString('base64');
  }

  function planFor(req, audio, quality) {
    const flac = audio.format === 'flac' && audio.codec === 'flac';
    const mp3 = audio.format === 'mp3';
    const aac = audio.format === 'm4a' && isLc(audio);
    const forced = debugFlags().forceFormat;
    let container;
    if (forced === 'mp3' || forced === 'flac') container = forced;
    else if (forced === 'aac' || forced === 'm4a') container = 'm4a';
    else if (audio.lossless) container = 'flac';
    else if (audio.codec === 'aac' || wantsFlac(req)) container = 'm4a';
    else container = 'mp3';
    const direct = (container === 'flac' && flac) || (container === 'mp3' && mp3) || (container === 'm4a' && aac);
    const declared = container === 'flac' && audio.lossless
      ? (quality === 'HI_RES' && audio.sampleRate > 48000 ? 'HI_RES' : 'LOSSLESS')
      : (!audio.lossless && audio.bitrate < 320000 ? 'LOW' : 'HIGH');
    return {container, direct, declared};
  }

  let pruneAt = 0;
  function maybePrune() {
    const now = Date.now();
    if (now - pruneAt < 60_000) return;
    pruneAt = now;
    try {
      const r = pruneAudioCache(resolvedAudioDir, {
        maxBytes: Number(process.env.TIDAL_GATEWAY_CACHE_BYTES || 2 * 1024 ** 3),
        maxAgeMs: Number(process.env.TIDAL_GATEWAY_CACHE_DAYS || 7) * 24 * 3600 * 1000,
      });
      if (r.removed) log('[cache] removed ' + r.removed + ' files, freed ' + Math.round(r.freed / 1024) + 'KB');
    } catch (error) { record('cache_write', 'failed', {started: now, error}); }
  }

  const encode = createEncoder(ffmpegBin, observeFfmpeg);
  const streamKey = (id, level, owner = primary) => {
    const t = targetForProvider(owner);
    return t.providerName + ':' + t.gw.playbackCacheScope(level, audioSettings.allowLow()) + ':' + id;
  };

  function commitCachedFile(temp, file, fingerprint, container, started) {
    const hit = readAudioCache(file, fingerprint);
    record('cache_read', hit ? 'hit' : 'miss', {started, format: container});
    if (hit) {
      fs.rmSync(temp, {force: true});
      return;
    }
    try { fs.renameSync(temp, file); }
    catch (err) {
      if (!isPermissionError(err)) throw err;
      fs.rmSync(file, {force: true});
      fs.rmSync(file + '.json', {force: true});
      fs.renameSync(temp, file);
    }
    markAudioCache(file, fingerprint);
    record('cache_write', 'ok', {started, format: container, bytes: fs.statSync(file).size});
  }

  async function writeToSink(sink, chunk, onErr) {
    if (onErr()) throw onErr();
    if (!sink.write(chunk)) {
      await new Promise((resolve, reject) => {
        const done = (err) => {
          sink.removeListener('drain', onDrain);
          sink.removeListener('error', onError);
          sink.removeListener('close', onClose);
          if (err) reject(err); else resolve();
        };
        const onDrain = () => done();
        const onError = (e) => done(e);
        const onClose = () => done(onErr() || new Error('cache write closed'));
        sink.once('drain', onDrain);
        sink.once('error', onError);
        sink.once('close', onClose);
      });
    }
  }

  async function endSink(sink, onErr) {
    if (onErr()) throw onErr();
    await new Promise((resolve, reject) => {
      const done = (err) => {
        sink.removeListener('finish', onFinish);
        sink.removeListener('error', onError);
        if (err) reject(err); else resolve();
      };
      const onFinish = () => done();
      const onError = (e) => done(e);
      sink.once('finish', onFinish);
      sink.once('error', onError);
      sink.end();
    });
  }

  // 对无损直通 FLAC 采用「先验头、边下边传并落盘缓存」：
  // 读完真实 fLaC STREAMINFO + 首帧同步头即立刻返回 playbackinfo（~200ms），
  // 同一条上游连接继续流式喂给 /stream/*.flac 并写入磁盘缓存，非直通或非 FLAC 回退到完整校验/转码。
  async function downloadAndPrepare(req, id, quality, level, key, source, allowLow, owner = primary) {
    const local = resolveLocalAudioPath(source);
    if (!local && (!/^https?:\/\//i.test(source?.url || '') || source.trial)) {
      const error = Object.assign(new Error('没有可播放的完整音源'), {status: 403, code: 'PLAYBACK_UNAVAILABLE'});
      record('source', 'failed', {quality: level, allowLow, error});
      throw error;
    }
    const partFile = path.join(resolvedAudioDir, crypto.randomUUID() + '.source.part');
    const started = Date.now();
    const abortCtrl = new AbortController();
    const timeoutTimer = setTimeout(() => abortCtrl.abort(), 120_000);
    timeoutTimer.unref?.();
    let response, audio, action = local ? 'source' : 'download', sink = null, sinkError = null, handoffToLive = false;
    const getSinkErr = () => sinkError;
    try {
      if (local) {
        clearTimeout(timeoutTimer);
        await fs.promises.copyFile(local.file, partFile, fs.constants.COPYFILE_FICLONE);
        const bytesLoaded = fs.statSync(partFile).size;
        if (!bytesLoaded) throw Object.assign(new Error('音源不完整'), {code: 'INCOMPLETE_AUDIO'});
        audio = await inspectAudio(partFile, inspectAac);
        action = 'bitrate';
        assertBitrate(audio, {allowLow});
        record('source', 'ok', {started, quality: level, allowLow, audio, bytes: bytesLoaded});
        action = null;
        const finishStarted = Date.now();
        const {container, declared, direct} = planFor(req, audio, quality);
        const file = path.join(resolvedAudioDir, owner + '-' + encodeURIComponent(key) + '.' + container);
        const fingerprint = await hashFileSha256(partFile);
        const hit = readAudioCache(file, fingerprint);
        record('cache_read', hit ? 'hit' : 'miss', {started: finishStarted, format: container});
        if (!hit) {
          const temp = direct ? partFile : partFile + '.' + container + '.part';
          try {
            if (!direct) {
              await encode({...audio, file: partFile, bytes: bytesLoaded, fingerprint}, container, temp);
              const output = await inspectAudio(temp, inspectAac);
              if (output.format !== container || (container === 'm4a' && !isLc(output))) {
                throw Object.assign(new Error('转换后的音频格式无效'), {code: 'UNSUPPORTED_TYPE'});
              }
            }
            commitCachedFile(temp, file, fingerprint, container, finishStarted);
          } finally { if (!direct) fs.rmSync(temp, {force: true}); }
        }
        return {file, container, declared, fingerprint, at: Date.now()};
      }
      response = await fetch(source.url, {
        headers: {'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 'Accept-Encoding': 'identity'},
        signal: abortCtrl.signal,
      });
      const range = response.headers.get('content-range');
      const full = /^bytes 0-(\d+)\/(\d+)$/i.exec(range || '');
      if (!response.body || ![200, 206].includes(response.status)) {
        await response.body?.cancel();
        throw Object.assign(new Error('音源暂时不可用'), {status: [401, 403, 429].includes(response.status) ? response.status : 502});
      }
      if ((range || response.status === 206) && (!full || Number(full[1]) + 1 !== Number(full[2]))) {
        await response.body?.cancel();
        throw Object.assign(new Error('音源不完整'), {code: 'INCOMPLETE_AUDIO'});
      }
      const hasEncoding = response.headers.has('content-encoding');
      const expected = full ? Number(full[2]) : Number(response.headers.get('content-length'));
      const knownExpected = !hasEncoding && Number.isFinite(expected) && expected > 0 ? expected : 0;

      sink = fs.createWriteStream(partFile, {mode: 0o600});
      sink.on('error', (e) => { if (!sinkError) sinkError = e; });
      const hash = crypto.createHash('sha256');
      const reader = response.body.getReader();
      const headChunks = [];
      let bytesLoaded = 0;
      let eof = false;
      let headProbeDone = !knownExpected;
      let liveDirectAudio = null;

      while (!eof) {
        const step = await reader.read();
        if (step.done) { eof = true; break; }
        const buf = Buffer.from(step.value.buffer, step.value.byteOffset, step.value.byteLength);
        if (!buf.length) continue;
        bytesLoaded += buf.length;
        hash.update(buf);
        await writeToSink(sink, buf, getSinkErr);
        if (!headProbeDone) {
          headChunks.push(buf);
          const mergedHead = headChunks.length === 1 ? headChunks[0] : Buffer.concat(headChunks);
          let parsed = parseFlacHeader(mergedHead, knownExpected);
          if (parsed.status !== 'ok' && parsed.status !== 'need_more') {
            parsed = parseMp3Header(mergedHead, knownExpected);
          }
          if (parsed.status === 'ok') {
            headProbeDone = true;
            audio = parsed.audio;
            action = 'bitrate';
            assertBitrate(audio, {allowLow});
            const plan = planFor(req, audio, quality);
            if (plan.direct && (plan.container === 'flac' || plan.container === 'mp3')) {
              // 小文件若已读完则同步落盘，避免额外后台任务；大文件立刻移交后台边下边传。
              if (bytesLoaded < knownExpected) {
                liveDirectAudio = {audio, plan};
                break;
              }
            }
            headChunks.length = 0;
            action = 'download';
          } else if (parsed.status !== 'need_more') {
            headProbeDone = true;
            headChunks.length = 0;
          }
        }
      }

      if (liveDirectAudio) {
        const {audio: directAudio, plan} = liveDirectAudio;
        const file = path.join(resolvedAudioDir, owner + '-' + encodeURIComponent(key) + '.' + plan.container);
        if (key !== streamKey(id, level, owner)) {
          throw Object.assign(new Error('播放设置已变更'), {status: 403, code: 'PLAYBACK_UNAVAILABLE'});
        }
        record('source', 'ok', {started, quality: level, allowLow, audio: directAudio, bytes: knownExpected});
        const live = {
          mimeType: MIME[plan.container],
          expectedBytes: knownExpected,
          chunks: headChunks,
          bytesLoaded,
          done: false,
          error: null,
          readyFile: null,
          fingerprint: null,
          activeReaders: 0,
          waiters: new Set(),
          abort() {
            clearTimeout(timeoutTimer);
            abortCtrl.abort();
          },
          notify() {
            for (const fn of this.waiters) fn();
            this.waiters.clear();
          },
          maybeReleaseBuffers() {
            if (this.done && this.activeReaders <= 0) this.chunks = null;
          },
          waitForUpdate(res) {
            return new Promise((resolve) => {
              if (this.done || this.error || res.destroyed || res.closed) return resolve();
              const wake = () => {
                this.waiters.delete(wake);
                res.removeListener('close', wake);
                resolve();
              };
              this.waiters.add(wake);
              res.once('close', wake);
            });
          },
        };
        const item = {file, container: plan.container, declared: plan.declared, fingerprint: null, live, at: Date.now()};
        handoffToLive = true;
        action = null;
        (async () => {
          try {
            while (true) {
              const step = await reader.read();
              if (step.done) break;
              const buf = Buffer.from(step.value.buffer, step.value.byteOffset, step.value.byteLength);
              if (!buf.length) continue;
              bytesLoaded += buf.length;
              hash.update(buf);
              await writeToSink(sink, buf, getSinkErr);
              if (live.chunks) live.chunks.push(buf);
              live.bytesLoaded = bytesLoaded;
              live.notify();
            }
            await endSink(sink, getSinkErr);
            if (bytesLoaded !== knownExpected) {
              throw Object.assign(new Error('音源不完整'), {code: 'INCOMPLETE_AUDIO'});
            }
            record('download', 'ok', {started, httpStatus: response.status, bytes: bytesLoaded});
            const fingerprint = hash.digest('hex');
            if (key === streamKey(id, level, owner)) {
              commitCachedFile(partFile, file, fingerprint, plan.container, started);
              live.readyFile = file;
              live.fingerprint = fingerprint;
              item.fingerprint = fingerprint;
              item.live = null;
            } else {
              fs.rmSync(partFile, {force: true});
            }
            live.done = true;
            live.notify();
            live.maybeReleaseBuffers();
          } catch (err) {
            try { sink?.destroy(); } catch {}
            fs.rmSync(partFile, {force: true});
            live.error = err;
            live.done = true;
            live.notify();
            live.maybeReleaseBuffers();
            if (streamSources.get(key) === item) streamSources.delete(key);
            record('download', 'failed', {started, quality: level, allowLow, error: err, httpStatus: response?.status});
          } finally {
            clearTimeout(timeoutTimer);
          }
        })();
        return item;
      }

      await endSink(sink, getSinkErr);
      clearTimeout(timeoutTimer);
      if (!bytesLoaded || (expected && !hasEncoding && bytesLoaded !== expected)) {
        throw Object.assign(new Error('音源不完整'), {code: 'INCOMPLETE_AUDIO'});
      }
      record('download', 'ok', {started, httpStatus: response.status, bytes: bytesLoaded});
      action = 'source';
      audio = await inspectAudio(partFile, inspectAac);
      action = 'bitrate';
      assertBitrate(audio, {allowLow});
      record('source', 'ok', {started, quality: level, allowLow, audio, bytes: bytesLoaded});
      action = null;

      const finishStarted = Date.now();
      const {container, declared, direct} = planFor(req, audio, quality);
      const file = path.join(resolvedAudioDir, owner + '-' + encodeURIComponent(key) + '.' + container);
      const fingerprint = hash.digest('hex');
      const hit = readAudioCache(file, fingerprint);
      record('cache_read', hit ? 'hit' : 'miss', {started: finishStarted, format: container});
      if (!hit) {
        const temp = direct ? partFile : partFile + '.' + container + '.part';
        try {
          if (!direct) {
            await encode({...audio, file: partFile, bytes: bytesLoaded, fingerprint}, container, temp);
            const output = await inspectAudio(temp, inspectAac);
            if (output.format !== container || (container === 'm4a' && !isLc(output))) {
              throw Object.assign(new Error('转换后的音频格式无效'), {code: 'UNSUPPORTED_TYPE'});
            }
          }
          try { fs.renameSync(temp, file); }
          catch (err) {
            if (!isPermissionError(err)) throw err;
            fs.rmSync(file, {force: true});
            fs.rmSync(file + '.json', {force: true});
            fs.renameSync(temp, file);
          }
          markAudioCache(file, fingerprint);
          record('cache_write', 'ok', {started: finishStarted, format: container, bytes: fs.statSync(file).size});
        } finally { if (!direct) fs.rmSync(temp, {force: true}); }
      }
      if (key !== streamKey(id, level, owner)) {
        throw Object.assign(new Error('播放设置已变更'), {status: 403, code: 'PLAYBACK_UNAVAILABLE'});
      }
      return {file, container, declared, fingerprint, at: Date.now()};
    } catch (error) {
      clearTimeout(timeoutTimer);
      try { sink?.destroy(); } catch {}
      if (action) record(error.path === partFile && action === 'download' ? 'cache_write' : action, 'failed',
        {started, quality: level, allowLow, audio, error, httpStatus: action === 'download' ? response?.status : undefined});
      throw error;
    } finally {
      if (!handoffToLive) await fs.promises.rm(partFile, {force: true});
    }
  }

  async function preparePlayback(req, id, quality, level, {trackPromise} = {}) {
    const ref = resolveAnyTrackRef(id);
    const owner = ref.provider;
    const key = streamKey(id, level, owner);
    const jobKey = key + ':' + wantsFlac(req) + ':' + quality;
    if (jobs.has(jobKey)) return jobs.get(jobKey);
    const prev = streamSources.get(key);
    if (prev?.live && !prev.live.done && prev.live.activeReaders === 0) prev.live.abort();
    streamSources.delete(key);
    const job = (async () => {
      const allowLow = audioSettings.allowLow();
      const {source} = await playbackSource(id, level, {trackPromise});
      resolvedAudioDir = ensureWritableCacheDir(resolvedAudioDir, fallbackAudioDir);
      maybePrune();
      return downloadAndPrepare(req, id, quality, level, key, source, allowLow, owner);
    })();
    jobs.set(jobKey, job);
    try { return await job; } finally { jobs.delete(jobKey); }
  }

  async function serveStream(req, res, id, quality, ext) {
    const effectiveQuality = quality || recallQuality(req, id);
    const level = sourceLevel(effectiveQuality, req);
    const ref = resolveAnyTrackRef(id);
    const key = streamKey(id, level, ref.provider);
    let item = streamSources.get(key);
    const liveValid = Boolean(item?.live && !item.live.error && (!item.live.done || item.live.readyFile));
    if (!item || item.container !== ext || Date.now() - item.at > 1_800_000
      || (!liveValid && !readAudioCache(item.file, item.fingerprint))) {
      try { item = await preparePlayback(req, id, effectiveQuality, level); }
      catch (error) { return sendStrict(res, error); }
    }
    if (item.live) return serveLiveStream(req, res, item.live, (err) => sendStrict(res, err));
    return serveLocalFile(req, res, item.file, MIME[item.container]);
  }

  function authorize(req, res, url) {
    const redirect = url.searchParams.get('redirect_uri') || 'seratodjpro://tidal';
    const cuk = url.searchParams.get('client_unique_key');
    if (cuk) cukState.set(cuk);
    const state = url.searchParams.get('state');
    const stateQuery = state === null ? '' : '&state=' + encodeURIComponent(state);
    const sep = redirect.includes('?') ? '&' : '?';
    const flags = debugFlags();
    const extraParams = flags.extra ? '&' + flags.extra : '';
    const responseType = String(url.searchParams.get('response_type') || '').toLowerCase();
    const client = normalizeBridgeClient(req._bridgeClient);
    const authCode = flags.code || (client ? AUTH_CODE + '.' + client : AUTH_CODE);
    const refreshToken = client ? LOCAL_TOKEN + '-refresh.' + client : LOCAL_TOKEN + '-refresh';
    const jwt = issueTidalJwt({cuk: cuk || cukState.get(), client});
    const tokenCallback = redirect + sep + 'access_token=' + encodeURIComponent(jwt)
      + '&refresh_token=' + encodeURIComponent(refreshToken) + '&token_type=Bearer&expires_in=86400'
      + '&id_token=' + encodeURIComponent(issueTidalJwt({cuk: cuk || cukState.get(), issuer: 'https://login.tidal.com', client}))
      + stateQuery + extraParams;
    const target = flags.target || (responseType === 'token' || responseType === 'id_token'
      ? tokenCallback : redirect + sep + 'code=' + authCode + stateQuery + extraParams);
    const ua = String(req.headers['user-agent'] || '');
    const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/|$)/i.test(redirect);
    const wantsHtml = /text\/html/.test(req.headers.accept || '') || /(serato|webkit|mozilla|chrome|safari|firefox)/i.test(ua);
    const redirectScheme = String(redirect).split(':')[0] || 'unknown';
    const mode = wantsHtml && !/djay/i.test(ua) && !isLoopback ? 'handoff' : '302';
    log('[tidal-auth] authorize client=' + (client || '-') + ' redirect=' + redirectScheme + (isLoopback ? ':loopback' : '') + ' rt=' + (responseType || 'code') + ' mode=' + mode);
    if (mode === 'handoff') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
      return res.end(handoffPage(target, appLabelForRedirect(redirect)));
    }
    res.writeHead(302, {Location: target, 'Cache-Control': 'no-store'});
    res.end();
  }

  async function dispatchWrite(req, res, p, q) {
    const createRoute = /^\/users\/[^/]+\/playlists$/.exec(p);
    const v2CreateRoute = p === '/my-collection/playlists/folders/create-playlist';
    const playlistRoute = /^\/playlists\/([^/]+)$/.exec(p);
    const itemsRoute = /^\/playlists\/([^/]+)\/items$/.exec(p);
    const itemRoute = /^\/playlists\/([^/]+)\/items\/([^/]+)$/.exec(p);
    const favoriteTrack = /^\/(?:favorites\/tracks|users\/[^/]+\/favorites\/tracks)(?:\/([^/]+))?$/.exec(p);
    const favoritePlaylist = /^\/(?:favorites\/playlists|users\/[^/]+\/favorites\/playlists)\/([^/]+)$/.exec(p);
    if (!createRoute && !v2CreateRoute && !playlistRoute && !itemsRoute && !itemRoute && !favoriteTrack && !favoritePlaylist) return false;
    try {
      await gw.requireWriter();
      const body = await readJsonBody(req, {formFallback: true});
      const title = body.title || body.name || q?.get('name') || q?.get('title');
      const parseTrackIds = (raw) => (Array.isArray(raw) ? raw.map((v) => String(v).trim()).filter(Boolean)
        : (typeof raw === 'string' && raw.trim() ? raw.split(',').map((s) => s.trim()).filter(Boolean) : []));
      const base = {
        provider, cache: libraryCache, catalog, providerName: primary,
        accountRevision: gw.accountRevision(), resolveTrackId: (v) => catalog.resolveTrackId(v), log,
        broadcastSync: () => services?.syncCatalog?.({broadcast: true, clearLocal: false}),
      };
      const run = (work) => gw.runWithAccount(work, true);
      const rawPid = (id) => (id.startsWith(primary + ':') ? id.slice(primary.length + 1) : id);
      if (favoritePlaylist) { await run(() => commitCatalogWrite({...base, op: 'favoritePlaylist'})); return json(res, 200, {status: 'ok'}), true; }
      if (favoriteTrack) {
        const list = favoriteTrack[1]
          ? [decodeURIComponent(favoriteTrack[1])]
          : parseTrackIds(body.trackIds ?? body.trackId ?? q?.get('trackIds') ?? q?.get('trackId'));
        if (!list.length) return json(res, 400, {error: '缺少曲目 ID', code: 'invalid_argument'}), true;
        for (const tid of list) {
          if (resolveAnyTrackRef(tid).provider !== primary) {
            return json(res, 403, {error: '跨平台曲目暂不支持写入当前云端曲库', code: 'cross_provider_write_unsupported'}), true;
          }
        }
        for (const tid of list) {
          await run(() => commitCatalogWrite({...base, op: 'like', trackId: tid, liked: req.method !== 'DELETE'}));
        }
        return json(res, 200, {status: 'ok'}), true;
      }
      if ((createRoute || v2CreateRoute) && (req.method === 'POST' || req.method === 'PUT')) {
        const created = await run(() => commitCatalogWrite({...base, op: 'create', name: title}));
        gw.onLibraryMutated?.();
        const pl = playlistBody(await readCreatedPlaylist(created.id));
        if (v2CreateRoute) {
          const ts = new Date().toISOString();
          return json(res, 200, {id: pl.uuid, itemType: 'PLAYLIST', addedAt: ts, lastModifiedAt: ts, name: pl.title, parent: null, data: pl}), true;
        }
        return json(res, 201, pl), true;
      }
      if (playlistRoute) {
        const rawUuid = decodeURIComponent(playlistRoute[1]);
        if (virtualPlaylists.has(rawUuid.toLowerCase()) || rawUuid.startsWith('vf:')) {
          return json(res, 403, {error: '自定义虚拟歌单不支持修改', code: 'readonly_collection'}), true;
        }
        const id = stripPlaylistPrefix(rawUuid), pid = rawPid(id);
        if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
          await run(() => commitCatalogWrite({...base, op: 'update', playlistId: pid, catalogPlaylistId: id, name: title}));
          gw.onLibraryMutated?.();
          return json(res, 200, playlistBody(await readCreatedPlaylist(id))), true;
        }
        if (req.method === 'DELETE') {
          await run(() => commitCatalogWrite({...base, op: 'delete', playlistId: pid, catalogPlaylistId: id}));
          gw.onLibraryMutated?.();
          return json(res, 200, {deleted: true}), true;
        }
      }
      if (itemsRoute && req.method === 'POST') {
        const rawUuid = decodeURIComponent(itemsRoute[1]);
        if (virtualPlaylists.has(rawUuid.toLowerCase()) || rawUuid.startsWith('vf:')) {
          return json(res, 403, {error: '自定义虚拟歌单不支持添加曲目', code: 'readonly_collection'}), true;
        }
        const id = stripPlaylistPrefix(rawUuid);
        const trackIds = parseTrackIds(body.trackIds ?? body.trackId ?? q?.get('trackIds') ?? q?.get('trackId'));
        if (trackIds.some((tid) => resolveAnyTrackRef(tid).provider !== primary)) {
          return json(res, 403, {error: '跨平台曲目暂不支持写入当前云端歌单', code: 'cross_provider_write_unsupported'}), true;
        }
        const r = await run(() => commitCatalogWrite({...base, op: 'add', playlistId: rawPid(id), catalogPlaylistId: id, trackIds}));
        gw.onLibraryMutated?.();
        return json(res, 200, {version: Date.now(), itemIds: [], totalNumberOfItems: Number.isFinite(r.count) ? r.count : null, changed: Number.isFinite(r.added) ? r.added : null}), true;
      }
      if (itemRoute && req.method === 'DELETE') {
        const rawUuid = decodeURIComponent(itemRoute[1]);
        if (virtualPlaylists.has(rawUuid.toLowerCase()) || rawUuid.startsWith('vf:')) {
          return json(res, 403, {error: '自定义虚拟歌单不支持移除曲目', code: 'readonly_collection'}), true;
        }
        const id = stripPlaylistPrefix(rawUuid), ref = decodeURIComponent(itemRoute[2]);
        const parts = ref.split(',').map((s) => s.trim()).filter(Boolean);
        const allPositions = parts.length > 0 && parts.every((s) => /^\d+$/.test(s));
        let last = null, totalRemoved = 0;
        if (allPositions) {
          const sorted = [...new Set(parts.map(Number))].sort((a, b) => b - a);
          for (const position of sorted) {
            last = await run(() => commitCatalogWrite({...base, op: 'remove', playlistId: rawPid(id), catalogPlaylistId: id, position}));
            if (Number.isFinite(last?.removed)) totalRemoved += last.removed;
          }
        } else {
          for (const trackId of parts) {
            last = await run(() => commitCatalogWrite({...base, op: 'remove', playlistId: rawPid(id), catalogPlaylistId: id, trackId}));
            if (Number.isFinite(last?.removed)) totalRemoved += last.removed;
          }
        }
        gw.onLibraryMutated?.();
        return json(res, 200, {totalNumberOfItems: Number.isFinite(last?.count) ? last.count : null, changed: totalRemoved || (Number.isFinite(last?.removed) ? last.removed : null)}), true;
      }
      return json(res, 405, {error: '不支持该请求方法', code: 'method_not_allowed'}), true;
    } catch (error) {
      log('[playlist-write] ' + req.method + ' ' + (error.status || 502));
      if (error && (error.code === 'NOT_FOUND' || error.status === 404)) return json(res, 404, {error: '请求的资源不存在', code: 'not_found'}), true;
      const mapped = providerStatus(error);
      return json(res, mapped.status, {error: mapped.error, code: mapped.code}), true;
    }
  }

  function sanitizeLogPath(pathname) {
    const parts = String(pathname || '/').split('/').filter(Boolean).slice(0, 5);
    return '/' + parts.map((seg, idx) => {
      if (idx === 0 && /^v\d+$/i.test(seg)) return seg;
      if (/^(users|playlists|tracks|albums|artists|favorites|my-collection|folders|items|search|stream|images|oauth2?|auth|token|authorize|signup|sessions|me|subscription|config|configuration|playbackinfo|playbackinfopostpaywall|playlistsAndFavoritePlaylists|flattened|create-playlist|library|songs|recently-added|radio|videos|rising|moods|genres|featured|pages|toptracks|recommendations|mixes|__version)$/i.test(seg)) return seg;
      return '*';
    }).join('/');
  }

  async function route(req, res) {
    const url = new URL(req.url, 'https://' + (req.headers.host || 'api.tidal.com'));
    const safePath = sanitizeLogPath(url.pathname);
    const clientTag = req._bridgeClient || '-';
    const startedAt = Date.now();
    log('[tidal] ' + req.method + ' ' + safePath + ' client=' + clientTag);
    const trackDetail = /\/(authorize|token|sessions|playbackinfo|playbackinfopostpaywall|stream|playlists|items|tracks)\b/i.test(url.pathname);
    if (typeof res.once === 'function') {
      res.once('finish', () => {
        if (trackDetail || res.statusCode >= 400) {
          log('[tidal-res] ' + req.method + ' ' + safePath + ' status=' + res.statusCode + ' ' + (Date.now() - startedAt) + 'ms client=' + clientTag);
        }
      });
    }
    let p = url.pathname.replace(/^\/v\d+/, '');
    if (p.length > 1 && p.endsWith('/')) p = p.replace(/\/+$/, '');
    const q = url.searchParams;
    const rawLimit = q.has('limit') && q.get('limit') !== '' ? Number(q.get('limit')) : NaN;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : (p.startsWith('/search') ? 25 : 50);
    const rawOffset = q.has('offset') && q.get('offset') !== '' ? Number(q.get('offset')) : NaN;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
    const chartId = chartIdOf(primary);
    const readOnly = req.method === 'GET' || req.method === 'HEAD';

    if (url.pathname === '/__version') return json(res, 200, {pid: process.pid, audioDir: resolvedAudioDir, provider: primary});
    if (/^\/oauth2\/token\/revoke$/.test(p) || /^\/auth\/logout\/?$/.test(p) || /^\/sessions\/current$/.test(p) || (p === '/sessions' && req.method === 'DELETE')) {
      log('[logout] ' + req.method + ' ' + p + ' ua=' + JSON.stringify(String(req.headers['user-agent'] || '').slice(0, 32)));
      if (process.env.BRIDGE_LOGOUT_CLEARS === '1') markAccountInvalid();
      return json(res, 200, {});
    }
    if (loginGate && p.startsWith('/__login')) {
      const next = q.get('next') || ('/authorize?' + url.search.replace(/^\?/, ''));
      if (await loginGate.handle(req, res, url, next)) return;
    }
    if (/\/(oauth2?\/)?authorize$/.test(p) || p === '/signup' || /\/login\/tidal\/return$/.test(p)) {
      if (await maybeServeLoginGatePage(loginGate, req, res, '/authorize?' + url.search.replace(/^\?/, ''))) return;
      return authorize(req, res, url);
    }
    if (/\/(oauth2?|auth)\/token$/.test(p)) {
      const body = await readJsonBody(req, {formFallback: true});
      const cuk = body.client_unique_key || q.get('client_unique_key') || cukState.get() || DEFAULT_CUK;
      if (body.client_unique_key || q.get('client_unique_key')) cukState.set(cuk);
      const client = clientFromOAuth(req, body);
      return json(res, 200, {
        access_token: issueTidalJwt({cuk, client}),
        refresh_token: client ? LOCAL_TOKEN + '-refresh.' + client : LOCAL_TOKEN + '-refresh',
        token_type: 'Bearer', expires_in: 86400, scope: 'r_usr w_usr',
        id_token: issueTidalJwt({cuk, issuer: 'https://login.tidal.com', client}),
        user: {userId: 1, countryCode: 'CN', username: primary}, user_id: 1,
      });
    }
    if (p === '/sessions' || p === '/sessions/current') {
      return json(res, 200, {sessionId: 'dj-music-bridge-local', userId: 1, countryCode: 'CN', channelId: 0, partnerId: 0, clientId: 'dj-music-bridge', sessionType: 'PERSISTENT'});
    }
    if (p === '/me' || p === '/users/me' || /^\/users\/[^/]+$/.test(p)) {
      return json(res, 200, {
        id: 1, username: primary, firstName: primary, lastName: 'Bridge', email: primary + '@local',
        countryCode: 'CN', created: '2020-01-01T00:00:00.000+0000', picture: null, newsletter: false,
        acceptedEULA: true, parentalAdvisory: 'NONE', facebookUid: 0, appleUid: 0, noCookie: false,
      });
    }
    if (/^\/users\/[^/]+\/subscription$/.test(p)) {
      const sub = {
        id: 1, type: 'PREMIUM_PLUS', subscriptionType: 'PREMIUM_PLUS', premiumAccess: true, highestSoundQuality: 'HI_RES',
        offlineGracePeriod: 30, canGetTrial: false, paymentType: 'CREDIT_CARD', billingPeriod: 'MONTHLY', price: 0,
        currency: 'CNY', djExtension: true, dj: true, thirdPartyIntegrations: ['DJ'],
      };
      return json(res, 200, {startDate: '2020-01-01T00:00:00.000+0000', validUntil: '2099-01-01T00:00:00.000+0000', status: 'ACTIVE', subscription: sub, ...sub});
    }
    if (p === '/config' || p === '/configuration') {
      return json(res, 200, {
        clientId: 'dj-music-bridge', countryCode: 'CN', storefront: 'CN',
        features: {streaming: true, offline: false, djExtension: true, lossless: true, hiRes: true},
        endpoints: {api: 'https://api.tidal.com/v1', auth: 'https://auth.tidal.com/v1'},
      });
    }
    if (p === '/server_time') return json(res, 200, {serverTime: new Date().toISOString(), timezone: 'Asia/Shanghai'});
    if (/^\/player\/auth\/account_key(\/all|\/validate)?$/.test(p)) {
      if (p.endsWith('/validate')) return json(res, 200, {valid: true, status: 'VALID'});
      const key = {accountKey: Buffer.from('dj-music-bridge:' + Date.now()).toString('base64'), accountKeyId: 'dj-music-bridge-key', playerId: 1, validUntil: '2099-01-01T00:00:00.000+0000', status: 'VALID'};
      return json(res, 200, p.endsWith('/all') ? {accountKeys: [key], items: [key]} : key);
    }
    if (/^\/player\/database\/(prepare(\/status)?|cancel)$/.test(p)) {
      return json(res, 200, p.endsWith('/prepare') ? {databaseId: 'dj-music-bridge-db', status: 'PREPARING'}
        : p.endsWith('/status') ? {databaseId: 'dj-music-bridge-db', status: 'READY', progress: 100} : {status: 'CANCELLED'});
    }
    if (p === '/me/storefront') return json(res, 200, {storefront: 'CN', countryCode: 'CN'});

    const feedEngine = services?.feedEngine || null;
    async function runSection(section, opts = {}) {
      if (!feedEngine) return null;
      const client = requestClient(req);
      const sig = requestSignal(req, res);
      const hit = feedEngine.resolveRoute(client, 'one', section, {primaryProvider: primary});
      if (!hit) return null;
      const resSec = await feedEngine.executeSectionRoute({
        client, slot: 'one', section, route: hit.route, routeRevision: hit.revision,
        primaryProvider: primary, limit: opts.limit ?? limit, offset: opts.offset ?? offset,
        seedTrack: opts.seedTrack || null, signal: sig,
      });
      if (!resSec) return null;
      if (opts.wantKind === 'collections' && resSec.kind !== 'collections') {
        return feedEngine.coerceToCollections(resSec, {client, slot: 'one', section, signal: sig});
      }
      if (opts.wantKind === 'tracks' && resSec.kind !== 'tracks') {
        return feedEngine.coerceToTracks(resSec, {
          client, slot: 'one', primaryProvider: primary,
          matchProvider: hit.route?.matchProvider || primary,
          limit: opts.limit ?? limit, offset: opts.offset ?? offset, signal: sig,
        });
      }
      return resSec;
    }
    const projectFeedTrackList = (rows, wrapped = false) => {
      const out = [];
      for (const row of Array.isArray(rows) ? rows : []) {
        const t = projectFeedTrack(row);
        if (!t) continue;
        out.push(wrapped ? {created: '2024-01-01T00:00:00.000+0000', type: 'track', cut: null, item: t} : t);
      }
      return out;
    };

    if (p === '/rising/new/tracks' || p === '/rising/tracks' || p === '/rising') {
      try {
        const sec = await runSection('rising', {wantKind: 'tracks'});
        if (sec) {
          const items = projectFeedTrackList(sec.items, false);
          return json(res, 200, page(items, sec.total, limit, offset));
        }
        return json(res, 200, emptyPage(limit, offset));
      } catch (error) { return sendSecondarySectionError(res, safePath, error, emptyPage(limit, offset)); }
    }

    const featuredGroup = /^\/featured\/([^/]+)\/(tracks|playlists|albums|artists|videos)$/.exec(p);
    if (featuredGroup) {
      if (['albums', 'artists', 'videos'].includes(featuredGroup[2])) return json(res, 200, emptyPage(limit, offset));
      const groupKey = decodeURIComponent(featuredGroup[1]).toLowerCase();
      try {
        if (groupKey && groupKey !== 'recommended' && feedEngine) {
          let vpl = virtualPlaylists.get(groupKey);
          if (!vpl) {
            const warm = await runSection('featured', {wantKind: 'collections', limit: 100, offset: 0});
            if (warm?.kind === 'collections') warm.items.forEach((col) => registerVirtualPlaylist(col, 'featured'));
            vpl = virtualPlaylists.get(groupKey);
          }
          if (vpl) {
            if (featuredGroup[2] === 'playlists') {
              return json(res, 200, page([registerVirtualPlaylist(vpl, 'featured')], 1, limit, offset));
            }
            const hit = feedEngine.resolveRoute(requestClient(req), 'one', 'featured', {primaryProvider: primary});
            const drilled = await feedEngine.readVirtualCollectionTracks(vpl.id, {
              client: requestClient(req), slot: 'one', primaryProvider: primary,
              matchProvider: hit?.route?.matchProvider || primary, limit, offset, signal: requestSignal(req, res),
            });
            const items = projectFeedTrackList(drilled?.items || [], false);
            return json(res, 200, page(items, drilled?.total ?? items.length, limit, offset));
          }
        }
        if (featuredGroup[2] === 'tracks') {
          const sec = await runSection('featured', {wantKind: 'tracks'});
          if (sec) {
            const items = projectFeedTrackList(sec.items, false);
            return json(res, 200, page(items, sec.total, limit, offset));
          }
          return json(res, 200, emptyPage(limit, offset));
        }
        const sec = await runSection('featured', {wantKind: 'collections'});
        if (sec && sec.kind === 'collections') {
          const pls = sec.items.map((col) => registerVirtualPlaylist(col, 'featured'));
          return json(res, 200, page(pls, sec.total, limit, offset));
        }
        return json(res, 200, emptyPage(limit, offset));
      } catch (error) { return sendSecondarySectionError(res, safePath, error, emptyPage(limit, offset)); }
    }

    if (p === '/featured') {
      try {
        const sec = await runSection('featured', {limit: 100, offset: 0});
        if (sec && sec.items?.length) {
          if (sec.kind === 'collections') {
            // djay Pro 的 ALCTidalExploreGroup 按 ARCTidalFeatured.hasTracks 建立子分组，并逐项请求 /v1/featured/<path>/tracks
            const groups = sec.items.map((col) => {
              const pl = registerVirtualPlaylist(col, 'featured');
              return {
                name: col.title,
                path: pl.uuid,
                hasPlaylists: requestClient(req) === 'rekordbox' ? false : true,
                hasTracks: true,
                hasAlbums: false,
                hasArtists: false,
                hasVideos: false,
                image: pl.image || null,
              };
            });
            return json(res, 200, groups);
          }
          const firstCover = sec.items[0]?.album?.cover || sec.items[0]?.cover || '';
          return json(res, 200, [{
            name: '精选曲目',
            path: 'recommended',
            hasPlaylists: false,
            hasTracks: true,
            hasAlbums: false,
            hasArtists: false,
            hasVideos: false,
            image: firstCover ? 'n2_' + Buffer.from(firstCover, 'utf8').toString('hex') : null,
          }]);
        }
        return json(res, 200, []);
      } catch (error) { return sendSecondarySectionError(res, safePath, error, []); }
    }

    const catList = /^\/(genres|moods)$/.exec(p);
    if (catList) {
      try {
        const sec = await runSection(catList[1], {wantKind: 'collections', limit: 100, offset: 0});
        if (sec && sec.kind === 'collections' && sec.items.length) {
          const cats = sec.items.map((col) => {
            const pl = registerVirtualPlaylist(col, catList[1]);
            return {name: col.title, path: pl.uuid, hasPlaylists: true, hasArtists: false, hasAlbums: false, hasTracks: false, hasVideos: false, image: pl.image};
          });
          return json(res, 200, cats);
        }
        return json(res, 200, []);
      } catch (error) { return sendSecondarySectionError(res, safePath, error, []); }
    }
    const catPlaylists = /^\/(genres|moods)\/([^/]+)\/playlists$/.exec(p);
    if (catPlaylists) {
      const key = decodeURIComponent(catPlaylists[2]).toLowerCase();
      let vpl = virtualPlaylists.get(key);
      if (!vpl) {
        try {
          const warm = await runSection(catPlaylists[1], {wantKind: 'collections', limit: 100, offset: 0});
          if (warm?.kind === 'collections') warm.items.forEach((col) => registerVirtualPlaylist(col, catPlaylists[1]));
          vpl = virtualPlaylists.get(key);
        } catch {}
      }
      if (vpl) return json(res, 200, page([registerVirtualPlaylist(vpl, catPlaylists[1])], 1, limit, offset));
      try {
        const sec = await runSection(catPlaylists[1], {wantKind: 'collections'});
        if (sec && sec.kind === 'collections') {
          const pls = sec.items.map((col) => registerVirtualPlaylist(col, catPlaylists[1]));
          return json(res, 200, page(pls, sec.total, limit, offset));
        }
        return json(res, 200, emptyPage(limit, offset));
      } catch (error) { return sendSecondarySectionError(res, safePath, error, emptyPage(limit, offset)); }
    }

    if (['/notifications', '/questionnaires', '/pages', '/filters'].includes(p)
        || /^\/(featured|filters)\//.test(p)) return json(res, 200, emptyPage(limit, offset));

    if (p === '/mixes/daily/track' || p === '/mixes/daily') {
      try {
        let sec = await runSection('mymix', {wantKind: 'collections', limit: 50, offset: 0});
        if (!sec || !sec.items?.length) {
          sec = await runSection('featured', {wantKind: 'collections', limit: 6, offset: 0});
        }
        const mixes = (sec?.items || []).map((col, idx) => {
          const pl = registerVirtualPlaylist(col, 'mymix');
          const imgUrl = pl.image ? ('https://resources.tidal.com/images/' + pl.image + '/640x640.jpg') : '';
          return {
            id: pl.uuid,
            title: col.title || ('My Mix ' + (idx + 1)),
            subTitle: col.description || '',
            mixNumber: idx + 1,
            artists: [],
            images: {S: imgUrl, M: imgUrl, L: imgUrl},
          };
        });
        return json(res, 200, mixes);
      } catch (error) { return sendSecondarySectionError(res, safePath, error, []); }
    }
    const mixRoute = /^\/mixes\/([^/]+)(?:\/(items|tracks))?$/.exec(p);
    if (mixRoute && mixRoute[1] !== 'daily') {
      const id = decodeURIComponent(mixRoute[1]);
      try {
        let vpl = virtualPlaylists.get(id.toLowerCase());
        if (!vpl && feedEngine) {
          const warmMix = await runSection('mymix', {wantKind: 'collections', limit: 50, offset: 0});
          if (warmMix?.kind === 'collections') warmMix.items.forEach((col) => registerVirtualPlaylist(col, 'mymix'));
          vpl = virtualPlaylists.get(id.toLowerCase());
          if (!vpl) {
            const warmFeat = await runSection('featured', {wantKind: 'collections', limit: 6, offset: 0});
            if (warmFeat?.kind === 'collections') warmFeat.items.forEach((col) => registerVirtualPlaylist(col, 'mymix'));
            vpl = virtualPlaylists.get(id.toLowerCase());
          }
        }
        if (!vpl) {
          return mixRoute[2]
            ? json(res, 200, emptyPage(limit, offset))
            : json(res, 404, {status: 404, userMessage: 'Mix not found'});
        }
        if (!mixRoute[2]) return json(res, 200, {id: vpl.uuid, title: vpl.title, subTitle: vpl.description || ''});
        if (!feedEngine) return json(res, 200, emptyPage(limit, offset));
        const hit = feedEngine.resolveRoute(requestClient(req), 'one', 'mymix', {primaryProvider: primary})
          || feedEngine.resolveRoute(requestClient(req), 'one', 'featured', {primaryProvider: primary});
        const resFeed = await feedEngine.readVirtualCollectionTracks(vpl.id, {
          client: requestClient(req), slot: 'one', primaryProvider: primary,
          matchProvider: hit?.route?.matchProvider || primary, limit, offset, signal: requestSignal(req, res),
        });
        const items = projectFeedTrackList(resFeed?.items || [], mixRoute[2] !== 'tracks');
        return json(res, 200, page(items, resFeed?.total ?? items.length, limit, offset));
      } catch (error) { return sendStrict(res, error); }
    }

    if (p === '/me/tracks' || p === '/me/recent/played/tracks' || p === '/me/recommendations') {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const sec = await runSection('history', {wantKind: 'tracks'});
        if (sec) {
          const items = projectFeedTrackList(sec.items, true).map((row) => ({...row, addedAt: row.created}));
          return json(res, 200, {limit, offset, totalNumberOfItems: sec.total, items});
        }
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        const result = await gw.runWithAccount(() => catalog.likedTracks(uid, {limit, offset}), true);
        const mapped = mapTrackList(result.items, (row) => ({type: 'track', cut: null, addedAt: row?.created || '2024-01-01T00:00:00.000+0000', item: unwrapTrack(row)}));
        return json(res, 200, {limit, offset, totalNumberOfItems: adjustedTotal(result.items, mapped, result.totalNumberOfItems, offset), items: mapped});
      } catch (error) { return sendStrict(res, error); }
    }

    const albumTracks = /^\/albums\/([^/]+)\/(?:tracks|items)$/.exec(p);
    if (albumTracks) {
      const key = decodeURIComponent(albumTracks[1]);
      if (!virtualEntities.get(key) && feedEngine) {
        try {
          const warm = await runSection('albums', {wantKind: 'collections', limit: 100, offset: 0});
          if (warm?.kind === 'collections') warm.items.forEach((c) => registerVirtualEntity(c, 'album'));
        } catch {}
      }
      const ve = virtualEntities.get(key);
      if (ve && feedEngine) {
        try {
          const hit = feedEngine.resolveRoute(requestClient(req), 'one', 'albums', {primaryProvider: primary});
          const resFeed = await feedEngine.readVirtualCollectionTracks(ve.id, {
            client: requestClient(req), slot: 'one', primaryProvider: primary,
            matchProvider: hit?.route?.matchProvider || primary, limit, offset, signal: requestSignal(req, res),
          });
          const wrapped = albumTracks[0].endsWith('/items');
          const items = projectFeedTrackList(resFeed?.items || [], wrapped);
          return json(res, 200, page(items, resFeed?.total ?? items.length, limit, offset));
        } catch (error) { return sendStrict(res, error); }
      }
      return json(res, 200, emptyPage(limit, offset));
    }
    const albumOne = /^\/albums\/([^/]+)$/.exec(p);
    if (albumOne) {
      const key = decodeURIComponent(albumOne[1]);
      if (!virtualEntities.get(key) && feedEngine) {
        try {
          const warm = await runSection('albums', {wantKind: 'collections', limit: 100, offset: 0});
          if (warm?.kind === 'collections') warm.items.forEach((c) => registerVirtualEntity(c, 'album'));
        } catch {}
      }
      const ve = virtualEntities.get(key);
      if (ve) return json(res, 200, registerVirtualEntity(ve, 'album'));
      try { if (typeof catalog.album === 'function') return json(res, 200, await catalog.album(key)); } catch {}
      return json(res, 200, {id: key, title: '', numberOfTracks: 0, duration: 0, artists: [], items: []});
    }
    const artistTop = /^\/artists\/([^/]+)\/(?:toptracks|top-tracks)$/.exec(p);
    if (artistTop) {
      const key = decodeURIComponent(artistTop[1]);
      let ve = virtualEntities.get(key);
      if (!ve && feedEngine) {
        try {
          const warm = await runSection('artists', {wantKind: 'collections', limit: 100, offset: 0});
          if (warm?.kind === 'collections') warm.items.forEach((c) => registerVirtualEntity(c, 'artist'));
          ve = virtualEntities.get(key);
        } catch {}
      }
      if (ve && feedEngine) {
        try {
          const hit = feedEngine.resolveRoute(requestClient(req), 'one', 'artists', {primaryProvider: primary});
          const resFeed = await feedEngine.readVirtualCollectionTracks(ve.id, {
            client: requestClient(req), slot: 'one', primaryProvider: primary,
            matchProvider: hit?.route?.matchProvider || primary, limit, offset, signal: requestSignal(req, res),
          });
          const items = projectFeedTrackList(resFeed?.items || [], false);
          return json(res, 200, page(items, resFeed?.total ?? items.length, limit, offset));
        } catch (error) { return sendStrict(res, error); }
      }
      const knownArt = knownTidalArtists.get(key);
      if (knownArt) {
        try {
          const t = targetForProvider(knownArt.provider);
          const sig = requestSignal(req, res);
          let resArt = null;
          let fromFeed = false;
          if (knownArt.rawArtistId && knownArt.rawArtistId !== '0' && typeof t.provider?.readFeed === 'function') {
            try {
              resArt = await t.gw.runWithAccount(() => t.provider.readFeed('artists', {
                uid: t.gw.accountUid() || '', limit, offset, childId: knownArt.rawArtistId, itemId: knownArt.rawArtistId, signal: sig,
              }));
              fromFeed = Boolean(resArt && Array.isArray(resArt.items) && resArt.items.length);
            } catch {}
          }
          if ((!resArt || !Array.isArray(resArt.items) || !resArt.items.length) && knownArt.name && knownArt.name !== 'bridge' && knownArt.name !== '未知艺人') {
            try {
              resArt = await t.gw.runWithAccount(() => t.catalog.search('/search/tracks', new URLSearchParams({query: knownArt.name, limit: String(limit), offset: String(offset)})));
              fromFeed = false;
            } catch {}
          }
          const items = fromFeed
            ? projectFeedTrackList((resArt.items || []).map((r) => ({...r, provider: knownArt.provider})), false)
            : mapTrackList(resArt?.items || [], unwrapTrack);
          return json(res, 200, page(items, resArt?.totalNumberOfItems ?? resArt?.total ?? items.length, limit, offset));
        } catch (error) { return sendStrict(res, error); }
      }
      return json(res, 200, emptyPage(limit, offset));
    }
    const artistAlbums = /^\/artists\/([^/]+)\/albums$/.exec(p);
    if (artistAlbums) {
      return json(res, 200, emptyPage(limit, offset));
    }
    const artistOne = /^\/artists\/([^/]+)$/.exec(p);
    if (artistOne) {
      const key = decodeURIComponent(artistOne[1]);
      if (!virtualEntities.get(key) && feedEngine) {
        try {
          const warm = await runSection('artists', {wantKind: 'collections', limit: 100, offset: 0});
          if (warm?.kind === 'collections') warm.items.forEach((c) => registerVirtualEntity(c, 'artist'));
        } catch {}
      }
      const ve = virtualEntities.get(key);
      if (ve) return json(res, 200, registerVirtualEntity(ve, 'artist'));
      const knownArt = knownTidalArtists.get(key);
      if (knownArt) return json(res, 200, {id: safeInt31(key, 1), name: knownArt.name || '艺人', picture: null, type: 'MAIN', url: 'https://listen.tidal.com/artist/' + key});
      try { if (typeof catalog.artist === 'function') return json(res, 200, await catalog.artist(key)); } catch {}
      return json(res, 200, {id: key, name: '', picture: null});
    }

    if (p === '/favorites/tracks' || /^\/users\/[^/]+\/favorites\/tracks$/.test(p)) {
      if (!readOnly) {
        if (await dispatchWrite(req, res, p, q)) return;
        return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      }
      try {
        const sec = await runSection('liked', {wantKind: 'tracks'});
        if (sec) {
          const items = projectFeedTrackList(sec.items, true);
          return json(res, 200, {limit, offset, totalNumberOfItems: sec.total, items});
        }
      } catch (error) { return sendStrict(res, error); }
      const uid = gw.accountUid();
      if (!uid) return json(res, 401, {error: '未登录', code: 'login_required'});
      if (typeof catalog.likedTracks !== 'function') return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const result = await gw.cachedLikedWindow(uid, limit, offset, requestSignal(req, res));
        const mapped = mapTrackList(result.items, (entry) => ({created: '2024-01-01T00:00:00.000+0000', ...(entry?.item ? {type: 'track', cut: null} : {}), item: unwrapTrack(entry)}));
        return json(res, 200, {...result, totalNumberOfItems: adjustedTotal(result.items, mapped, result.totalNumberOfItems, offset), items: mapped});
      } catch (error) { return sendStrict(res, error); }
    }

    if (p === '/favorites/ids' || /^\/users\/[^/]+\/favorites\/ids$/.test(p)) {
      return json(res, 200, {TRACK: [], ALBUM: [], ARTIST: [], PLAYLIST: [], VIDEO: [], MIX: []});
    }
    async function extraVirtualPlaylists() {
      try {
        const sec = await runSection('playlists_extra', {wantKind: 'collections', limit: 50, offset: 0});
        if (!sec || sec.kind !== 'collections') return [];
        return sec.items.map((col) => registerVirtualPlaylist(col, 'playlists_extra'));
      } catch { return []; }
    }
    if (/^\/my-collection\/playlists\/folders(?:\/|$)/.test(p)) {
      if (!readOnly) {
        if (await dispatchWrite(req, res, p, q)) return;
        return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      }
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        const cursorRaw = q.get('cursor');
        const cursorOffset = cursorRaw != null && /^\d+$/.test(cursorRaw) ? Number(cursorRaw) : offset;
        const extras = cursorOffset === 0 ? await extraVirtualPlaylists() : [];
        const rows = await gw.cachedUserPlaylists(uid, limit, cursorOffset, requestSignal(req, res), {client: requestClient(req)});
        const ts = '2024-01-01T00:00:00.000Z';
        let latest = ts;
        const extraItems = extras.map((data) => ({id: data.uuid, trn: 'trn:playlist:' + data.uuid, itemType: 'PLAYLIST', addedAt: ts, lastModifiedAt: ts, name: data.title || '歌单', parent: null, data}));
        const items = [...extraItems, ...rows.items.map((row) => {
          const data = playlistBody(row, {ownedUserId: 1});
          const itemUpdated = row._orderedAt || latestIso(row.trackUpdatedAt, row.updatedAt) || ts;
          const itemAdded = row._orderedAt || row.createdAt || ts;
          if (itemUpdated > latest) latest = itemUpdated;
          return {id: data.uuid, trn: 'trn:playlist:' + data.uuid, itemType: 'PLAYLIST', addedAt: itemAdded, lastModifiedAt: itemUpdated, name: data.title || '歌单', parent: null, data};
        })];
        const total = definedTotal(rows.totalNumberOfItems, rows.total, rows.items.length) + (cursorOffset === 0 ? extraItems.length : 0);
        const nextCursor = Number.isFinite(total) && cursorOffset + rows.items.length < definedTotal(rows.totalNumberOfItems, rows.total, rows.items.length)
          ? String(cursorOffset + rows.items.length) : null;
        return json(res, 200, {lastModifiedAt: latest, limit, offset: cursorOffset, totalNumberOfItems: total, cursor: nextCursor, items});
      } catch (error) { return sendStrict(res, error); }
    }

    const userFav = /^\/users\/[^/]+\/favorites\/(albums|artists|videos|mixes|playlists)$/.exec(p);
    if (userFav) {
      if (userFav[1] === 'albums' || userFav[1] === 'artists') {
        try {
          const sec = await runSection(userFav[1], {wantKind: 'collections'});
          if (sec && sec.kind === 'collections') {
            const kind = userFav[1] === 'albums' ? 'album' : 'artist';
            const items = sec.items.map((col) => ({created: '2024-01-01T00:00:00.000+0000', item: registerVirtualEntity(col, kind)}));
            return json(res, 200, page(items, sec.total, limit, offset));
          }
        } catch (error) { return sendSecondarySectionError(res, safePath, error, emptyPage(limit, offset)); }
        return json(res, 200, emptyPage(limit, offset));
      }
      if (userFav[1] !== 'playlists') return json(res, 200, emptyPage(limit, offset));
      // rekordbox 的 My Collection 会同时拉取 /users/:id/playlists 和 /users/:id/favorites/playlists 再在本地去重合并；
      // 已由 /users/:id/playlists 完整返回全部歌单（含置顶与顺序），此处返回空页可免去一倍重复分页与解析耗时。
      if (requestClient(req) === 'rekordbox') return json(res, 200, emptyPage(limit, offset));
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        const r = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res), {client: requestClient(req)});
        return json(res, 200, {
          limit, offset,
          totalNumberOfItems: definedTotal(r.totalNumberOfItems, r.total, r.items.length),
          items: r.items.map((row) => {
            const pl = playlistBody(row, {ownedUserId: 1});
            return {created: pl.created, type: 'PLAYLIST', cut: null, item: pl};
          }),
        });
      } catch (error) { return sendStrict(res, error); }
    }
    const bareFav = /^\/favorites\/(albums|playlists|artists|videos|mixes)$/.exec(p);
    if (bareFav) {
      if (bareFav[1] === 'albums' || bareFav[1] === 'artists') {
        try {
          const sec = await runSection(bareFav[1], {wantKind: 'collections'});
          if (sec && sec.kind === 'collections') {
            const kind = bareFav[1] === 'albums' ? 'album' : 'artist';
            const items = sec.items.map((col) => ({created: '2024-01-01T00:00:00.000+0000', item: registerVirtualEntity(col, kind)}));
            return json(res, 200, page(items, sec.total, limit, offset));
          }
        } catch (error) { return sendSecondarySectionError(res, safePath, error, emptyPage(limit, offset)); }
      }
      return json(res, 200, emptyPage(limit, offset));
    }

    if ((p === '/search' || /^\/search\//.test(p)) && !readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
    if (p === '/search' && q.get('types')) {
      try {
        const wanted = String(q.get('types')).toUpperCase().split(',').map((s) => s.trim()).filter(Boolean);
        const out = {artists: emptyPage(limit, offset), albums: emptyPage(limit, offset), tracks: emptyPage(limit, offset), playlists: emptyPage(limit, offset), videos: emptyPage(limit, offset)};
        const searchQ = new URLSearchParams({query: q.get('query') || '', limit: String(limit), offset: String(offset)});
        if (wanted.includes('TRACKS')) {
          const t = await gw.cachedRead('search', '', limit, offset, 'tracks:' + (q.get('query') || ''), () => catalog.search('/search/tracks', searchQ), requestSignal(req, res));
          const mapped = mapTrackList(t.items, trackBody);
          out.tracks = {...t, totalNumberOfItems: adjustedTotal(t.items, mapped, t.totalNumberOfItems, offset), items: mapped};
        }
        if (wanted.includes('PLAYLISTS')) {
          const pl = await gw.cachedRead('search', '', limit, offset, 'playlists:' + (q.get('query') || ''), () => catalog.search('/search/playlists', searchQ), requestSignal(req, res));
          out.playlists = {...pl, items: pl.items.map(playlistBody)};
        }
        return json(res, 200, out);
      } catch (error) { return sendStrict(res, error); }
    }

    const searchMatch = /^\/search(\/tracks|\/playlists|\/albums|\/artists|\/videos)?$/.exec(p);
    if (searchMatch) {
      const kind = (searchMatch[1] || '').slice(1) || 'tracks';
      if (kind === 'albums' || kind === 'artists' || kind === 'videos') return json(res, 200, emptyPage(limit, offset));
      try {
        const result = await gw.cachedRead('search', '', limit, offset, kind + ':' + (q.get('query') || q.get('q') || ''), () => catalog.search(kind === 'playlists' ? '/search/playlists' : '/search/tracks', q), requestSignal(req, res));
        if (kind === 'tracks') {
          const mapped = mapTrackList(result.items, trackBody);
          return json(res, 200, {...result, totalNumberOfItems: adjustedTotal(result.items, mapped, result.totalNumberOfItems, offset), items: mapped});
        }
        if (kind === 'playlists') return json(res, 200, {...result, items: result.items.map(playlistBody)});
        return json(res, 200, result);
      } catch (error) { return sendStrict(res, error); }
    }

    if (!readOnly && await dispatchWrite(req, res, p, q)) return;

    if (/^\/users\/[^/]+\/playlistsAndFavoritePlaylists$/.test(p)) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        const extras = offset === 0 ? await extraVirtualPlaylists() : [];
        const rows = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res), {client: requestClient(req)});
        const extraWrapped = extras.map((pl) => ({type: 'USER_FAVORITE', created: pl.created, playlist: pl}));
        const wrapped = [...extraWrapped, ...rows.items.map((row) => {
          const pl = playlistBody(row, {ownedUserId: 1});
          const isFav = row.favorited === true && row.owned !== true;
          return {
            type: isFav ? 'USER_FAVORITE' : 'USER_CREATED',
            created: pl.created,
            playlist: pl,
          };
        })];
        const baseTotal = definedTotal(rows.totalNumberOfItems, rows.total, rows.items.length);
        return json(res, 200, pagePreservingNull(wrapped, baseTotal !== null ? baseTotal + (offset === 0 ? extraWrapped.length : 0) : null, limit, offset));
      } catch (error) { return sendStrict(res, error); }
    }
    if (p === '/playlists' || /^\/users\/[^/]+\/playlists$/.test(p)) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        const extras = offset === 0 ? await extraVirtualPlaylists() : [];
        const rows = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res), {client: requestClient(req)});
        const mapped = [...extras, ...rows.items.map((row) => playlistBody(row, {ownedUserId: 1}))];
        const baseTotal = definedTotal(rows.totalNumberOfItems, rows.total, rows.items.length);
        return json(res, 200, pagePreservingNull(mapped, baseTotal !== null ? baseTotal + (offset === 0 ? extras.length : 0) : null, limit, offset));
      } catch (error) { return sendStrict(res, error); }
    }

    const meLibrary = /^\/me\/library\/(songs|albums|artists|playlists|recently-added)$/.exec(p);
    if (meLibrary) {
      const kind = meLibrary[1];
      const wrap = (item, type, createdAt) => ({type, cut: null, addedAt: createdAt || '2024-01-01T00:00:00.000+0000', item});
      try {
        if (kind === 'songs' || kind === 'recently-added') {
          const sec = await runSection(kind === 'songs' ? 'liked' : 'history', {wantKind: 'tracks'});
          if (sec) {
            const items = projectFeedTrackList(sec.items, false).map((t) => wrap(t, 'track'));
            return json(res, 200, {limit, offset, totalNumberOfItems: sec.total, items});
          }
        }
        if (kind === 'albums' || kind === 'artists') {
          const sec = await runSection(kind, {wantKind: 'collections'});
          if (sec && sec.kind === 'collections') {
            const entKind = kind === 'albums' ? 'album' : 'artist';
            const items = sec.items.map((col) => wrap(registerVirtualEntity(col, entKind), entKind.toUpperCase()));
            return json(res, 200, {limit, offset, totalNumberOfItems: sec.total, items});
          }
        }
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        if (kind === 'songs' || kind === 'recently-added') {
          const r = await gw.cachedLikedWindow(uid, limit, offset, requestSignal(req, res));
          const mapped = mapTrackList(r.items, (row) => wrap(unwrapTrack(row), 'track', row?.created));
          return json(res, 200, {limit, offset, totalNumberOfItems: adjustedTotal(r.items, mapped, r.totalNumberOfItems, offset), items: mapped});
        }
        if (kind === 'playlists') {
          const extras = offset === 0 ? await extraVirtualPlaylists() : [];
          const r = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res), {client: requestClient(req)});
          const items = [...extras.map((pl) => wrap(pl, 'PLAYLIST')), ...r.items.map((row) => wrap(playlistBody(row, {ownedUserId: 1}), 'PLAYLIST'))];
          return json(res, 200, {limit, offset, totalNumberOfItems: (r.totalNumberOfItems ?? r.items.length) + (offset === 0 ? extras.length : 0), items});
        }
        return json(res, 200, emptyPage(limit, offset));
      } catch (error) { return sendStrict(res, error); }
    }

    const list = /^\/playlists\/([^/]+)(\/items|\/tracks)?$/.exec(p);
    if (list) {
      const id = decodeURIComponent(list[1]), sub = list[2] || '';
      const editorialIdx = EDITORIAL_UUIDS.indexOf(id.toLowerCase());
      if (editorialIdx >= 0 && feedEngine) {
        try {
          const featSec = await runSection('featured', {wantKind: 'collections', limit: EDITORIAL_UUIDS.length, offset: 0});
          if (featSec && featSec.kind === 'collections' && featSec.items.length > 0) {
            if (editorialIdx >= featSec.items.length) {
              return json(res, 404, {status: 404, subStatus: 2001, userMessage: 'Playlist not found'});
            }
            const col = featSec.items[editorialIdx];
            if (sub) {
              const hit = feedEngine.resolveRoute(requestClient(req), 'one', 'featured', {primaryProvider: primary});
              const resFeed = await feedEngine.readVirtualCollectionTracks(col.id, {
                client: requestClient(req), slot: 'one', primaryProvider: primary,
                matchProvider: hit?.route?.matchProvider || primary, limit, offset, signal: requestSignal(req, res),
              });
              const items = projectFeedTrackList(resFeed?.items || [], sub !== '/tracks');
              return json(res, 200, page(items, resFeed?.total ?? items.length, limit, offset));
            }
            return json(res, 200, playlistBody({
              uuid: id.toLowerCase(), title: col.title,
              numberOfTracks: Number(col.trackCount) > 0 ? Number(col.trackCount) : 50,
              description: col.description || '',
              image: col.cover ? 'n2_' + Buffer.from(col.cover, 'utf8').toString('hex') : null,
              type: 'EDITORIAL', readonly: true, owned: false, editable: false, deletable: false,
              creator: {id: 2, name: col.provider || 'bridge'},
            }));
          }
        } catch (error) { return sendStrict(res, error); }
      }
      const vpl = virtualPlaylists.get(id.toLowerCase()) || (id.startsWith('vf:') ? {id, uuid: id, title: '自定义歌单', section: 'playlists_extra'} : null);
      if (vpl && feedEngine) {
        try {
          if (sub) {
            const hit = feedEngine.resolveRoute(requestClient(req), 'one', vpl.section || 'featured');
            const resFeed = await feedEngine.readVirtualCollectionTracks(vpl.id, {
              client: requestClient(req), slot: 'one', primaryProvider: primary,
              matchProvider: hit?.route?.matchProvider || primary,
              limit, offset, signal: requestSignal(req, res),
            });
            const items = projectFeedTrackList(resFeed?.items || [], sub !== '/tracks');
            return json(res, 200, page(items, resFeed?.total ?? items.length, limit, offset));
          }
          return json(res, 200, registerVirtualPlaylist(vpl, vpl.section || 'featured'));
        } catch (error) { return sendStrict(res, error); }
      }
      const placeholder = {uuid: 'chart', title: '热门', numberOfTracks: 0, description: '', duration: 0, image: null, type: 'PLAYLIST', publicPlaylist: true, url: '', creator: {id: 1, name: primary}};
      if (id === 'chart') {
        if (strictCatalog) return json(res, 200, sub ? emptyPage(limit, offset) : placeholder);
        if (sub) {
          if (offset > 0 || !chartId) return json(res, 200, emptyPage(limit, offset));
          const items = await catalog.playlistTracks(chartId, {limit, offset: 0});
          const mapped = mapTrackList(items.items, sub === '/tracks' ? unwrapTrack : wrapTrack);
          return json(res, 200, {...items, totalNumberOfItems: adjustedTotal(items.items, mapped, items.totalNumberOfItems, 0), items: mapped});
        }
        if (!chartId) return json(res, 200, placeholder);
        try { return json(res, 200, playlistBody(await catalog.playlist(chartId))); } catch { return json(res, 200, placeholder); }
      }
      if (UUID_RE.test(id)) {
        const mapped = resolveEditorialId(id, curatedIdsOf(primary));
        if (!mapped) return json(res, 404, {status: 404, subStatus: 2001, userMessage: 'Playlist not found'});
        const catalogId = primary + ':' + mapped;
        if (sub) {
          const items = await gw.cachedPlaylistWindow(catalogId, limit, offset, requestSignal(req, res), {fallbackQuery: sub});
          const mapped = mapTrackList(items.items, sub === '/tracks' ? unwrapTrack : wrapTrack);
          return json(res, 200, {...items, totalNumberOfItems: adjustedTotal(items.items, mapped, items.totalNumberOfItems, offset), items: mapped});
        }
        try {
          const meta = await gw.cachedRead('playlist', catalogId, 1, 0, 'meta', () => catalog.playlist(catalogId), requestSignal(req, res));
          return json(res, 200, playlistBody(meta));
        } catch {
          return json(res, 404, {status: 404, subStatus: 2001, userMessage: 'Playlist not found'});
        }
      }
      if (strictCatalog && !gw.accountUid()) return json(res, 401, {error: '未登录', code: 'login_required'});
      try {
        const hashTag = (val) => crypto.createHash('sha1').update(String(val)).digest('hex').slice(0, 12);
        if (sub) {
          const items = await gw.cachedPlaylistWindow(id, limit, offset, requestSignal(req, res), {fallbackQuery: sub});
          const mapped = mapTrackList(items.items, sub === '/tracks' ? unwrapTrack : wrapTrack);
          const total = adjustedTotal(items.items, mapped, items.totalNumberOfItems ?? items.total, offset);
          const idsSig = mapped.slice(0, 8).map((e) => e?.item?.id ?? e?.id ?? '').join(',') + '|' + mapped.slice(-4).map((e) => e?.item?.id ?? e?.id ?? '').join(',');
          res.setHeader('ETag', '"djb-' + hashTag((total ?? mapped.length) + ':' + offset + ':' + idsSig + ':' + unavailablePolicy.get().mode) + '"');
          return json(res, 200, {...items, totalNumberOfItems: total, items: mapped});
        }
        const meta = await gw.cachedRead('playlist', id, 1, 0, 'meta', () => gw.runWithPlaylistOwner(id, () => catalog.playlist(id)), requestSignal(req, res));
        const pl = playlistBody(meta, {ownedUserId: 1});
        res.setHeader('ETag', '"djb-' + hashTag([pl.title, pl.numberOfTracks, pl.lastUpdated, meta?.revision || ''].join('|')) + '"');
        return json(res, 200, pl);
      } catch (error) { return sendStrict(res, error); }
    }

    const radioMatch = /^\/tracks\/([^/]+)\/(radio|recommendations)$/.exec(p);
    if (radioMatch) {
      try {
        let seedTrack = null;
        try {
          const ref = resolveAnyTrackRef(decodeURIComponent(radioMatch[1]));
          const {rawRow} = await fetchTrackForRef(ref);
          if (rawRow) seedTrack = {...rawRow, id: String(ref.rawId), rawId: String(ref.rawId), provider: ref.provider};
        } catch {}
        const wrapRadio = (item) => (radioMatch[2] === 'recommendations'
          ? {track: item, type: 'track'}
          : {item, type: 'track', cut: null, source: 'radio'});
        const sec = await runSection('radio', {seedTrack, wantKind: 'tracks'});
        if (sec) {
          const items = projectFeedTrackList(sec.items, false).map(wrapRadio);
          return json(res, 200, {limit, offset, totalNumberOfItems: sec.total, items});
        }
        const r = chartId ? await catalog.playlistTracks(chartId, {limit, offset}) : emptyPage(limit, offset);
        const mapped = mapTrackList(r.items, (e) => wrapRadio(unwrapTrack(e)));
        return json(res, 200, {limit, offset, totalNumberOfItems: adjustedTotal(r.items, mapped, r.totalNumberOfItems, offset), items: mapped});
      } catch { return json(res, 200, emptyPage(limit, offset)); }
    }
    if (/^\/users\/[^/]+\/favorites\/playlists\/[^/]+$/.test(p)) {
      return json(res, 200, {uuid: decodeURIComponent(p.split('/').pop()), title: '', numberOfTracks: 0});
    }
    const single = /^\/playlists\/([^/]+)\/items\/([^/]+)$/.exec(p);
    if (single) {
      try {
        const entry = (await catalog.playlistTracks(decodeURIComponent(single[1]), {limit: 1, offset: 0})).items[0];
        return json(res, 200, {item: unwrapTrack(entry), type: 'track', cut: null});
      } catch { return json(res, 200, {item: null, type: 'track', cut: null}); }
    }

    if (p === '/tracks' && q.get('ids')) {
      const items = [];
      for (const tid of String(q.get('ids')).split(',').map((s) => s.trim()).filter(Boolean)) {
        try {
          const ref = resolveAnyTrackRef(tid);
          const {projected} = await fetchTrackForRef(ref);
          const next = applyEntryPolicy(projected, {allowHide: false});
          if (next) {
            const body = trackBody(next);
            rememberTrackArtists(projected, body, ref.provider);
            items.push(body);
          }
        } catch {}
      }
      return json(res, 200, page(items, items.length, limit, offset));
    }
    const detail = /^\/tracks\/([^/]+)$/.exec(p);
    if (detail) {
      try {
        const tid = decodeURIComponent(detail[1]);
        const ref = resolveAnyTrackRef(tid);
        const {projected} = await fetchTrackForRef(ref);
        const body = trackBody(applyEntryPolicy(projected, {allowHide: false}));
        rememberTrackArtists(projected, body, ref.provider);
        return json(res, 200, body);
      } catch (error) { return sendStrict(res, error); }
    }

    const info = /^\/tracks\/([^/]+)\/playbackinfo(?:postpaywall)?$/.exec(p);
    if (info) {
      const id = decodeURIComponent(info[1]), quality = requestedQuality(req);
      const level = sourceLevel(quality, req);
      const ref = resolveAnyTrackRef(id);
      let item, track;
      try {
        const trackPromise = Promise.resolve().then(() => fetchTrackForRef(ref, {forPlayback: true}).then((r) => r.projected));
        trackPromise.catch(() => {});
        const [prepared, rawTrack] = await Promise.all([
          preparePlayback(req, id, quality, level, {trackPromise}),
          trackPromise,
        ]);
        item = prepared;
        track = trackBody(rawTrack);
      } catch (error) { return sendStrict(res, error); }
      rememberPlan(req, id, quality);
      streamSources.set(streamKey(id, level, ref.provider), item);
      if (streamSources.size > 128) streamSources.delete(streamSources.keys().next().value);
      return json(res, 200, {
        trackId: track.id, audioQuality: item.declared, audioMode: 'STEREO', audioModes: ['STEREO'],
        manifestMimeType: 'application/vnd.tidal.bts', manifest: manifestFor(id, item.container), assetPresentation: 'FULL',
      });
    }

    const stream = /^\/stream\/(?:p\/[^/]+\/)?([^/]+)$/.exec(p);
    if (stream) {
      const name = decodeURIComponent(stream[1]);
      const ext = /\.(m4a|mp4|flac|mp3)$/i.exec(name);
      return serveStream(req, res, ext ? name.slice(0, ext.index) : name, requestedQuality(req), ext?.[1].toLowerCase());
    }

    const image = /^\/images\/(n[12]_.+?)(?:\/\d+x\d+\.[a-z0-9]+|\/)?$/i.exec(p) || /^\/images\/([^/]+)\//.exec(p);
    if (image) return proxyCover(res, image[1], () => json(res, 404, {error: 'no image'}));

    if (/(^|\.)(rekordbox\.com|pioneerdj\.com)$/i.test(String(req.headers.host || ''))) {
      if (/text\/html/.test(req.headers.accept || '')) {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
        return res.end('<!doctype html><meta charset="utf-8"><title>local</title><p>local</p>');
      }
      return json(res, 200, {status: 'success', code: 0, ok: true, data: {}});
    }
    if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
    return json(res, 200, emptyPage(limit, offset));
  }

  async function handler(req, res) {
    try {
      if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return json(res, 405, {error: '仅支持读取与歌单写操作'});
      await route(req, res);
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      const status = error.status || 502;
      log('[error] ' + status);
      json(res, status, {error: status === 502 ? '上游服务或媒体暂时不可用' : error.message});
    }
  }
  handler.prewarm = async () => {
    const uid = gw.accountUid();
    if (!uid) return false;
    await gw.cachedUserPlaylists(uid, 50, 0);
    return true;
  };
  return handler;
}

function createGatewayServer(options) {
  const server = https.createServer({key: fs.readFileSync(options.key), cert: fs.readFileSync(options.cert)}, createTidalGateway(options));
  server.on('tlsClientError', (error) => { if (process.env.TIDAL_GATEWAY_LOG) fs.appendFile(process.env.TIDAL_GATEWAY_LOG, 'tls ' + error.message + '\n', () => {}); });
  return server;
}

module.exports = {createTidalGateway, createGatewayServer, trackBody, playlistBody, pruneAudioCache};
