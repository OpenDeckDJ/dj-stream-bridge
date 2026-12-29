'use strict';

// SoundCloud 入口：把任意已加载音乐插件挂到 DJ 软件内置的 SoundCloud 通道（rekordbox / djay / Serato）。

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const nodePath = require('node:path');
const {withAudioFile, inspectAudio, isLc} = require('../../host/catalog/audio-file');
const {createEncoder} = require('./audio-source');
const {inspectMp3, stripMp3TagsBuffer} = require('../../host/catalog/mp3');
const {commitCatalogWrite, providerStatus} = require('../../host/catalog/write');
const {createAudioSettingsStore} = require('../../host/catalog/audio-settings');
const {createUnavailablePolicyStore, createUnavailableMatcher, applyUnavailablePolicy} = require('../../host/catalog/unavailable-policy');
const {createPlaybackDiagnostics} = require('./playback-diagnostics');
const {writeAacHls, inspectAac} = require('./aac-fmp4');
const shared = require('./shared');

const {sendJson: json, coverUrl, proxyCover, serveLocalFile, resolveFfmpeg,
  defaultUserCacheDir, ensureWritableCacheDir,
  readAudioCache, markAudioCache, requestSignal, readJsonBody, normalizeBridgeClient, clientFromOAuth,
  trackMeta, copyPlaylistMeta, resolvePrimaryProvider, createFileLogger,
  createLoginGate, maybeServeLoginGatePage, appLabelForRedirect, handoffPage, inspectTrackAvailability, createGatewayHelpers} = shared;

const LOCAL_TOKEN = 'dj-music-bridge-soundcloud';
const PARTNER_HOST = 'https://api-partners.soundcloud.com';
const GO_PLUS_FEATURES = [
  'go_plus', 'go+', 'go-plus', 'goplus', 'go', 'subscriber', 'subscribed',
  'high_tier', 'content_high_tier', 'dj_offline', 'soundcloud_go_plus', 'no_ads', 'ad_free',
  'offline', 'hls', 'hls_aac', 'hls_mp3', 'unlimited', 'premium',
];
const GO_PLUS_MAP = Object.fromEntries(GO_PLUS_FEATURES.map((name) => [name, true]));

function hashId(value) {
  let hash = 2166136261;
  for (const ch of String(value)) { hash ^= ch.codePointAt(0); hash = Math.imul(hash, 16777619) >>> 0; }
  return (hash & 0x7fffffff) || 1;
}

function parseRef(value) {
  const text = decodeURIComponent(String(value || ''));
  const m = /(?:soundcloud:)?(tracks|playlists|users)[:/](-?[0-9]+)/.exec(text);
  return m ? {kind: m[1], id: m[2]} : {kind: null, id: text};
}

function normalizeSignedId(value) {
  const s = String(value);
  const n = Number(s);
  return Number.isInteger(n) && n < 0 && n >= -2147483648 ? String(n >>> 0) : s;
}

const pageTotal = (page) => page?.totalNumberOfItems ?? page?.total;

function nextHref(url, limit, offset, total, count) {
  if (!count || !Number.isFinite(total) || total <= offset + count) return null;
  const params = new URLSearchParams(url.searchParams);
  params.set('limit', String(limit));
  params.set('offset', String(offset + limit));
  const originHost = /(^|\.)soundcloud\.com$/i.test(url.hostname || '') ? url.host : 'api.soundcloud.com';
  return 'https://' + originHost + url.pathname + '?' + params.toString();
}

function inspectMp3SampleRate(file) {
  return inspectMp3(fs.readFileSync(file))?.sampleRate ?? null;
}

// djay 在 HLS 边界可能重置解码器。整首保留为单段，通过 Range 定位。
function djayPlaylist(input, info = inspectMp3(input)) {
  if (!info) throw Object.assign(new Error('无法读取 MP3 音频帧'), {code: 'INCOMPLETE_AUDIO'});
  return ['#EXTM3U', '#EXT-X-VERSION:4', '#EXT-X-TARGETDURATION:' + Math.ceil(info.duration),
    '#EXT-X-MEDIA-SEQUENCE:0', '#EXTINF:' + info.duration.toFixed(3) + ',',
    '#EXT-X-BYTERANGE:' + (Buffer.isBuffer(input) ? input.length : input) + '@0', 'stream.mp3', '#EXT-X-ENDLIST', ''].join('\n');
}

function hasFfmpeg(bin) {
  const name = process.platform === 'win32' && !nodePath.extname(bin) ? bin + '.exe' : bin;
  const paths = nodePath.basename(name) === name
    ? (process.env.PATH || '').split(nodePath.delimiter).map(dir => nodePath.join(dir, name)) : [name];
  return paths.some(file => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      const stat = fs.statSync(file);
      return stat.isFile() && stat.size > 0;
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return false;
      throw error;
    }
  });
}

// 缓存命中还需检查初始化段和所有媒体区间是否完整、连续。
function completeHls(playlist, file, mediaName) {
  if (!fs.existsSync(playlist)) return false;
  const text = fs.readFileSync(playlist, 'utf8').replaceAll('segment/' + mediaName, 'media');
  const init = /^#EXT-X-MAP:URI="media",BYTERANGE="(\d+)@0"$/m.exec(text);
  if (!init || !text.startsWith('#EXTM3U') || !text.trimEnd().endsWith('#EXT-X-ENDLIST')) return false;
  let offset = Number(init[1]);
  for (const [, length, start] of text.matchAll(/^#EXT-X-BYTERANGE:(\d+)@(\d+)\r?\nmedia$/gm)) {
    if (Number(start) !== offset || !Number(length)) return false;
    offset += Number(length);
  }
  return offset > Number(init[1]) && offset === fs.statSync(file).size;
}

function createSoundCloudGateway({services, providerName, audioDir, log: logPath = process.env.SOUNDCLOUD_GATEWAY_LOG, spawnImpl} = {}) {
  const ffmpegBin = resolveFfmpeg();
  const primary = resolvePrimaryProvider(services, providerName);
  const {catalog, provider} = services.servicesFor(primary, true);
  const libraryCache = services.catalogCache || null;
  const gw = createGatewayHelpers({services, primary, catalog, libraryCache, logPath, cacheScope: 'sc'});
  const audioSettings = services.audioSettings || createAudioSettingsStore();
  const unavailablePolicy = services.unavailablePolicy || createUnavailablePolicyStore();
  const unavailableMatcher = services.unavailableMatcher || createUnavailableMatcher(unavailablePolicy);
  const loginGate = createLoginGate({services, provider: primary});

  function applyTrack(track, {allowHide = true} = {}) {
    if (!track || typeof track !== 'object') return track;
    const owner = typeof track.provider === 'string' && track.provider ? track.provider : primary;
    const matchState = unavailableMatcher.getCachedMatch(owner, String(track.id));
    return applyUnavailablePolicy(track, unavailablePolicy.get(), matchState, {allowHide});
  }

  function mapTracks(items, trackOpts = {}) {
    const out = [];
    for (const row of Array.isArray(items) ? items : []) {
      const next = applyTrack(row, {allowHide: true});
      if (next) out.push(trackBody(next, trackOpts));
    }
    return out;
  }
  const log = createFileLogger(logPath);
  const {record, observeFfmpeg} = createPlaybackDiagnostics(logPath, 'soundcloud');

  // O(1) 双向映射：按实体（track / playlist）独立分表并压在正 31 位整数区间（1..2147483647）防 Serato int32 溢出，
  // 持久化到 shared/state 目录，重启网关或重启电脑后历史歌单/曲目不会 404，且兼容反查历史无符号映射。
  const idStoreBase = audioDir || services.sharedDir || services.stateDir || null;
  const idStorePath = idStoreBase ? nodePath.join(idStoreBase, 'sc-ids-' + primary + '.json') : null;
  if (idStorePath) {
    try { fs.mkdirSync(nodePath.dirname(idStorePath), {recursive: true}); } catch {}
  }
  const maps = {
    track: {f: new Map(), r: new Map()},
    playlist: {f: new Map(), r: new Map()},
  };
  const legacyRev = new Map();
  if (idStorePath) {
    try {
      const saved = JSON.parse(fs.readFileSync(idStorePath, 'utf8'));
      const loadBucket = (obj, bucket) => {
        if (!obj || typeof obj !== 'object') return;
        for (const [raw, numeric] of Object.entries(obj)) {
          const val = Number(numeric);
          if (!raw || !Number.isFinite(val)) continue;
          if (val >= 1 && val <= 2147483647 && !bucket.r.has(String(val))) {
            bucket.f.set(String(raw), val);
            bucket.r.set(String(val), String(raw));
          } else {
            legacyRev.set(String(val), String(raw));
          }
        }
      };
      if (saved && saved.v === 2) {
        loadBucket(saved.tracks, maps.track);
        loadBucket(saved.playlists, maps.playlist);
        if (saved.legacy && typeof saved.legacy === 'object') {
          for (const [k, v] of Object.entries(saved.legacy)) legacyRev.set(String(k), String(v));
        }
      } else if (saved && typeof saved === 'object') {
        for (const [raw, numeric] of Object.entries(saved)) {
          const val = Number(numeric);
          if (!raw || !Number.isFinite(val)) continue;
          legacyRev.set(String(val), String(raw));
        }
      }
    } catch (error) { if (error.code !== 'ENOENT') log('[ids] 载入失败'); }
  }
  let idSaveTimer = null, idWriteBusy = false, idWriteDirty = false;
  function buildIdStoreJson() {
    return JSON.stringify({
      v: 2,
      tracks: Object.fromEntries(maps.track.f),
      playlists: Object.fromEntries(maps.playlist.f),
      ...(legacyRev.size ? {legacy: Object.fromEntries(legacyRev)} : {}),
    });
  }
  async function flushIdStoreAsync() {
    if (!idStorePath) return;
    if (idWriteBusy) { idWriteDirty = true; return; }
    idWriteBusy = true;
    idWriteDirty = false;
    try {
      const dir = nodePath.dirname(idStorePath);
      if (!fs.existsSync(dir)) return;
      const tmp = idStorePath + '.' + process.pid + '.tmp';
      await fs.promises.writeFile(tmp, buildIdStoreJson(), {mode: 0o644});
      await fs.promises.rename(tmp, idStorePath);
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        try { const owner = await fs.promises.stat(dir); await fs.promises.chown(idStorePath, owner.uid, owner.gid); } catch {}
      }
    } catch {
      log('[ids] 保存失败');
    } finally {
      idWriteBusy = false;
      if (idWriteDirty) {
        idWriteDirty = false;
        persistIds();
      }
    }
  }
  function writeIdStoreNow() {
    if (!idStorePath) return;
    if (idSaveTimer) { clearTimeout(idSaveTimer); idSaveTimer = null; }
    flushIdStoreAsync().catch(() => {});
  }
  function persistIds() {
    if (!idStorePath || idSaveTimer) return;
    const delayMs = maps.track.f.size + maps.playlist.f.size >= 500 ? 1200 : 120;
    idSaveTimer = setTimeout(() => {
      idSaveTimer = null;
      flushIdStoreAsync().catch(() => {});
    }, delayMs);
    idSaveTimer.unref?.();
  }

  function encodeScopedRaw(raw, ownerProvider = primary) {
    const s = String(raw);
    if (!ownerProvider || ownerProvider === primary || s.startsWith('vf:') || s.startsWith('p:')) return s;
    return 'p:' + ownerProvider + ':' + s;
  }

  function decodeScopedRaw(scoped) {
    const s = String(scoped || '');
    if (s.startsWith('vf:')) return {isVirtual: true, virtualId: s, provider: primary, rawId: s, isForeign: false};
    if (s.startsWith('p:')) {
      const idx = s.indexOf(':', 2);
      if (idx > 2 && idx < s.length - 1) {
        const owner = s.slice(2, idx);
        return {isVirtual: false, provider: owner, rawId: s.slice(idx + 1), isForeign: owner !== primary};
      }
    }
    return {isVirtual: false, provider: primary, rawId: s, isForeign: false};
  }

  function numericId(raw, kind = 'track', ownerProvider = primary) {
    const bucket = kind === 'playlist' ? maps.playlist : maps.track;
    const key = encodeScopedRaw(raw, ownerProvider), known = bucket.f.get(key);
    if (known) return known;
    let candidate = hashId(kind + ':' + key);
    while (bucket.r.has(String(candidate))) candidate = ((candidate + 1) & 0x7fffffff) || 1;
    bucket.f.set(key, candidate);
    bucket.r.set(String(candidate), key);
    persistIds();
    return candidate;
  }
  function lookupRawId(numeric, kind = 'track') {
    const rawKey = String(numeric), norm = normalizeSignedId(rawKey);
    const primaryBucket = kind === 'playlist' ? maps.playlist : maps.track;
    const otherBucket = kind === 'playlist' ? maps.track : maps.playlist;
    for (const map of [primaryBucket.r, legacyRev, otherBucket.r]) {
      if (map.has(rawKey)) return map.get(rawKey);
      if (norm !== rawKey && map.has(norm)) return map.get(norm);
    }
    return undefined;
  }
  const rawId = (numeric, kind = 'track') => lookupRawId(numeric, kind) ?? normalizeSignedId(numeric);
  const resolveScoped = (numeric, kind = 'track') => decodeScopedRaw(rawId(numeric, kind));

  const foreignHelpers = new Map();
  function targetForProvider(ownerProvider) {
    const name = ownerProvider && ownerProvider !== primary ? ownerProvider : primary;
    if (name === primary) return {providerName: primary, provider, catalog, gw};
    if (!foreignHelpers.has(name)) {
      const svc = services.servicesFor(name, true);
      const helper = createGatewayHelpers({services, primary: name, catalog: svc.catalog, libraryCache, logPath, cacheScope: 'sc-' + name});
      foreignHelpers.set(name, {providerName: name, provider: svc.provider, catalog: svc.catalog, gw: helper});
    }
    return foreignHelpers.get(name);
  }

  const virtualCollectionMeta = new Map();
  const demoPlaylistCache = new Map();
  const knownScArtists = new Map();
  const rbFreeSlots = new Map();
  function rememberVirtualMeta(numeric, col) {
    if (virtualCollectionMeta.size >= 512) virtualCollectionMeta.delete(virtualCollectionMeta.keys().next().value);
    virtualCollectionMeta.set(String(numeric), col);
  }
  function rememberScArtist(artistId, rec) {
    const key = String(artistId);
    if (!key) return;
    if (knownScArtists.size >= 2048 && !knownScArtists.has(key)) {
      knownScArtists.delete(knownScArtists.keys().next().value);
    }
    knownScArtists.set(key, rec);
  }
  function resolveClientTrack(value) {
    const id = String(parseRef(value).id), hit = lookupRawId(id, 'track');
    if (hit !== undefined) return hit;
    if (/^-?\d+$/.test(id)) throw Object.assign(new Error('未知曲目'), {status: 404, code: 'not_found'});
    return id;
  }

  const uidOf = () => gw.accountUid() || '1';
  const safeInt31User = (uid) => {
    const s = String(uid || '');
    if (/^[1-9]\d{0,9}$/.test(s)) {
      const n = Number(s);
      if (n > 0 && n <= 2147483647) return n;
    }
    return hashId('user:' + (s || '1'));
  };
  const transcodingOf = (numeric, duration, mode) => (mode === 'hls'
    ? {url: PARTNER_HOST + '/media/' + numeric + '/hls?__p=' + encodeURIComponent(primary), preset: 'aac_160k', duration, snipped: false, format: {protocol: 'hls', mime_type: 'audio/mp4'}}
    : {url: PARTNER_HOST + '/media/' + numeric + '/progressive?__p=' + encodeURIComponent(primary), preset: 'mp3_128k', duration, snipped: false, format: {protocol: 'progressive', mime_type: 'audio/mpeg'}});

  function artworkUrl(rawCover) {
    const resolved = coverUrl(rawCover);
    // 经本桥 HTTPS 反代并带 -large.jpg 后缀，规避 ATS / image/jpg 并兼容 djay/rekordbox/Serato 的 -t500x500 改写。
    return resolved ? PARTNER_HOST + '/images/n2_' + Buffer.from(resolved, 'utf8').toString('hex') + '-large.jpg' : null;
  }

  function trackBody(track, {crossdj = false} = {}) {
    const owner = typeof track.provider === 'string' && track.provider ? track.provider : primary;
    const numeric = numericId(String(track.id), 'track', owner);
    const duration = Number(track.durationMs ?? track.duration ?? 0);
    const hls = PARTNER_HOST + '/v2/tracks/' + numeric + '/p/' + encodeURIComponent(primary) + '/hls.m3u8';
    const urn = 'soundcloud:tracks:' + numeric;
    const artistName = track.artists?.[0]?.name || 'bridge';
    const rawArtId = track.artists?.[0]?.id != null ? String(track.artists[0].id).trim() : '';
    const hasArtId = rawArtId !== '' && rawArtId !== '0';
    const artistId = hashId('artist:' + (hasArtId ? rawArtId : artistName));
    rememberScArtist(artistId, {
      rawArtistId: hasArtId ? rawArtId : '',
      name: artistName,
      provider: owner,
    });
    const meta = trackMeta(track);
    const hlsTc = transcodingOf(numeric, duration, 'hls');
    return {
      id: numeric, uid: String(numeric), kind: 'track', urn, title: track.title,
      duration, full_duration: duration, created_at: '2020-01-01T00:00:00Z', display_date: '2020-01-01T00:00:00Z',
      user: {id: artistId, kind: 'user', urn: 'soundcloud:users:' + artistId, username: artistName, permalink_url: 'https://soundcloud.com/bridge'},
      artists: (Array.isArray(track.artists) ? track.artists : []).map((a) => ({id: a?.id != null ? String(a.id) : null, name: a?.name ? String(a.name) : ''})),
      ...meta, release_year: meta.year,
      key_signature: typeof track.keySignature === 'string' ? track.keySignature : '',
      artwork_url: artworkUrl(track.album?.cover),
      waveform_url: PARTNER_HOST + '/v2/tracks/' + numeric + '/waveform',
      genre: track.album?.title || '', tag_list: '', hls_hq: hls, hls_sq: hls,
      // Cross DJ 通过匹配 https://api.soundcloud.com/tracks/<id>/stream（无 /v2）来调用 /play 并拿到带 .mp3 后缀的直链。
      stream_url: crossdj
        ? 'https://api.soundcloud.com/tracks/' + numeric + '/stream'
        : 'https://api.soundcloud.com/v2/tracks/' + numeric + '/stream',
      media_href: PARTNER_HOST + '/tracks/' + urn + '/play',
      policy: meta.availability === 'unavailable' ? 'BLOCK' : 'ALLOW', access: meta.availability === 'unavailable' ? 'blocked' : (meta.availability === 'preview' ? 'preview' : 'playable'),
      monetization_model: 'SUB_HIGH_TIER', track_authorization: 'local',
      transcoding: hlsTc, media: {transcoding: hlsTc, transcodings: [hlsTc, transcodingOf(numeric, duration, 'progressive')]},
      streamable: meta.availability !== 'unavailable', downloadable: false, embeddable_by: 'all',
      license: 'all-rights-reserved', permalink_url: 'https://soundcloud.com/bridge/tracks/' + numeric,
    };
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

  function playlistBody(row, tracks, {fixedNumeric, sharing, omitTracks = false, crossdj = false, isAlbum = false} = {}) {
    const numeric = fixedNumeric ?? numericId(String(row.id), 'playlist');
    const meUid = String(uidOf());
    const meId = safeInt31User(meUid);
    const account = gw.currentAccount() || {};
    const isOwned = row.readonly ? false : (row.owned === true || (row.owned !== false && !row.favorited && (row.creator?.id == null || String(row.creator.id) === meUid)));
    const creatorId = isOwned ? meId : hashId('creator:' + (row.creator?.id || row.creator?.name || 'unknown'));
    const creatorName = row.creator?.name || (isOwned ? (account.nickname || account.nick || account.name || '本地桥') : '本地桥');
    const mapped = Array.isArray(tracks) ? mapTracks(tracks, {crossdj}) : [];
    const hiddenDelta = Array.isArray(tracks) ? tracks.length - mapped.length : 0;
    const rawCount = row.trackCount ?? mapped.length;
    const effectiveCount = hiddenDelta > 0 && Array.isArray(tracks) && tracks.length >= rawCount ? mapped.length : rawCount;
    const createdAt = row._orderedAt || row.createdAt || '2020-01-01T00:00:00Z';
    const lastModified = row._orderedAt || latestIso(row.trackUpdatedAt, row.updatedAt) || createdAt;
    const urn = 'soundcloud:playlists:' + numeric;
    const shareMode = (sharing || row.sharing) === 'private' ? 'private' : 'public';
    const albumMode = isAlbum || row.isAlbum === true;
    const body = {
      id: numeric, kind: 'playlist', urn,
      uri: PARTNER_HOST + '/playlists/' + urn,
      tracks_uri: PARTNER_HOST + '/playlists/' + urn + '/tracks',
      user_id: creatorId,
      title: row.title, description: row.description || '',
      track_count: effectiveCount,
      duration: mapped.reduce((sum, item) => sum + Number(item.duration || 0), 0),
      is_album: albumMode, playlist_type: albumMode ? 'album' : 'playlist', set_type: albumMode ? 'album' : 'playlist',
      sharing: shareMode, public: shareMode !== 'private', secret_token: null,
      artwork_url: artworkUrl(row.cover),
      created_at: createdAt, display_date: createdAt, last_modified: lastModified,
      permalink_url: 'https://soundcloud.com/local/sets/' + numeric,
      user: {id: creatorId, kind: 'user', urn: 'soundcloud:users:' + creatorId, username: creatorName, permalink_url: 'https://soundcloud.com/' + creatorId},
    };
    if (!omitTracks) body.tracks = mapped;
    return copyPlaylistMeta(body, row);
  }

  const jobs = new Map(), published = new Map();
  const fallbackCacheBase = defaultUserCacheDir('dj-bridge-hls');
  const cacheBase = audioDir || fallbackCacheBase;
  const hlsRoot = nodePath.join(cacheBase, 'hls-fmp4', primary);
  const mp3Root = nodePath.join(cacheBase, 'sc-mp3', primary);
  const progRoot = nodePath.join(cacheBase, 'sc-prog', primary);
  const encode = createEncoder(ffmpegBin, observeFfmpeg, spawnImpl);

  function ensureCacheDir(dir, format, fallbackSub) {
    const fallbackDir = fallbackSub ? nodePath.join(fallbackCacheBase, ...fallbackSub) : null;
    try { return ensureWritableCacheDir(dir, fallbackDir); }
    catch (error) { record('cache_write', 'failed', {format, error}); throw error; }
  }

  async function prepareHls(audio, dir, encoder, djay = false) {
    const started = Date.now();
    const native = audio.format === 'm4a' && isLc(audio);
    const suffix = djay ? '-djay' : native ? '-aac' : '';
    const mediaName = 'stream' + suffix + '.m4s';
    const playlist = nodePath.join(dir, 'index' + suffix + '.m3u8');
    const file = nodePath.join(dir, mediaName);
    const cached = readAudioCache(file, audio.fingerprint);
    const hit = cached && (!djay || cached.audio) && completeHls(playlist, file, mediaName);
    record('cache_read', hit ? 'hit' : 'miss', {started, format: 'hls'});
    if (hit) return {playlist, mediaName, file, ...cached.audio};
    if (!encoder && !native) throw Object.assign(new Error('此音源需要 FFmpeg'), {code: 'UNSUPPORTED_TYPE'});
    const tmpPl = playlist + '.part', tmpSeg = file.replace(/\.m4s$/, '.part.m4s');
    const intermediate = audio.file + '.m4a';
    let writing = false;
    try {
      let aac;
      if (native) {
        try {
          aac = await writeAacHls(audio.file, tmpSeg, 'segment/' + mediaName);
          record('remux', 'ok', {started, format: 'aac', bitrate: aac.bitrate, sampleRate: aac.sampleRate});
        } catch (error) {
          if (!encoder || error.code !== 'UNSUPPORTED_TYPE') throw error;
        }
      }
      if (!aac) {
        // 先写带精确编辑列表的 M4A，再按实际采样位置分段，避免把编码器延迟算入曲长。
        await encode(audio, 'hls', intermediate);
        aac = await writeAacHls(intermediate, tmpSeg, 'segment/' + mediaName);
      }
      writing = true;
      fs.writeFileSync(tmpPl, aac.manifest, {mode: 0o600});
      if (!completeHls(tmpPl, tmpSeg, mediaName)) {
        throw Object.assign(new Error('HLS 清单与音频长度不符'), {code: 'INCOMPLETE_AUDIO'});
      }
      fs.renameSync(tmpSeg, file);
      fs.renameSync(tmpPl, playlist);
      const output = {bitrate: aac.bitrate, sampleRate: aac.sampleRate, duration: aac.duration};
      markAudioCache(file, audio.fingerprint, output);
      record('cache_write', 'ok', {started, format: 'hls'});
      return {playlist, mediaName, file, ...output};
    } catch (error) {
      if (writing) record('cache_write', 'failed', {started, format: 'hls', error});
      else if (native) record('remux', 'failed', {started, format: 'aac', error});
      throw error;
    } finally {
      fs.rmSync(intermediate, {force: true});
      fs.rmSync(tmpPl, {force: true});
      fs.rmSync(tmpSeg, {force: true});
    }
  }

  async function prepareMp3(audio, dir, id) {
    const started = Date.now();
    const file = nodePath.join(dir, String(id) + '.mp3');
    const direct = audio.format === 'mp3' && audio.sampleRate === 44100;
    const hit = readAudioCache(file, audio.fingerprint);
    record('cache_read', hit ? 'hit' : 'miss', {started, format: 'mp3', sampleRate: audio.sampleRate});
    const temp = file + '.part';
    try {
      if (!hit && !direct) await encode(audio, 'mp3', temp);
      const input = hit ? file : direct ? audio.file : temp;
      const output = direct ? audio : await inspectAudio(input);
      if (output.format !== 'mp3' || output.sampleRate !== 44100) {
        throw Object.assign(new Error('MP3 缓存格式无效'), {code: 'INCOMPLETE_AUDIO'});
      }
      const bytes = fs.statSync(input).size;
      if (!hit) {
        fs.renameSync(input, file);
        markAudioCache(file, audio.fingerprint);
        record('cache_write', 'ok', {started, audio: output, bytes});
      }
      return {file, mediaName: 'stream.mp3', bytes, bitrate: output.bitrate, sampleRate: output.sampleRate, duration: output.duration,
        playlist: djayPlaylist(bytes, output)};
    } finally { fs.rmSync(temp, {force: true}); }
  }

  function hasMp3Tags(file) {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      if (size < 3) return false;
      const head = Buffer.alloc(3);
      fs.readSync(fd, head, 0, 3, 0);
      if (head.toString('latin1') === 'ID3') return true;
      if (size >= 128) {
        const tail = Buffer.alloc(3);
        fs.readSync(fd, tail, 0, 3, size - 128);
        if (tail.toString('latin1') === 'TAG') return true;
      }
      return false;
    } finally { fs.closeSync(fd); }
  }

  function stripMp3TagsRaw(srcFile, dstFile) {
    const buf = fs.readFileSync(srcFile);
    let start = 0;
    if (buf.length >= 10 && buf.toString('latin1', 0, 3) === 'ID3') {
      const footer = buf[3] === 4 && (buf[5] & 0x10) ? 10 : 0;
      start = 10 + footer + (((buf[6] & 127) << 21) | ((buf[7] & 127) << 14) | ((buf[8] & 127) << 7) | (buf[9] & 127));
    }
    let end = buf.length;
    if (end - start >= 128 && buf.toString('latin1', end - 128, end - 125) === 'TAG') end -= 128;
    fs.writeFileSync(dstFile, buf.subarray(start, end), {mode: 0o600});
  }

  async function prepareProgressive(audio, dir, id, encoderAvailable) {
    const started = Date.now();
    const file = nodePath.join(dir, String(id) + '.mp3');
    // 带 clean-mp3-v1 版本前缀，确保旧版遗留的含 ID3v2 标签缓存自动失效并重建为纯净无标签 MP3。
    const cacheFingerprint = 'clean-mp3-v1:' + audio.fingerprint;
    const hit = readAudioCache(file, cacheFingerprint);
    record('cache_read', hit ? 'hit' : 'miss', {started, format: 'mp3', sampleRate: audio.sampleRate});
    const hasTags = !hit && audio.format === 'mp3' && hasMp3Tags(audio.file);
    const direct = audio.format === 'mp3' && !hasTags;
    const temp = file + '.part';
    try {
      let strippedAudio = null;
      if (!hit && !direct) {
        if (audio.format === 'mp3') {
          // 优先纯 JS 原地剥离 ID3v2/ID3v1 并校验帧完整性，零重编码且免拉起 FFmpeg 子进程；仅异常帧再回退 mp3-copy。
          const stripped = stripMp3TagsBuffer(fs.readFileSync(audio.file));
          if (stripped) {
            fs.writeFileSync(temp, stripped.buffer, {mode: 0o600});
            strippedAudio = stripped.audio;
          } else if (encoderAvailable) {
            await encode(audio, 'mp3-copy', temp);
          } else {
            stripMp3TagsRaw(audio.file, temp);
          }
        } else {
          await encode(audio, 'mp3', temp);
        }
      }
      const input = hit ? file : direct ? audio.file : temp;
      const output = direct ? audio : (strippedAudio || await inspectAudio(input));
      if (output.format !== 'mp3') {
        throw Object.assign(new Error('MP3 缓存格式无效'), {code: 'INCOMPLETE_AUDIO'});
      }
      const bytes = fs.statSync(input).size;
      if (!hit) {
        try { fs.renameSync(input, file); }
        catch (err) {
          if (!shared.isPermissionError(err)) throw err;
          fs.rmSync(file, {force: true});
          fs.rmSync(file + '.json', {force: true});
          fs.renameSync(input, file);
        }
        markAudioCache(file, cacheFingerprint, {bytes, bitrate: output.bitrate, sampleRate: output.sampleRate, duration: output.duration});
        record('cache_write', 'ok', {started, audio: output, bytes});
      }
      return {file, mediaName: 'stream.mp3', mimeType: 'audio/mpeg', bytes, bitrate: output.bitrate, sampleRate: output.sampleRate, duration: output.duration, fingerprint: cacheFingerprint};
    } finally { fs.rmSync(temp, {force: true}); }
  }

  const mediaKey = (id, opts, kind, owner = primary) => {
    const t = targetForProvider(owner);
    return t.providerName + ':' + t.gw.playbackCacheScope(opts.level, opts.allowLow) + ':' + kind + ':' + id;
  };
  function currentMedia(key) {
    const item = published.get(key);
    if (!item || !readAudioCache(item.file, item.fingerprint)) return null;
    return item;
  }

  // 同一次装载依次经过 play、media、清单/流，客户端也可能跳过其中一步。
  // 再次从同一入口装载时重新取源，保留并发读取共享同一份媒体的行为。
  async function prepareMedia(id, opts, kind, stage = 'playlist', prechecked = null, owner = primary) {
    const t = targetForProvider(owner);
    const key = mediaKey(id, opts, kind, t.providerName);
    if (jobs.has(key)) {
      const result = await jobs.get(key);
      if (stage === 'playlist' || stage === 'stream' || result.stage === 'play') result.stage = stage;
      return result;
    }
    const warm = published.get(key);
    const progressive = kind === 'progressive';
    const follow = progressive
      ? ((stage === 'stream' && Date.now() - (warm?.at || 0) < 180000) || (stage === 'play' && warm?.stage === 'play' && Date.now() - warm.at < 3000))
      : ((stage === 'media' && warm?.stage === 'play') ||
        (stage === 'playlist' && (warm?.stage === 'play' || warm?.stage === 'media')));
    if (follow && (progressive || Date.now() - warm.at < 30000) && currentMedia(key)) {
      warm.stage = stage;
      return warm;
    }
    published.delete(key);
    const scope = t.gw.playbackCacheScope(opts.level, opts.allowLow);
    const hls = kind === 'hls';
    const tHlsRoot = nodePath.join(cacheBase, 'hls-fmp4', t.providerName);
    const tMp3Root = nodePath.join(cacheBase, 'sc-mp3', t.providerName);
    const tProgRoot = nodePath.join(cacheBase, 'sc-prog', t.providerName);
    const rawDir = hls ? nodePath.join(tHlsRoot, scope, String(id))
      : progressive ? nodePath.join(tProgRoot, scope)
        : nodePath.join(tMp3Root, scope);
    const dir = ensureCacheDir(rawDir, progressive ? 'mp3' : kind, hls
      ? ['hls-fmp4', t.providerName, scope, String(id)]
      : progressive ? ['sc-prog', t.providerName, scope] : ['sc-mp3', t.providerName, scope]);
    const encoder = Boolean(spawnImpl) || hasFfmpeg(ffmpegBin);
    const preferAac = hls && !encoder && t.provider.supportsAac === true;
    const prepare = async audio => {
      if (progressive) {
        const result = await prepareProgressive(audio, dir, id, encoder);
        return {...result, fingerprint: result.fingerprint || audio.fingerprint};
      }
      const useHls = hls || audio.codec === 'aac';
      const outputDir = useHls && !hls
        ? ensureCacheDir(nodePath.join(tHlsRoot, scope, String(id)), 'hls', ['hls-fmp4', t.providerName, scope, String(id)])
        : dir;
      const result = useHls ? await prepareHls(audio, outputDir, encoder, !hls) : await prepareMp3(audio, dir, id);
      return {...result, fingerprint: audio.fingerprint};
    };
    const job = (async () => {
      let result;
      try {
        result = await withScSource(id, preferAac ? {...opts, preferAac: true} : opts, dir, prepare, prechecked, t.providerName);
      } catch (error) {
        if (!preferAac || !['PLAYBACK_LOW_BITRATE', 'UNSUPPORTED_TYPE'].includes(error.code)
          || !fs.existsSync(nodePath.join(dir, 'stream.m4s.json'))) throw error;
        // 常规音源也须通过本次授权、实测码率及内容匹配，才可复用旧转码。
        result = await withScSource(id, opts, dir, prepare, prechecked, t.providerName);
        record('cache_fallback', 'hit', {format: 'hls'});
      }
      if (scope !== t.gw.playbackCacheScope(opts.level, opts.allowLow)) {
        throw Object.assign(new Error('播放账号已变更'), {status: 403, code: 'PLAYBACK_UNAVAILABLE'});
      }
      result.stage = stage;
      result.at = Date.now();
      if (published.size >= 128) published.delete(published.keys().next().value);
      published.set(key, result);
      return result;
    })();
    jobs.set(key, job);
    try { return await job; } finally { jobs.delete(key); }
  }

  function userBody() {
    const uid = uidOf(), meId = safeInt31User(uid), account = gw.currentAccount() || {};
    const name = account.nickname || account.nick || account.name || ('bridge-' + primary);
    const product = {id: 'go-plus', name: 'SoundCloud Go+'};
    return {
      id: meId, kind: 'user', urn: 'soundcloud:users:' + meId, username: name, permalink: name,
      permalink_url: 'https://soundcloud.com/' + meId, full_name: name, first_name: name, last_name: '',
      country: 'CN', country_code: 'CN', avatar_url: '', description: '', likes_count: 0,
      created_at: '2020-01-01T00:00:00Z', last_modified: '2020-01-01T00:00:00Z',
      verified: true, primary_email_confirmed: true, plan: 'go_plus',
      subscription: {plan: 'go_plus', tier: 'high', product}, subscriptions: [{product}],
      entitlements: {go_plus: true, content_high_tier: true, dj_offline: true},
      badges: {pro: false, pro_unlimited: false, creator_mid_tier: false, verified: true, go_plus: true},
      features: {go_plus: true, content_high_tier: true, dj_offline: true},
    };
  }

  function featuresBody() {
    const uid = uidOf();
    return {
      id: Number(uid) || 1, kind: 'userFeatures', urn: 'soundcloud:users:' + uid,
      features: {...GO_PLUS_MAP}, feature_list: [...GO_PLUS_FEATURES],
      go_plus: true, hls: true, content_high_tier: true, dj_offline: true, offline: true,
      tier: 'go_plus', plan: 'go_plus', high_tier: true, monetization_model: 'SUB_HIGH_TIER',
      entitlements: {go_plus: true, content_high_tier: true, dj_offline: true},
      subscription: {plan: 'go_plus', tier: 'high', product: {id: 'go-plus', name: 'SoundCloud Go+'}},
    };
  }

  const sendFailure = (res, error) => {
    const m = providerStatus(error);
    return json(res, m.status, {error: m.error, code: m.code});
  };
  async function checkPlayable(raw, {withTrack = false, owner = primary} = {}) {
    const t = targetForProvider(owner);
    const checked = await inspectTrackAvailability(t.catalog, raw, (fn) => t.gw.runWithPlaybackAccount(fn));
    const policy = unavailablePolicy.get();
    const cachedMatch = unavailableMatcher.getCachedMatch(t.providerName, String(raw));
    const blocked = checked.state === 'preview'
      || (checked.state === 'unavailable' && (!policy.autoMatch || cachedMatch === null));
    if (blocked) {
      const opts = playbackOpts(t.providerName);
      for (const kind of ['djay', 'hls', 'progressive']) published.delete(mediaKey(raw, opts, kind, t.providerName));
      record('source', 'failed', {code: 'PLAYBACK_UNAVAILABLE', httpStatus: 403});
    }
    return withTrack ? {blocked, track: checked.track ? {...checked.track, provider: t.providerName} : null, state: checked.state} : blocked;
  }

  // SoundCloud 协议最高输出 256k AAC (HLS fMP4) 或 320k MP3，无 FLAC 档位；
  // 全局选无损时优先取 exhigh（320k MP3），避免先拉 40MB+ FLAC 再压 AAC/MP3 拖慢或超时，不可用时再回落无损。
  const playbackOpts = (owner = primary) => {
    const t = targetForProvider(owner);
    const q = audioSettings.get().quality;
    return {authenticated: Boolean(t.gw.playbackAccount() || t.gw.accountUid()), level: q === 'lossless' ? 'exhigh' : q, allowLow: audioSettings.allowLow()};
  };
  async function withScSource(raw, opts, dir, use, prechecked = null, owner = primary) {
    const t = targetForProvider(owner);
    const policy = unavailablePolicy.get();
    const checked = prechecked && prechecked.state
      ? prechecked
      : (policy.autoMatch
        ? await inspectTrackAvailability(t.catalog, raw, (fn) => t.gw.runWithPlaybackAccount(fn))
        : {state: 'ok', track: null});
    async function resolve(options, allowAutoMatch = false) {
      const started = Date.now();
      let source;
      try {
        const resolveOriginal = () => t.gw.runWithPlaybackAccount(() => t.provider.resolvePlayback(raw, options));
        source = (allowAutoMatch || checked.state === 'unavailable')
          ? await unavailableMatcher.resolveWithFallback({
            provider: t.provider, providerName: t.providerName, rawId: raw,
            origTrack: checked.track, opts: options,
            run: (fn) => t.gw.runWithPlaybackAccount(fn),
            skipOriginal: checked.state === 'unavailable',
            resolveOriginal,
          })
          : await resolveOriginal();
      } catch (error) {
        record(error.code === 'PLAYBACK_LOW_BITRATE' ? 'bitrate' : 'source', 'failed',
          {started, quality: options.level, allowLow: options.allowLow, error});
        throw error;
      }
      return withAudioFile(source, {...options, dir, record, inspectAac}, use);
    }
    const canFallbackLossless = !opts.preferAac && opts.level === 'exhigh' && audioSettings.get().quality === 'lossless';
    try {
      return await resolve(opts, !canFallbackLossless);
    } catch (error) {
      if (canFallbackLossless
        && (error.code === 'PLAYBACK_LOW_BITRATE' || error.code === 'NOT_FOUND' || (error.code === 'PLAYBACK_UNAVAILABLE' && !error.status))) {
        return resolve({...opts, level: 'lossless'}, true);
      }
      throw error;
    }
  }

  const requestClient = req => {
    if (req._bridgeClient) return req._bridgeClient;
    const ua = String(req.headers?.['user-agent'] || '');
    if (/rekordbox/i.test(ua)) return 'rekordbox';
    if (/serato/i.test(ua)) return 'serato';
    if (/djay/i.test(ua)) return 'djay';
    if (/virtualdj/i.test(ua)) return 'virtualdj';
    if (/cross\s*dj/i.test(ua)) return 'crossdj';
    return null;
  };
  const djayClient = req => requestClient(req) === 'djay';
  const seratoClient = req => requestClient(req) === 'serato';
  const crossdjClient = req => requestClient(req) === 'crossdj';
  const djayPath = item => item.mediaName === 'stream.mp3' ? '/djay.m3u8' : '/djay.aac.m3u8';

  async function serveStream(req, res, numeric, forceMp3 = false) {
    const scoped = resolveScoped(numeric, 'track');
    const raw = scoped.rawId, owner = scoped.provider, opts = playbackOpts(owner);
    const t = targetForProvider(owner);
    if (await checkPlayable(raw, {owner})) return json(res, 403, {error: '曲目不可播放', code: 'playback_unavailable'});
    const isDjay = djayClient(req);
    if (forceMp3) {
      const cached = currentMedia(mediaKey(raw, opts, 'djay', owner));
      if (cached?.mediaName === 'stream.mp3' && (req.headers.range || req.method === 'HEAD' || cached.firstRead)) {
        cached.firstRead = false;
        if (!req.headers.range) record('cache_read', 'hit', {format: 'mp3', bytes: cached.bytes, sampleRate: cached.sampleRate});
        return serveLocalFile(req, res, cached.file, 'audio/mpeg');
      }
      if (!isDjay) {
        try {
          const item = await prepareMedia(raw, opts, 'progressive', 'stream', null, owner);
          return serveLocalFile(req, res, item.file, item.mimeType || 'audio/mpeg');
        } catch (error) {
          return sendFailure(res, error);
        }
      }
    }
    const scope = t.gw.playbackCacheScope(opts.level, opts.allowLow);
    const tMp3Root = nodePath.join(cacheBase, 'sc-mp3', owner);
    const dir = ensureCacheDir(nodePath.join(tMp3Root, scope), 'mp3', ['sc-mp3', owner, scope]);
    return withScSource(raw, opts, dir, async audio => {
      if (forceMp3 && (audio.format !== 'mp3' || (isDjay && audio.sampleRate !== 44100))) {
        const result = await prepareMp3(audio, dir, raw);
        return serveLocalFile(req, res, result.file, 'audio/mpeg');
      }
      return serveLocalFile(req, res, audio.file, audio.mimeType);
    }, null, owner);
  }

  function extractTrackRefs(value) {
    if (value == null) return [];
    if (typeof value === 'number' && Number.isFinite(value)) return [String(value)];
    if (typeof value === 'string') return value.split(',').map((s) => s.trim()).filter(Boolean);
    if (!Array.isArray(value)) {
      if (typeof value === 'object') {
        const ref = value.track_urn ?? value.trackUrn ?? value.urn ?? value.id ?? value.track_id ?? value.trackId ?? value.track?.urn ?? value.track?.id;
        return ref != null && String(ref).trim() ? [String(ref).trim()] : [];
      }
      return [];
    }
    const out = [];
    for (const item of value) {
      if (item == null) continue;
      if (typeof item === 'object') {
        const ref = item.track_urn ?? item.trackUrn ?? item.urn ?? item.id ?? item.track_id ?? item.trackId ?? item.track?.urn ?? item.track?.id;
        if (ref != null && String(ref).trim()) out.push(String(ref).trim());
      } else if (String(item).trim()) {
        out.push(String(item).trim());
      }
    }
    return out;
  }

  function collectWriteTrackRefs(pathParam, body, plBody, q) {
    const out = [];
    const seen = new Set();
    const pushAll = (val) => {
      for (const ref of extractTrackRefs(val)) {
        if (ref && !seen.has(ref)) { seen.add(ref); out.push(ref); }
      }
    };
    if (pathParam) pushAll(decodeURIComponent(pathParam));
    for (const candidate of [
      body.track_ids, body.trackIds, body.track_urns, body.trackUrns, body.urns, body.ids,
      body.tracks, body.items, body.track_urn, body.trackUrn, body.track_id, body.trackId,
      body.urn, body.id, body.track,
      plBody.tracks, plBody.track_urns, plBody.trackUrns, plBody.track_ids, plBody.trackIds,
      plBody.urns, plBody.items, plBody.track,
    ]) pushAll(candidate);
    for (const [k, v] of Object.entries(body || {})) {
      if (/(?:^tracks|^track_ids|^track_urns|\[tracks\])(?:\[\])?(?:\[(?:urn|id)\])?$/i.test(k)) pushAll(v);
    }
    if (q) {
      for (const key of ['track_ids', 'trackIds', 'track_urns', 'trackUrns', 'urns', 'ids', 'track_urn', 'trackUrn', 'track_id', 'trackId', 'urn', 'id']) {
        for (const val of q.getAll(key)) pushAll(val);
      }
    }
    return out;
  }

  async function dispatchLibraryWrite(req, res, p, q) {
    if (req.method === 'GET' || req.method === 'HEAD') return false;
    const createPath = p === '/playlists' || p === '/me/playlists' || p === '/users/me/playlists' || /^\/users\/[^/]+\/playlists$/.test(p);
    const playlistOne = /^\/playlists\/([^/]+)$/.exec(p);
    const playlistTracks = /^\/playlists\/([^/]+)\/tracks(?:\/([^/]+))?$/.exec(p);
    const likeTrack = /^\/(?:(?:me|users\/[^/]+)\/)?likes\/tracks\/([^/]+)$/.exec(p);
    const likePlaylist = /\/(?:likes|favorites)\/playlists(?:\/|$)/.test(p);
    const library = /^\/me\/library/.test(p) || p === '/collections' || /^\/experiences\//.test(p);
    if (!createPath && !playlistOne && !playlistTracks && !likeTrack && !likePlaylist && !library) return false;
    let bodyKeys = '';
    const opLabel = createPath ? 'create-playlist' : playlistTracks ? 'playlist-tracks' : playlistOne ? 'playlist' : likeTrack ? 'like-track' : 'library';
    try {
      await gw.requireWriter();
      const body = await readJsonBody(req, {formFallback: true});
      bodyKeys = Object.keys(body || {}).slice(0, 8).join(',');
      const plBody = body.playlist && typeof body.playlist === 'object' ? body.playlist : body;
      const base = {
        provider, cache: libraryCache, catalog, providerName: primary,
        accountRevision: gw.accountRevision(), resolveTrackId: resolveClientTrack, log,
        broadcastSync: () => services?.syncCatalog?.({broadcast: true, clearLocal: false}),
      };
      const run = (work) => gw.runWithAccount(work, true);
      const runForPlaylist = (id, work) => gw.runWithPlaylistOwner(id, work, true);
      const loadUpdatedPlaylist = async (id, fallbackMeta = {}) => {
        let meta = fallbackMeta, items = [];
        try {
          const [m, pg] = await Promise.all([
            runForPlaylist(id, () => catalog.playlist(id)),
            runForPlaylist(id, () => catalog.playlistTracks(id, {limit: 500, offset: 0})),
          ]);
          if (m) meta = m;
          items = pg?.items || [];
        } catch {}
        return {meta, items};
      };
      if (likePlaylist || (library && !createPath)) { await run(() => commitCatalogWrite({...base, op: 'favoritePlaylist'})); return json(res, 200, {status: 'ok'}), true; }
      if (likeTrack) {
        const rawRef = decodeURIComponent(likeTrack[1]);
        if (decodeScopedRaw(resolveClientTrack(rawRef)).isForeign) {
          return json(res, 403, {error: '跨平台曲目暂不支持写入当前云端曲库', code: 'cross_provider_write_unsupported'}), true;
        }
        await run(() => commitCatalogWrite({...base, op: 'like', trackId: rawRef, liked: req.method !== 'DELETE'}));
        return json(res, 200, {status: 'ok'}), true;
      }
      if (createPath && req.method === 'POST') {
        const title = plBody.title ?? plBody.name ?? body.title ?? body.name ?? body['playlist[title]'] ?? body['playlist[name]'] ?? q?.get('title') ?? q?.get('name');
        const sharing = plBody.sharing ?? body.sharing ?? body['playlist[sharing]'] ?? q?.get('sharing');
        const initialRefs = collectWriteTrackRefs(null, body, plBody, q);
        if (initialRefs.some((ref) => decodeScopedRaw(resolveClientTrack(ref)).isForeign)) {
          return json(res, 403, {error: '跨平台曲目暂不支持写入当前云端歌单', code: 'cross_provider_write_unsupported'}), true;
        }
        const created = await run(() => commitCatalogWrite({...base, op: 'create', name: title}));
        if (initialRefs.length) {
          await run(() => commitCatalogWrite({...base, op: 'add', playlistId: String(created.id), trackIds: initialRefs}));
        }
        gw.onLibraryMutated?.();
        numericId(String(created.id), 'playlist');
        writeIdStoreNow();
        let tracks = [];
        try { tracks = (await run(() => catalog.playlistTracks(String(created.id), {limit: 500, offset: 0})))?.items || []; } catch {}
        const nowIso = new Date().toISOString();
        log('[sc-write] POST create-playlist status=201');
        // djay 的 ARCSoundCloudResponseSerializer 对 /playlists 响应若看到 tracks 键会按曲目数组解析导致新建歌单被丢弃；
        // 因此对 djay 或空歌单省略 tracks 字段，确保新建后立即插入左侧歌单列表。
        return json(res, 201, playlistBody({
          ...created, owned: true, editable: true, deletable: true,
          createdAt: created.createdAt || nowIso, updatedAt: created.updatedAt || nowIso,
          trackCount: tracks.length || created.trackCount || 0,
        }, tracks, {sharing, omitTracks: djayClient(req) || tracks.length === 0})), true;
      }
      if (playlistOne && (req.method === 'PUT' || req.method === 'PATCH')) {
        const scopedPl = resolveScoped(parseRef(playlistOne[1]).id, 'playlist');
        if (scopedPl.isVirtual || scopedPl.isForeign) return json(res, 403, {error: '自定义虚拟歌单不支持修改', code: 'readonly_collection'}), true;
        const id = scopedPl.rawId;
        const newTitle = plBody.title ?? plBody.name ?? body.title ?? body.name ?? body['playlist[title]'] ?? body['playlist[name]'] ?? q?.get('title') ?? q?.get('name');
        const rawTracksField = plBody.tracks !== undefined ? plBody.tracks
          : body.tracks !== undefined ? body.tracks
            : plBody.track_urns !== undefined ? plBody.track_urns
              : body.track_urns !== undefined ? body.track_urns
                : plBody.track_ids !== undefined ? plBody.track_ids
                  : body.track_ids;
        const hasTracks = Array.isArray(rawTracksField);
        let updated = null;
        if (newTitle != null && String(newTitle).trim()) {
          updated = await runForPlaylist(id, () => commitCatalogWrite({...base, op: 'update', playlistId: id, name: String(newTitle)}));
        }
        if (hasTracks) {
          const curPage = await runForPlaylist(id, () => catalog.playlistTracks(id, {limit: 500, offset: 0}));
          const curRaw = (curPage?.items || []).map((t) => String(t.id));
          const curSet = new Set(curRaw);
          const wantedRefs = extractTrackRefs(rawTracksField);
          const wantedRaw = [];
          const wantedSet = new Set();
          for (const ref of wantedRefs) {
            const r = resolveClientTrack(ref);
            if (decodeScopedRaw(r).isForeign) {
              return json(res, 403, {error: '跨平台曲目暂不支持写入当前云端歌单', code: 'cross_provider_write_unsupported'}), true;
            }
            if (!wantedSet.has(r)) { wantedSet.add(r); wantedRaw.push(r); }
          }
          const toAdd = wantedRaw.filter((r) => !curSet.has(r));
          const toRemove = curRaw.filter((r) => !wantedSet.has(r));
          if (toAdd.length) {
            await runForPlaylist(id, () => commitCatalogWrite({...base, op: 'add', playlistId: id, trackIds: toAdd.map((r) => String(numericId(r, 'track')))}));
          }
          for (const r of toRemove) {
            await runForPlaylist(id, () => commitCatalogWrite({...base, op: 'remove', playlistId: id, trackId: String(numericId(r, 'track'))}));
          }
        }
        if (!updated && !hasTracks) {
          updated = await runForPlaylist(id, () => commitCatalogWrite({...base, op: 'update', playlistId: id, name: newTitle}));
        }
        gw.onLibraryMutated?.();
        const {meta, items} = await loadUpdatedPlaylist(id, updated || {id, title: newTitle || ''});
        log('[sc-write] ' + req.method + ' playlist status=200');
        return json(res, 200, playlistBody(meta, items)), true;
      }
      if (playlistOne && req.method === 'DELETE') {
        const scopedPl = resolveScoped(parseRef(playlistOne[1]).id, 'playlist');
        if (scopedPl.isVirtual || scopedPl.isForeign) return json(res, 403, {error: '自定义虚拟歌单不支持删除', code: 'readonly_collection'}), true;
        const id = scopedPl.rawId;
        await runForPlaylist(id, () => commitCatalogWrite({...base, op: 'delete', playlistId: id}));
        gw.onLibraryMutated?.();
        log('[sc-write] DELETE playlist status=200');
        return json(res, 200, {id, deleted: true}), true;
      }
      if (playlistTracks && (req.method === 'POST' || req.method === 'PUT')) {
        const scopedPl = resolveScoped(parseRef(playlistTracks[1]).id, 'playlist');
        if (scopedPl.isVirtual || scopedPl.isForeign) return json(res, 403, {error: '自定义虚拟歌单不支持添加曲目', code: 'readonly_collection'}), true;
        const id = scopedPl.rawId;
        const list = collectWriteTrackRefs(playlistTracks[2], body, plBody, q);
        if (list.some((ref) => decodeScopedRaw(resolveClientTrack(ref)).isForeign)) {
          return json(res, 403, {error: '跨平台曲目暂不支持写入当前云端歌单', code: 'cross_provider_write_unsupported'}), true;
        }
        const r = await runForPlaylist(id, () => commitCatalogWrite({...base, op: 'add', playlistId: id, trackIds: list}));
        gw.onLibraryMutated?.();
        const {meta, items} = await loadUpdatedPlaylist(id, {id, title: '歌单', owned: true, editable: true, deletable: true});
        log('[sc-write] ' + req.method + ' playlist-tracks status=200 added=' + list.length);
        return json(res, 200, {...playlistBody(meta, items), changed: Number.isFinite(r.added) ? r.added : list.length}), true;
      }
      if (playlistTracks && req.method === 'DELETE') {
        const scopedPl = resolveScoped(parseRef(playlistTracks[1]).id, 'playlist');
        if (scopedPl.isVirtual || scopedPl.isForeign) return json(res, 403, {error: '自定义虚拟歌单不支持移除曲目', code: 'readonly_collection'}), true;
        const id = scopedPl.rawId;
        const list = collectWriteTrackRefs(playlistTracks[2], body, plBody, q);
        if (!list.length) return json(res, 400, {error: '缺少要移除的曲目', code: 'invalid_argument'}), true;
        let changed = 0;
        for (const ref of list) {
          const r = await runForPlaylist(id, () => commitCatalogWrite({...base, op: 'remove', playlistId: id, trackId: String(parseRef(ref).id)}));
          if (Number.isFinite(r?.removed)) changed += r.removed;
        }
        gw.onLibraryMutated?.();
        const {meta, items} = await loadUpdatedPlaylist(id, {id, title: '歌单', owned: true, editable: true, deletable: true});
        log('[sc-write] DELETE playlist-tracks status=200 removed=' + changed);
        return json(res, 200, {...playlistBody(meta, items), changed: changed || list.length}), true;
      }
      return json(res, 405, {error: '不支持该请求方法', code: 'method_not_allowed'}), true;
    } catch (error) {
      const m = providerStatus(error);
      log('[sc-write] ' + req.method + ' ' + opLabel + ' status=' + m.status + ' code=' + m.code + (bodyKeys ? ' keys=' + bodyKeys : ''));
      return sendFailure(res, error), true;
    }
  }

  function sanitizeScLogPath(pathname) {
    const parts = String(pathname || '/').split('/').filter(Boolean).slice(0, 6);
    return '/' + parts.map((seg, idx) => {
      if (idx === 0 && /^v\d+$/i.test(seg)) return seg;
      if (/^(tracks|playlists|users|me|me\.json|oauth2?|token|authorize|connect|features|feature_flags|capabilities|licenses|subscriptions|mypage|media|hls|progressive|play|beacons|search|catalog|experiences|home|library|liked_songs|genres|collections|recommendations|pinned|recent|played|recently-played|likes|uploads|trending|music|images|p|stream|stream\.mp3|hls\.m3u8|djay\.m3u8|djay\.aac\.m3u8|stream\.m4s|stream-aac\.m4s|stream-djay\.m4s|segment|waveform|resolve\.json|__version|__login)$/i.test(seg)) return seg;
      return '*';
    }).join('/');
  }

  async function route(req, res, url) {
    const p = url.pathname;
    const path = p.replace(/^\/v2(?=\/)/, '').replace(/\/+$/, '') || '/';
    const q = url.searchParams;
    const limit = Number(q.get('limit') || 25), offset = Number(q.get('offset') || 0);
    const readOnly = req.method === 'GET' || req.method === 'HEAD';
    const logPathTag = sanitizeScLogPath(p);
    const startedAt = Date.now();
    const clientTag = req._bridgeClient || '-';
    const rangeTag = req.headers.range ? ' range=' + String(req.headers.range).slice(0, 32) : '';
    log('[sc] ' + req.method + ' ' + logPathTag + ' client=' + clientTag + rangeTag);
    const trackDetail = /\/(play|stream(?:\.mp3)?|hls\.m3u8|djay(?:\.aac)?\.m3u8|stream(?:-[a-z]+)?\.m4s|authorize|connect|oauth2?\/token|playlists|tracks)$/.test(path);
    if (typeof res.once === 'function') {
      res.once('finish', () => {
        if (trackDetail || res.statusCode >= 400) {
          log('[sc-res] ' + req.method + ' ' + logPathTag + ' status=' + res.statusCode + ' ' + (Date.now() - startedAt) + 'ms client=' + clientTag);
        }
      });
    }

    if (await dispatchLibraryWrite(req, res, path, q)) return;
    if (loginGate && p.startsWith('/__login')) {
      const next = q.get('next') || ('/authorize' + url.search);
      if (await loginGate.handle(req, res, url, next)) return;
    }
    if (path === '/__version') return json(res, 200, {pid: process.pid, provider: primary});
    if (/\/(authorize|connect)$/.test(path)) {
      if (await maybeServeLoginGatePage(loginGate, req, res, path + url.search)) return;
      const redirect = q.get('redirect_uri') || q.get('redirect') || 'djay-app://soundcloud-oauth-callback';
      const state = q.get('state') || '', client = normalizeBridgeClient(req._bridgeClient);
      const code = client ? LOCAL_TOKEN + '.' + client : LOCAL_TOKEN;
      const target = redirect + (redirect.includes('?') ? '&' : '?') + 'code=' + code + (state ? '&state=' + encodeURIComponent(state) : '');
      if (/^https?:\/\/auth\.mixvibes\.com\/soundcloud(?:\/|$|\?)/i.test(redirect)) {
        // Cross DJ 使用 ASWebAuthenticationSession + auth.mixvibes.com 中转页；直接 302 到其 URL Scheme，免外网依赖且一步完成授权。
        let directTarget = null;
        if (state) {
          try {
            const appId = (new URLSearchParams(state).get('applicationID') || '').trim();
            if (/^[a-z][a-z0-9.+_-]*$/i.test(appId)) {
              directTarget = appId + '://auth/soundcloud/?code=' + encodeURIComponent(code) + '&serviceName=SoundCloudGo';
            }
          } catch {}
        }
        res.writeHead(302, {Location: directTarget || target, 'Cache-Control': 'no-store'});
        return res.end();
      }
      const ua = String(req.headers['user-agent'] || '');
      const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/|$)/i.test(redirect);
      if (/text\/html/.test(req.headers.accept || '') && !/djay/i.test(ua) && !isLoopback) {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
        return res.end(handoffPage(target, appLabelForRedirect(redirect)));
      }
      res.writeHead(302, {Location: target, 'Cache-Control': 'no-store'});
      return res.end();
    }
    if (/\/oauth2?\/token$/.test(path)) {
      const body = await readJsonBody(req, {formFallback: true});
      const client = clientFromOAuth(req, body), uid = Number(uidOf()) || 1;
      return json(res, 200, {
        access_token: client ? LOCAL_TOKEN + '.' + client : LOCAL_TOKEN,
        refresh_token: client ? LOCAL_TOKEN + '-refresh.' + client : LOCAL_TOKEN + '-refresh',
        expires_in: 86400, token_type: 'Bearer', scope: 'non-expiring', user: {id: uid, urn: 'soundcloud:users:' + uid},
      });
    }

    if (path === '/me' || path === '/me.json') return json(res, 200, userBody());
    if (/^\/me\/(features|feature_flags)$/.test(path)) return json(res, 200, featuresBody());
    if (path === '/me/capabilities') return json(res, 200, {...featuresBody(), capabilities: ['streaming', 'hls', 'search', 'playlists', 'likes', 'download'], max_quality: 'high_tier', hi_tier: true});
    if (path === '/licenses/subscriptions') return json(res, 200, {collection: [{id: 'go-plus', plan: 'go_plus', status: 'ACTIVE', tier: 'high', product: {id: 'go-plus', name: 'SoundCloud Go+'}}], next_href: null});
    if (path === '/licenses/mypage') return json(res, 200, {plan: 'go_plus', status: 'ACTIVE', tier: 'high', go_plus: true, expires_at: '2099-01-01T00:00:00Z'});

    const media = /^\/media\/(-?\d+)\/([a-z0-9_]+)$/.exec(path);
    if (media) {
      const prefix = PARTNER_HOST + '/v2/tracks/' + media[1] + '/p/' + encodeURIComponent(primary);
      if (media[2] !== 'hls') return json(res, 200, {url: prefix + '/stream.mp3'});
      if (!djayClient(req)) return json(res, 200, {url: prefix + '/hls.m3u8'});
      const scoped = resolveScoped(media[1], 'track');
      if (await checkPlayable(scoped.rawId, {owner: scoped.provider})) return json(res, 403, {error: '曲目不可播放', code: 'playback_unavailable'});
      try {
        const item = await prepareMedia(scoped.rawId, playbackOpts(scoped.provider), 'djay', 'media', null, scoped.provider);
        return json(res, 200, {url: prefix + djayPath(item)});
      } catch (error) {
        return sendFailure(res, error);
      }
    }
    if (/^\/tracks\/([^/]+)\/(?:play\/)?beacons(?:&ts=\d+)?$/.test(path)) {
      if (['POST', 'PUT', 'PATCH'].includes(req.method)) req.resume();
      res.writeHead(204, {'Cache-Control': 'no-store'});
      return res.end();
    }

    const playCall = /^\/tracks\/([^/]+)\/play$/.exec(path);
    if (playCall) {
      if (!readOnly) return json(res, 405, {error: '不支持该请求方法', code: 'method_not_allowed'});
      const numeric = String(parseRef(playCall[1]).id);
      const scoped = resolveScoped(numeric, 'track');
      const raw = scoped.rawId, owner = scoped.provider;
      const t = targetForProvider(owner);
      const checked = await checkPlayable(raw, {withTrack: true, owner});
      if (checked.blocked) return json(res, 403, {error: '曲目不可播放', code: 'playback_unavailable'});
      const ua = String(req.headers['user-agent'] || '');
      const isRekordbox = req._bridgeClient ? req._bridgeClient === 'rekordbox' : /rekordbox/i.test(ua);
      const isCrossDj = crossdjClient(req);
      const isDjay = djayClient(req);
      const prefix = PARTNER_HOST + '/v2/tracks/' + numeric + '/p/' + encodeURIComponent(primary);
      const streamUrl = prefix + '/stream.mp3';
      const beaconUrl = PARTNER_HOST + '/tracks/' + numeric + '/play/beacons';
      const beacons = {play: beaconUrl, pause: beaconUrl, stop: beaconUrl, checkpoint: beaconUrl};
      if (isRekordbox || isCrossDj) {
        // rekordbox SoundCloudStream 打开 stream.mp3 时仅有 4000ms 超时，而 /play 接口超时为 10000ms；
        // Cross DJ 同样直接播放 media.http_hq / media.http 渐进式流而不走 HLS；
        // 在 /play 内预先下载并落盘缓存（最多等待 8500ms），避免冷源超时，且复用缓存消除重复下载与无用 HLS 转码。
        const opts = playbackOpts(owner);
        const waitMs = Number(process.env.BRIDGE_RB_SC_PREWARM_MS || 8500);
        const prep = prepareMedia(raw, opts, 'progressive', 'play', checked, owner);
        prep.catch(() => {});
        try {
          let timer = null;
          await Promise.race([
            prep,
            new Promise((resolve) => {
              timer = setTimeout(resolve, waitMs);
              timer.unref?.();
            }),
          ]);
          if (timer) clearTimeout(timer);
        } catch (error) {
          const mapped = providerStatus(error);
          record('source', 'failed', {error, httpStatus: mapped.status});
          return json(res, mapped.status, {error: mapped.error, code: mapped.code});
        }
        return json(res, 200, {
          media: {
            http: streamUrl,
            hls: '',
            rtmp: '',
            http_hq: isCrossDj ? streamUrl : '',
            preview_mp3_128_url: streamUrl,
            hls_hq: '',
            hls_sq: '',
          },
          beacons,
        });
      }
      const opts = playbackOpts(owner);
      try {
        const prepared = isDjay ? await prepareMedia(raw, opts, 'djay', 'play', checked, owner) : null;
        const hlsUrl = prefix + (prepared ? djayPath(prepared) : '/hls.m3u8');
        const progressive = prepared && prepared.mediaName !== 'stream.mp3' ? '' : streamUrl;
        const sessionId = crypto.randomUUID();
        const rawTrack = checked.track || await t.gw.runWithAccount(() => t.catalog.track(raw));
        const trackObj = trackBody(applyTrack({...rawTrack, provider: owner}, {allowHide: false}));
        if (prepared) {
          trackObj.hls_hq = trackObj.hls_sq = hlsUrl;
          trackObj.stream_url = progressive;
          const mp3 = prepared.mediaName === 'stream.mp3';
          const duration = Math.round(prepared.duration * 1000);
          trackObj.duration = trackObj.full_duration = duration;
          if (!mp3) trackObj.media.transcodings = [trackObj.transcoding];
          for (const variant of trackObj.media.transcodings) {
            variant.duration = duration;
            variant.format.mime_type = mp3 ? 'audio/mpeg' : 'audio/mp4';
            variant.preset = (mp3 ? 'mp3_' : 'aac_') + Math.round(prepared.bitrate / 1000) + 'k';
          }
        } else prepareMedia(raw, opts, 'hls', 'play', checked, owner).catch(error => record('stream', 'failed', {error, format: 'hls'}));
        return json(res, 200, {
          track: trackObj,
          media: {http: progressive, hls: hlsUrl, rtmp: '', http_hq: progressive, preview_mp3_128_url: progressive, hls_hq: hlsUrl, hls_sq: hlsUrl},
          session_id: sessionId, play_session_id: sessionId, beacons,
        });
      } catch (error) {
        const mapped = providerStatus(error);
        record('source', 'failed', {error, httpStatus: mapped.status});
        return json(res, mapped.status, {error: mapped.error, code: mapped.code});
      }
    }

    const hlsPlaylist = /^\/tracks\/([^/]+)(?:\/p\/[^/]+)?\/(hls|djay|djay\.aac)\.m3u8$/.exec(path);
    if (hlsPlaylist) {
      const started = Date.now();
      const numeric = String(parseRef(hlsPlaylist[1]).id);
      const scoped = resolveScoped(numeric, 'track');
      const raw = scoped.rawId, owner = scoped.provider;
      const isDjay = hlsPlaylist[2] !== 'hls' || djayClient(req);
      if (await checkPlayable(raw, {owner})) return json(res, 403, {error: '曲目不可播放', code: 'playback_unavailable'});
      try {
        const opts = playbackOpts(owner);
        const info = await prepareMedia(raw, opts, isDjay ? 'djay' : 'hls', 'playlist', null, owner);
        // djay 按初始清单路径选解码器，已选定的 MP3 和 fMP4 路径不能互换。
        if (isDjay && (hlsPlaylist[2] === 'djay.aac') !== (info.mediaName !== 'stream.mp3')) {
          return json(res, 415, {code: 'unsupported_media_type', error: '音频格式已变化，请重新装载曲目'});
        }
        if (info.mediaName === 'stream.mp3') {
          info.firstRead = true;
          const playlist = info.playlist;
          record('playlist', 'ok', {started, format: 'mp3', bytes: info.bytes, sampleRate: info.sampleRate});
          res.writeHead(200, {'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store'});
          return res.end(playlist);
        }
        const {playlist, mediaName} = info;
        const segAbs = PARTNER_HOST + '/v2/tracks/' + numeric + '/p/' + encodeURIComponent(primary) + '/' + mediaName;
        const body = fs.readFileSync(playlist, 'utf8')
          .split(/\r?\n/).filter((line) => !/^#EXT-X-PLAYLIST-TYPE:/i.test(line)).join('\n')
          .replaceAll('segment/' + mediaName, segAbs);
        res.writeHead(200, {'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store'});
        return res.end(body);
      } catch (error) {
        record('playlist', 'failed', {started, format: isDjay ? 'mp3' : 'hls', httpStatus: 502, error});
        res.writeHead(502, {'Content-Type': 'text/plain; charset=utf-8'});
        return res.end('hls unavailable');
      }
    }
    const hlsSegment = /^\/tracks\/([^/]+)(?:\/segment|\/p\/[^/]+)\/(stream(?:-aac|-djay)?\.m4s)$/.exec(path);
    if (hlsSegment) {
      const scoped = resolveScoped(parseRef(hlsSegment[1]).id, 'track');
      const segId = String(scoped.rawId), owner = scoped.provider, opts = playbackOpts(owner);
      const item = currentMedia(mediaKey(segId, opts, hlsSegment[2] === 'stream-djay.m4s' ? 'djay' : 'hls', owner));
      if (!item || hlsSegment[2] !== item.mediaName) { res.writeHead(404); return res.end(); }
      return serveLocalFile(req, res, item.file, 'audio/mp4');
    }

    if (/\/search$/.test(path) || /^\/(?:catalog\/)?search\/(tracks|playlists|all)$/.test(path) || path === '/experiences/search') {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      const query = q.get('q') || q.get('query') || '', kind = (q.get('type') || q.get('kind') || '').toLowerCase();
      const wantsPl = kind === 'playlist' || kind === 'playlists' || /\/search\/playlists$/.test(path);
      try {
        const page = await gw.cachedRead('search', '', limit, offset, (wantsPl ? 'playlists:' : 'tracks:') + query,
          () => gw.runWithAccount(() => catalog.search(wantsPl ? '/search/playlists' : '/search/tracks', new URLSearchParams({query, limit: String(limit), offset: String(offset)}))),
          requestSignal(req, res));
        const rows = wantsPl ? page.items.map((row) => playlistBody(row)) : mapTracks(page.items, {crossdj: crossdjClient(req)});
        return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), page.items.length)});
      } catch { return json(res, 200, {collection: [], next_href: null}); }
    }

    // djay Pro SoundCloud 探索页「精选」硬编码的 4 个流派歌单（ALCSoundCloudDemoPlaylistsGroup，客户端标题不可变）
    const DJAY_DEMO_SPECS = [
      {id: '961512502', index: 0, title: 'House & Tech House', match: /beatport|tech\s*house|\bhouse\b|电子舞曲/i, query: 'House Tech House'},
      {id: '961442758', index: 1, title: 'Festival EDM', match: /电音|\bedm\b|festival|electronic/i, query: 'Festival EDM'},
      {id: '962904907', index: 2, title: 'Hip Hop & Rap', match: /全球说唱|说唱|hip[\s-]*hop|\brap\b/i, query: 'Hip Hop Rap'},
      {id: '961513921', index: 3, title: 'Trap & Dubstep', match: /\btrap\b|dubstep|\bbass\b|riddim/i, query: 'Trap Dubstep'},
    ];
    const feedEngine = services?.feedEngine || null;
    async function runSection(section, opts = {}) {
      if (!feedEngine) return null;
      const client = requestClient(req);
      const sig = requestSignal(req, res);
      const hit = feedEngine.resolveRoute(client, 'two', section, {primaryProvider: primary});
      if (!hit) return null;
      const resSec = await feedEngine.executeSectionRoute({
        client, slot: 'two', section, route: hit.route, routeRevision: hit.revision,
        primaryProvider: primary, limit: opts.limit ?? limit, offset: opts.offset ?? offset,
        seedTrack: opts.seedTrack || null, signal: sig,
      });
      if (!resSec) return null;
      if (opts.wantKind === 'collections' && resSec.kind !== 'collections') {
        return feedEngine.coerceToCollections(resSec, {client, slot: 'two', section, signal: sig});
      }
      if (opts.wantKind === 'tracks' && resSec.kind !== 'tracks') {
        return feedEngine.coerceToTracks(resSec, {
          client, slot: 'two', primaryProvider: primary,
          matchProvider: hit.route?.matchProvider || primary,
          limit: opts.limit ?? limit, offset: opts.offset ?? offset, signal: sig,
        });
      }
      return resSec;
    }
    function projectVirtualCollection(col, {isAlbum = false, crossdj = false, serato = false, section = null} = {}) {
      const num = numericId(String(col.id), 'playlist');
      rememberVirtualMeta(num, section ? {...col, _section: section} : col);
      const albumMode = isAlbum || col.isAlbum === true;
      return playlistBody({
        id: col.id, title: col.title, description: col.description || '', cover: col.cover || '',
        trackCount: (serato && !(Number(col.trackCount) > 0)) ? 100 : (col.trackCount || 0),
        readonly: true, owned: false, editable: false, deletable: false,
        isAlbum: albumMode,
        creator: {name: albumMode ? (col.description || col.provider || '未知艺人') : (col.provider || '本地桥')},
      }, undefined, {fixedNumeric: num, omitTracks: true, crossdj, isAlbum: albumMode});
    }
    function projectFollowingUser(col) {
      const num = numericId(String(col.id), 'playlist');
      rememberVirtualMeta(num, {...col, _section: 'following'});
      return {
        id: num, kind: 'user', urn: 'soundcloud:users:' + num,
        username: col.title || '艺人', full_name: col.title || '艺人', permalink: String(num),
        permalink_url: 'https://soundcloud.com/' + num,
        avatar_url: artworkUrl(col.cover) || '', description: col.description || '',
        track_count: col.trackCount || 0, playlist_count: 1, followers_count: 0,
      };
    }

    if (path === '/curation/playlists' || path === '/curation') {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const sec = await runSection('featured', {wantKind: 'collections'});
        if (sec) {
          const rows = sec.items.map((col) => projectVirtualCollection(col, {crossdj: crossdjClient(req)}));
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, sec.total, rows.length)});
        }
        return json(res, 200, {collection: [], next_href: null});
      } catch (error) { return sendFailure(res, error); }
    }
    const curationOne = /^\/curation\/playlists\/([^/]+)(\/tracks)?$/.exec(path);
    if (curationOne) {
      if (!readOnly) return json(res, 405, {error: '不支持该请求方法', code: 'method_not_allowed'});
      const refNum = parseRef(curationOne[1]).id;
      const scopedPl = resolveScoped(refNum, 'playlist');
      if (scopedPl.isVirtual && feedEngine) {
        try {
          const hit = feedEngine.resolveRoute(requestClient(req), 'two', 'featured', {primaryProvider: primary});
          const resFeed = await feedEngine.readVirtualCollectionTracks(scopedPl.virtualId, {
            client: requestClient(req), slot: 'two', primaryProvider: primary,
            matchProvider: hit?.route?.matchProvider || primary, limit, offset, signal: requestSignal(req, res),
          });
          if (curationOne[2]) {
            const rows = mapTracks(resFeed?.items || [], {crossdj: crossdjClient(req)});
            return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, resFeed?.total ?? rows.length, rows.length)});
          }
          const meta = virtualCollectionMeta.get(String(refNum)) || {id: scopedPl.virtualId, title: '精选歌单'};
          return json(res, 200, playlistBody({...meta, readonly: true}, resFeed?.items || [], {fixedNumeric: Number(refNum) || undefined, crossdj: crossdjClient(req)}));
        } catch (error) { return sendFailure(res, error); }
      }
      return json(res, 200, curationOne[2] ? {collection: [], next_href: null} : playlistBody({id: refNum, title: '歌单', trackCount: 0}, [], {crossdj: crossdjClient(req)}));
    }

    if (path === '/me/followings' || path === '/users/me/followings' || /^\/users\/([^/]+)\/followings$/.test(path)) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const sec = await runSection('following', {wantKind: 'collections'});
        if (sec && sec.kind === 'collections') {
          const rows = sec.items.map(projectFollowingUser);
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, sec.total, rows.length)});
        }
        return json(res, 200, {collection: [], next_href: null});
      } catch (error) {
        const code = String(error?.code || '').toUpperCase();
        if (['LOGIN_REQUIRED', 'ACCESS_DENIED', 'UNAUTHORIZED', 'FORBIDDEN', 'ABORT_ERR'].includes(code) || error?.status === 401 || error?.status === 403) {
          return sendFailure(res, error);
        }
        log('[sc-degrade] ' + path + ' code=' + (error?.code || 'ERR') + ' -> fallback empty');
        return json(res, 200, {collection: [], next_href: null});
      }
    }

    if (path === '/me/recent/played/tracks') {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const sec = await runSection('history', {wantKind: 'tracks'});
        if (sec) {
          const rows = mapTracks(sec.items, {crossdj: crossdjClient(req)});
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, sec.total, rows.length)});
        }
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {status: 401, code: 'login_required'});
        const page = await gw.cachedLikedWindow(uid, limit, offset, requestSignal(req, res));
        const rows = mapTracks(page.items, {crossdj: crossdjClient(req)});
        return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), page.items.length)});
      } catch (error) { return sendFailure(res, error); }
    }
    if (path === '/recently-played/tracks') {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const sec = await runSection('history', {wantKind: 'tracks'});
        let items;
        if (sec) {
          items = sec.items;
        } else {
          const uid = gw.accountUid();
          if (!uid) throw Object.assign(new Error('未登录'), {status: 401, code: 'login_required'});
          const page = await gw.cachedLikedWindow(uid, limit, offset, requestSignal(req, res));
          items = page.items;
        }
        const rows = mapTracks(items, {crossdj: false});
        const baseMs = Date.now();
        return json(res, 200, rows.map((t, idx) => ({urn: t.urn || ('soundcloud:tracks:' + t.id), played_at: baseMs - idx * 60_000})));
      } catch (error) { return sendFailure(res, error); }
    }

    if (/^\/experiences\/(home|library|liked_songs(\/tracks)?|genres)$/.test(path) || path === '/collections'
        || /^\/recommendations(\/tracks)?$/.test(path) || /^\/me\/library(\/pinned|\/tracks|\/playlists)?$/.test(path)) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        if (path === '/collections' || path === '/experiences/home') {
          const sec = await runSection('featured');
          if (sec && sec.kind === 'collections') {
            const rows = sec.items.map((col) => projectVirtualCollection(col, {crossdj: crossdjClient(req)}));
            return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, sec.total, rows.length)});
          }
        }
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {status: 401, code: 'login_required'});
        if (/library|playlists|collections/i.test(path)) {
          const page = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res), {withAccount: true, reverse: seratoClient(req), client: requestClient(req)});
          const rows = page.items.map((row) => playlistBody(row));
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), rows.length)});
        }
        const page = await gw.cachedLikedWindow(uid, limit, offset, requestSignal(req, res));
        const rows = mapTracks(page.items, {crossdj: crossdjClient(req)});
        return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), page.items.length)});
      } catch (error) { return sendFailure(res, error); }
    }

    let match = /^\/playlists\/([^/]+)(\/tracks)?$/.exec(path);
    if (match) {
      if (!readOnly) return json(res, 405, {error: '不支持该请求方法', code: 'method_not_allowed'});
      const refNum = parseRef(match[1]).id, scopedPl = resolveScoped(refNum, 'playlist'), sig = requestSignal(req, res);
      const isCrossDj = crossdjClient(req);
      const wantsPlaylistPage = Boolean(match[2] || q.has('limit') || q.has('offset'));
      const playlistLimit = wantsPlaylistPage ? limit : 500;
      const playlistOffset = wantsPlaylistPage ? offset : 0;
      const attachPlaylistNext = (body, total, count) => {
        if (!match[2] && (q.has('limit') || q.has('offset'))) {
          body.next_href = nextHref(url, limit, offset, total, count);
        }
        return body;
      };
      if (scopedPl.isVirtual && feedEngine) {
        try {
          const meta = virtualCollectionMeta.get(String(refNum)) || {id: scopedPl.virtualId, title: '自定义歌单'};
          const hit = meta._section
            ? feedEngine.resolveRoute(requestClient(req), 'two', meta._section, {primaryProvider: primary})
            : null;
          const resFeed = await feedEngine.readVirtualCollectionTracks(scopedPl.virtualId, {
            client: requestClient(req), slot: 'two', primaryProvider: primary,
            matchProvider: hit?.route?.matchProvider || primary,
            limit: playlistLimit, offset: playlistOffset, signal: sig,
          });
          if (!resFeed) return json(res, 200, match[2] ? (isCrossDj ? [] : {collection: [], next_href: null}) : playlistBody({id: scopedPl.virtualId, title: '歌单', trackCount: 0}, [], {crossdj: isCrossDj}));
          if (match[2]) {
            const rows = mapTracks(resFeed.items, {crossdj: isCrossDj});
            if (isCrossDj) return json(res, 200, rows);
            return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, resFeed.total, rows.length)});
          }
          return json(res, 200, attachPlaylistNext(
            playlistBody({...meta, trackCount: resFeed.total, readonly: true}, resFeed.items, {fixedNumeric: Number(refNum) || undefined, crossdj: isCrossDj}),
            resFeed.total, (resFeed.items || []).length,
          ));
        } catch (error) { return sendFailure(res, error); }
      }
      const demoSpec = lookupRawId(refNum, 'playlist') === undefined
        ? DJAY_DEMO_SPECS.find((item) => item.id === String(refNum)) || null
        : null;
      if (demoSpec && feedEngine) {
        try {
          const hit = feedEngine.resolveRoute(requestClient(req), 'two', 'featured', {primaryProvider: primary});
          let sec = await runSection('featured', {wantKind: 'collections', limit: 100, offset: 0});
          if (!sec || !sec.items?.length) {
            const curated = typeof services.curatedIdsOf === 'function' ? services.curatedIdsOf(primary) : (provider.curatedPlaylistIds || []);
            if (curated.length) {
              sec = await feedEngine.readSingleFeed(primary, 'builtin:curated', {client: requestClient(req), slot: 'two', limit: 100, offset: 0, signal: sig});
            }
          }
          const cols = Array.isArray(sec?.items) ? sec.items : [];
          let col = null;
          let searchedRaw = null;
          if (hit && !hit.isDefault) {
            col = cols[demoSpec.index] || null;
          } else {
            const assigned = new Map();
            const usedIds = new Set();
            for (const spec of DJAY_DEMO_SPECS) {
              const found = cols.find((c) => c?.id && !usedIds.has(c.id) && spec.match.test(String(c.title || '') + ' ' + String(c.description || '')));
              if (found) {
                usedIds.add(found.id);
                assigned.set(spec.id, found);
              }
            }
            col = assigned.get(demoSpec.id) || null;
            if (!col && typeof provider.searchPlaylists === 'function') {
              const cacheKey = primary + ':' + demoSpec.id;
              const cached = demoPlaylistCache.get(cacheKey);
              if (cached && cached.expiresAt > Date.now()) {
                searchedRaw = cached;
              } else {
                try {
                  const foundPage = await gw.runWithAccount(() => catalog.search('/search/playlists', new URLSearchParams({
                    query: demoSpec.query, limit: '8', offset: '0',
                  })));
                  const candidates = Array.isArray(foundPage?.items) ? foundPage.items : [];
                  const best = candidates.find((p) => p?.id && demoSpec.match.test(String(p.title || '')) && (Number(p.trackCount) || 0) >= 12)
                    || candidates.find((p) => p?.id && (Number(p.trackCount) || 0) >= 12)
                    || candidates.find((p) => p?.id)
                    || null;
                  if (best) {
                    searchedRaw = {rawId: String(best.id), meta: best, expiresAt: Date.now() + 30 * 60_000};
                    demoPlaylistCache.set(cacheKey, searchedRaw);
                  }
                } catch {}
              }
            }
            if (!col && !searchedRaw) {
              const fallbackPool = cols.filter((c) => c?.id && !usedIds.has(c.id));
              col = fallbackPool[0] || cols[demoSpec.index] || null;
            }
          }
          if (searchedRaw) {
            const page = await gw.cachedPlaylistWindow(searchedRaw.rawId, playlistLimit, playlistOffset, sig, {withAccount: true});
            if (match[2]) {
              const rows = mapTracks(page.items, {crossdj: isCrossDj});
              if (isCrossDj) return json(res, 200, rows);
              return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), page.items.length)});
            }
            return json(res, 200, attachPlaylistNext(playlistBody({
              ...searchedRaw.meta,
              trackCount: pageTotal(page) || page.items.length,
              readonly: true,
            }, page.items, {fixedNumeric: Number(refNum), crossdj: isCrossDj}), pageTotal(page) || page.items.length, page.items.length));
          }
          if (!col) {
            if (match[2]) return json(res, 200, isCrossDj ? [] : {collection: [], next_href: null});
            return json(res, 200, playlistBody({id: refNum, title: demoSpec.title, trackCount: 0, readonly: true}, [], {fixedNumeric: Number(refNum), crossdj: isCrossDj}));
          }
          const resFeed = await feedEngine.readVirtualCollectionTracks(col.id, {
            client: requestClient(req), slot: 'two', primaryProvider: primary,
            matchProvider: hit?.route?.matchProvider || primary,
            limit: playlistLimit, offset: playlistOffset, signal: sig,
          });
          if (match[2]) {
            const rows = mapTracks(resFeed?.items || [], {crossdj: isCrossDj});
            if (isCrossDj) return json(res, 200, rows);
            return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, resFeed?.total ?? rows.length, rows.length)});
          }
          return json(res, 200, attachPlaylistNext(
            playlistBody({...col, trackCount: resFeed?.total ?? col.trackCount ?? 0, readonly: true}, resFeed?.items || [], {fixedNumeric: Number(refNum), crossdj: isCrossDj}),
            resFeed?.total ?? col.trackCount ?? 0, (resFeed?.items || []).length,
          ));
        } catch (error) { return sendFailure(res, error); }
      }
      if (lookupRawId(refNum, 'playlist') === undefined && !demoSpec && requestClient(req) === 'rekordbox' && feedEngine) {
        try {
          const featSec = await runSection('featured', {wantKind: 'collections', limit: 20, offset: 0});
          if (featSec?.items?.length) {
            if (!rbFreeSlots.has(String(refNum))) {
              if (rbFreeSlots.size >= 32) rbFreeSlots.delete(rbFreeSlots.keys().next().value);
              rbFreeSlots.set(String(refNum), rbFreeSlots.size);
            }
            const hit = feedEngine.resolveRoute('rekordbox', 'two', 'featured', {primaryProvider: primary});
            const col = featSec.items[rbFreeSlots.get(String(refNum)) % featSec.items.length];
            const resFeed = await feedEngine.readVirtualCollectionTracks(col.id, {
              client: 'rekordbox', slot: 'two', primaryProvider: primary,
              matchProvider: hit?.route?.matchProvider || primary,
              limit: playlistLimit, offset: playlistOffset, signal: sig,
            });
            if (match[2]) {
              const rows = mapTracks(resFeed?.items || [], {crossdj: isCrossDj});
              return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, resFeed?.total ?? rows.length, rows.length)});
            }
            return json(res, 200, attachPlaylistNext(
              playlistBody({...col, trackCount: resFeed?.total ?? col.trackCount ?? 0, readonly: true}, resFeed?.items || [], {fixedNumeric: Number(refNum) || undefined, crossdj: isCrossDj}),
              resFeed?.total ?? col.trackCount ?? 0, (resFeed?.items || []).length,
            ));
          }
        } catch (error) { return sendFailure(res, error); }
      }
      const raw = scopedPl.rawId;
      try {
        if (match[2]) {
          const page = await gw.cachedPlaylistWindow(raw, limit, offset, sig, {withAccount: true, prefetchAhead: isCrossDj ? 4 : 0});
          const rows = mapTracks(page.items, {crossdj: isCrossDj});
          // Cross DJ 对 /playlists/soundcloud:playlists:<id>/tracks 直接按顶层 JSON 数组解析，不用 {collection: [...]}。
          if (isCrossDj) return json(res, 200, rows);
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), page.items.length)});
        }
        const [row, page] = await Promise.all([
          gw.cachedRead('playlist', raw, 1, 0, 'meta', () => gw.runWithPlaylistOwner(raw, () => catalog.playlist(raw)), sig),
          gw.cachedPlaylistWindow(raw, playlistLimit, playlistOffset, sig, {withAccount: true}),
        ]);
        const fullTotal = pageTotal(page) ?? row?.trackCount ?? page.items.length;
        return json(res, 200, attachPlaylistNext(
          playlistBody({...row, trackCount: row?.trackCount ?? fullTotal}, page.items, {crossdj: isCrossDj}),
          fullTotal, page.items.length,
        ));
      } catch (error) {
        // Serato/djay/Cross DJ 本地缓存里可能残留失效歌单 URN；仅对确定性不存在返回良性空结果，避免弹“无法连接服务器”横幅。
        if (error?.code === 'NOT_FOUND' || error?.code === 'not_found' || error?.status === 404) {
          if (match[2]) return json(res, 200, isCrossDj ? [] : {collection: [], next_href: null});
          const reqId = Number(normalizeSignedId(refNum));
          const fixedNumeric = Number.isSafeInteger(reqId) && reqId > 0 ? reqId : hashId('stale:' + refNum);
          return json(res, 200, playlistBody({id: raw, title: '歌单', trackCount: 0}, [], {fixedNumeric, crossdj: isCrossDj}));
        }
        return sendFailure(res, error);
      }
    }

    if (path === '/me/playlists' || path === '/users/me/playlists') {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {status: 401, code: 'login_required'});
        const isCrossDj = crossdjClient(req);
        const isSerato = seratoClient(req);
        const page = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res), {withAccount: true, reverse: isSerato, client: requestClient(req)});
        const baseTotal = pageTotal(page);
        const next = nextHref(url, limit, offset, baseTotal, page.items.length);
        const shouldAttachExtras = isSerato ? !next : offset === 0;
        const extraSec = shouldAttachExtras ? await runSection('playlists_extra', {wantKind: 'collections', limit: 50, offset: 0}) : null;
        const extraRows = extraSec?.kind === 'collections'
          ? extraSec.items.map((col) => projectVirtualCollection(col, {crossdj: isCrossDj, serato: isSerato, section: 'playlists_extra'}))
          : [];
        const pageItems = page.items.map((row) => playlistBody(row, undefined, {crossdj: isCrossDj}));
        const rows = isSerato
          ? [...pageItems, ...extraRows.slice().reverse()]
          : [...extraRows, ...pageItems];
        return json(res, 200, {collection: rows, next_href: next});
      } catch (error) { return sendFailure(res, error); }
    }
    if (path === '/me/likes/tracks' || /^\/users\/([^/]+)\/likes\/tracks$/.test(path)) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const sec = await runSection('liked', {wantKind: 'tracks'});
        if (sec) {
          const rows = mapTracks(sec.items, {crossdj: crossdjClient(req)});
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, sec.total, rows.length)});
        }
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {status: 401, code: 'login_required'});
        if (typeof catalog.likedTracks !== 'function') return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
        const page = await gw.cachedLikedWindow(uid, limit, offset, requestSignal(req, res));
        const rows = mapTracks(page.items, {crossdj: crossdjClient(req)});
        return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), page.items.length)});
      } catch (error) { return sendFailure(res, error); }
    }
    if (path === '/me/stream') {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      const wrapStreamTrack = (item) => ({...item, type: 'track', origin: item, track: item, item});
      try {
        const sec = await runSection('stream', {wantKind: 'tracks'});
        if (sec) {
          const rows = mapTracks(sec.items, {crossdj: crossdjClient(req)}).map(wrapStreamTrack);
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, sec.total, rows.length)});
        }
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {status: 401, code: 'login_required'});
        let page = {items: [], totalNumberOfItems: 0};
        if (typeof catalog.likedTracks === 'function') {
          page = await gw.cachedLikedWindow(uid, limit, offset, requestSignal(req, res));
        }
        const rows = mapTracks(page.items, {crossdj: crossdjClient(req)}).map(wrapStreamTrack);
        return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), page.items.length)});
      } catch (error) { return sendFailure(res, error); }
    }
    if (path === '/me/likes/playlists' || path === '/users/me/likes/playlists' || path === '/me/albums' || /^\/users\/([^/]+)\/likes\/playlists$/.test(path)) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        if (seratoClient(req)) {
          let featSec = null, albumsSec = null, featErr = null, albumsErr = null;
          try { featSec = await runSection('featured', {wantKind: 'collections', limit: 100, offset: 0}); } catch (error) { featErr = error; }
          try { albumsSec = await runSection('albums', {wantKind: 'collections', limit: 100, offset: 0}); } catch (error) { albumsErr = error; }
          if (!featSec && !albumsSec && (featErr || albumsErr)) return sendFailure(res, featErr || albumsErr);
          const featRows = (featSec?.items || []).map((col) => projectVirtualCollection({...col, isAlbum: false}, {isAlbum: false, serato: true, section: 'featured'})).reverse();
          const albumRows = (albumsSec?.items || []).map((col) => projectVirtualCollection(col, {isAlbum: true, serato: true, section: 'albums'})).reverse();
          const allRows = [...featRows, ...albumRows];
          const pageRows = allRows.slice(offset, offset + limit);
          return json(res, 200, {collection: pageRows, next_href: nextHref(url, limit, offset, allRows.length, pageRows.length)});
        }
        const sec = await runSection('albums', {wantKind: 'collections'});
        if (sec && sec.kind === 'collections') {
          const rows = sec.items.map((col) => projectVirtualCollection(col, {isAlbum: true, crossdj: crossdjClient(req), section: 'albums'}));
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, sec.total, rows.length)});
        }
        return json(res, 200, {collection: [], next_href: null});
      } catch (error) { return sendFailure(res, error); }
    }
    const uploadsMatch = /^\/(?:me\/tracks\/uploads|users\/([^/]+)\/tracks\/uploads)$/.exec(path);
    if (uploadsMatch) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const userRef = uploadsMatch[1] ? parseRef(uploadsMatch[1]).id : 'me';
        if (userRef !== 'me' && userRef !== String(safeInt31User(uidOf()))) {
          const scopedUser = resolveScoped(userRef, 'playlist');
          if (scopedUser.isVirtual && feedEngine) {
            const meta = virtualCollectionMeta.get(String(userRef));
            const hit = feedEngine.resolveRoute(requestClient(req), 'two', meta?._section || 'following', {primaryProvider: primary});
            const resFeed = await feedEngine.readVirtualCollectionTracks(scopedUser.virtualId, {
              client: requestClient(req), slot: 'two', primaryProvider: primary,
              matchProvider: hit?.route?.matchProvider || primary,
              limit, offset, signal: requestSignal(req, res),
            });
            const rows = mapTracks(resFeed?.items || [], {crossdj: crossdjClient(req)});
            return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, resFeed?.total ?? rows.length, rows.length)});
          }
          const knownArt = knownScArtists.get(String(userRef));
          if (knownArt) {
            const t = targetForProvider(knownArt.provider);
            const sig = requestSignal(req, res);
            let resArt = null;
            if (knownArt.rawArtistId && knownArt.rawArtistId !== '0' && typeof t.provider?.readFeed === 'function') {
              try {
                resArt = await t.gw.runWithAccount(() => t.provider.readFeed('artists', {
                  uid: t.gw.accountUid() || '', limit, offset, childId: knownArt.rawArtistId, itemId: knownArt.rawArtistId, signal: sig,
                }));
              } catch {}
            }
            if ((!resArt || !Array.isArray(resArt.items) || !resArt.items.length) && knownArt.name && knownArt.name !== 'bridge' && knownArt.name !== '未知艺人') {
              try {
                resArt = await t.gw.runWithAccount(() => t.catalog.search('/search/tracks', new URLSearchParams({query: knownArt.name, limit: String(limit), offset: String(offset)})));
              } catch {}
            }
            const rows = mapTracks((resArt?.items || []).map((item) => ({...item, provider: item.provider || knownArt.provider})), {crossdj: crossdjClient(req)});
            return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(resArt || {}) ?? resArt?.total ?? rows.length, rows.length)});
          }
        }
        const sec = await runSection('uploads', {wantKind: 'tracks'});
        if (sec) {
          const rows = mapTracks(sec.items, {crossdj: crossdjClient(req)});
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, sec.total, rows.length)});
        }
        return json(res, 200, {collection: [], next_href: null});
      } catch (error) { return sendFailure(res, error); }
    }
    match = /^\/users\/([^/]+)\/playlists$/.exec(path);
    if (match) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      const refId = parseRef(match[1]).id;
      const scopedUser = resolveScoped(refId, 'playlist');
      if (scopedUser.isVirtual && feedEngine) {
        const meta = virtualCollectionMeta.get(String(refId));
        if (meta?.isArtist) return json(res, 200, {collection: [], next_href: null});
        const fallback = meta || {id: scopedUser.virtualId, title: '合集'};
        return json(res, 200, {collection: [projectVirtualCollection(fallback, {crossdj: crossdjClient(req)})], next_href: null});
      }
      const mapped = rawId(refId);
      const uid = /^me$/i.test(refId) ? gw.accountUid() : (mapped !== refId ? mapped.replace(/^artist:/, '') : gw.accountUid());
      if (!uid) return json(res, 401, {error: '请先登录当前曲库', code: 'login_required'});
      try {
        const isSelf = /^me$/i.test(refId) || refId === String(safeInt31User(uidOf()));
        const isSerato = seratoClient(req);
        const page = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res), {withAccount: true, reverse: isSerato, client: requestClient(req)});
        const baseTotal = pageTotal(page);
        const next = nextHref(url, limit, offset, baseTotal, page.items.length);
        const shouldAttachExtras = isSelf && (isSerato ? !next : offset === 0);
        const extraSec = shouldAttachExtras ? await runSection('playlists_extra', {wantKind: 'collections', limit: 50, offset: 0}) : null;
        const extraRows = extraSec?.kind === 'collections'
          ? extraSec.items.map((col) => projectVirtualCollection(col, {crossdj: crossdjClient(req), serato: isSerato, section: 'playlists_extra'}))
          : [];
        const pageItems = page.items.map((row) => playlistBody(row, undefined, {crossdj: crossdjClient(req)}));
        const rows = isSerato
          ? [...pageItems, ...extraRows.slice().reverse()]
          : [...extraRows, ...pageItems];
        return json(res, 200, {collection: rows, next_href: next});
      } catch (error) { return sendFailure(res, error); }
    }

    if (path === '/trending' || path.startsWith('/trending/') || path === '/charts' || path === '/catalog/charts') {
      const chartId = typeof services.chartIdOf === 'function' ? services.chartIdOf(primary) : (provider.chartPlaylistId || null);
      const isCrossDj = crossdjClient(req);
      const sig = requestSignal(req, res);
      const normGenre = (val) => String(val || '').replace(/^soundcloud:genre:/i, '').replace(/[\s_-]+/g, '').toLowerCase();
      const pathTail = (/^\/trending\/(?:music\/)?([^/?]+)$/.exec(path) || [])[1] || '';
      const rawGenreParam = q.get('genres') || q.get('genre') || (pathTail && pathTail !== 'music' ? decodeURIComponent(pathTail) : '');
      const wantedGenre = normGenre(rawGenreParam);
      try {
        // 先始终拉取完整分类集（防止 djay 请求 /trending/music?genres=...&limit=2 缩略图或翻页 offset>0 时把榜单列表本身截断为第 1 项）
        const probeSec = await runSection('trending', {limit: 100, offset: 0});
        if (probeSec) {
          if (probeSec.kind === 'collections' && probeSec.items.length) {
            const catNames = probeSec.items.map((c) => c.title || c.rawId || 'Trending');
            if (path === '/trending' && !isCrossDj && (djayClient(req) || requestClient(req) === 'rekordbox') && !wantedGenre) {
              return json(res, 200, {categories: {music: catNames, audio: []}, collection: [], next_href: null});
            }
            const picked = (wantedGenre && probeSec.items.find((c) => normGenre(c.title) === wantedGenre || normGenre(c.rawId) === wantedGenre))
              || probeSec.items[0];
            const hit = feedEngine?.resolveRoute(requestClient(req), 'two', 'trending', {primaryProvider: primary});
            const drilled = await feedEngine.readVirtualCollectionTracks(picked.id, {
              client: requestClient(req), slot: 'two', primaryProvider: primary,
              matchProvider: hit?.route?.matchProvider || primary, limit, offset, signal: sig,
            });
            const rows = mapTracks(drilled?.items || [], {crossdj: isCrossDj});
            const extra = path === '/trending' ? {categories: {music: catNames, audio: []}} : {};
            return json(res, 200, {...extra, collection: rows, next_href: nextHref(url, limit, offset, drilled?.total ?? rows.length, rows.length)});
          }
          const trackSec = (offset === 0 && limit <= 100)
            ? {...probeSec, items: probeSec.items.slice(0, limit)}
            : (await runSection('trending', {limit, offset}) || probeSec);
          const rows = mapTracks(trackSec.items, {crossdj: isCrossDj});
          const extra = path === '/trending' ? {categories: {music: ['Trending'], audio: []}} : {};
          return json(res, 200, {...extra, collection: rows, next_href: nextHref(url, limit, offset, trackSec.total, rows.length)});
        }
        const extra = path === '/trending' ? {categories: {music: ['Trending'], audio: []}} : {};
        if (!chartId) return json(res, 200, {...extra, collection: [], next_href: null});
        const page = await gw.runWithAccount(() => catalog.playlistTracks(chartId, {limit, offset}));
        return json(res, 200, {...extra, collection: mapTracks(page.items, {crossdj: isCrossDj}), next_href: nextHref(url, limit, offset, pageTotal(page), page.items.length)});
      } catch {
        const extra = path === '/trending' ? {categories: {music: ['Trending'], audio: []}} : {};
        return json(res, 200, {...extra, collection: [], next_href: null});
      }
    }

    const relatedMatch = /^\/tracks\/([^/]+)\/related$/.exec(path);
    if (relatedMatch) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        let seedTrack = null;
        try {
          const scoped = resolveScoped(parseRef(relatedMatch[1]).id, 'track');
          const t = targetForProvider(scoped.provider);
          const rawTrack = await t.gw.runWithAccount(() => t.provider.getTrack(scoped.rawId));
          if (rawTrack) seedTrack = {...rawTrack, id: String(scoped.rawId), rawId: String(scoped.rawId), provider: scoped.provider};
        } catch {}
        const sec = await runSection('radio', {seedTrack, wantKind: 'tracks'});
        if (sec) {
          const rows = mapTracks(sec.items, {crossdj: crossdjClient(req)});
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, sec.total, rows.length)});
        }
        const chartId = typeof services.chartIdOf === 'function' ? services.chartIdOf(primary) : (provider.chartPlaylistId || null);
        if (!chartId) return json(res, 200, {collection: [], next_href: null});
        const page = await gw.runWithAccount(() => catalog.playlistTracks(chartId, {limit, offset}));
        const rows = mapTracks(page.items, {crossdj: crossdjClient(req)});
        return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), page.items.length)});
      } catch {
        return json(res, 200, {collection: [], next_href: null});
      }
    }

    match = /^\/tracks\/([^/]+?)(?:\.json)?((?:\/p\/[^/]+)?\/stream(?:\.mp3)?)?$/.exec(path);
    if (match) {
      const ref = parseRef(match[1]);
      if (match[2]) return serveStream(req, res, ref.id, match[2].endsWith('.mp3'));
      const scoped = resolveScoped(ref.id, 'track');
      const t = targetForProvider(scoped.provider);
      const row = await t.gw.runWithAccount(() => t.catalog.track(scoped.rawId));
      return json(res, 200, trackBody(applyTrack({...row, provider: scoped.provider}, {allowHide: false}), {crossdj: crossdjClient(req)}));
    }

    match = /\/images\/([^/]+)/.exec(path);
    if (match) {
      const sizeMatch = /-t(\d+)x\d+\.[a-z0-9]+$/i.exec(match[1]);
      return proxyCover(res, match[1], () => json(res, 404, {error: 'no image'}), 0, 0, {
        method: req.method,
        size: sizeMatch ? Number(sizeMatch[1]) : undefined,
        log,
      });
    }
    if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
    return json(res, 200, {collection: [], next_href: null});
  }

  async function handler(req, res) {
    try { await route(req, res, new URL(req.url, 'https://' + (req.headers.host || 'api.soundcloud.com'))); }
    catch (error) {
      log('[sc-error] ' + req.method + ' ' + (error.status || 502) + (error.code ? ' ' + error.code : ''));
      if (res.headersSent) { res.end(); return; }
      json(res, error.status || 502, {error: error.status && error.status < 500 ? error.message : '上游服务或媒体暂时不可用'});
    }
  }
  handler.prewarm = async () => {
    const uid = gw.accountUid();
    if (!uid) return false;
    await gw.cachedUserPlaylists(uid, 100, 0, undefined, {withAccount: true});
    return true;
  };
  return handler;
}

const createSoundCloudServer = (options) => https.createServer(
  {key: fs.readFileSync(options.key), cert: fs.readFileSync(options.cert)},
  createSoundCloudGateway(options),
);

module.exports = {createSoundCloudGateway, createSoundCloudServer, inspectMp3SampleRate, djayPlaylist};
