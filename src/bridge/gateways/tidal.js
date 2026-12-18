'use strict';

// TIDAL v1 façade for legacy DJ clients' built-in streaming entry (Serato / djay / rekordbox / VirtualDJ).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const {spawn} = require('node:child_process');
const {errorMonitor} = require('node:events');
const {Readable} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {sendAudio} = require('../../host/catalog/media');
const {createCatalogCache} = require('../../host/catalog/cache');
const {commitCatalogWrite, providerStatus} = require('../../host/catalog/write');
const {DEFAULT_CUK, issueTidalJwt} = require('./kuvo');
const {createAudioSettingsStore} = require('../../host/catalog/audio-settings');
const {createPlaybackDiagnostics} = require('./playback-diagnostics');
const shared = require('./shared');

const {pageOf: page, emptyPage, assertBitrate, resolveFfmpeg, detectAacEncoder, pruneAudioCache,
  isAudioCacheReady, serveLocalFile, requestSignal, readJsonBody, normalizeBridgeClient,
  clientFromOAuth, proxyCover, trackMeta, copyPlaylistMeta, resolvePrimaryProvider,
  createFileLogger, createLoginGate, maybeServeLoginGatePage, appLabelForRedirect, handoffPage, isTrackUnavailable, createGatewayHelpers} = shared;

const DEFAULT_AUDIO_DIR = path.join(os.tmpdir(), 'dj-bridge-gateway');
const LOCAL_TOKEN = 'dj-music-bridge-local';
const AUTH_CODE = 'local-auth-code';
const MIME = {flac: 'audio/flac', m4a: 'audio/mp4', mp3: 'audio/mpeg'};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 固定顺序的官方精选 UUID 槽位：按插件声明的 curatedPlaylistIds 一一映射，超出部分返回 404，避免 DJ 软件显示多个重复榜单。
const EDITORIAL_UUIDS = [
  'b425db02-07e5-4628-bbb8-b4b1cfeef57f',
  '3dd419f2-ab69-4c94-b418-9e8f7595c684',
  '2a943025-3673-4599-b62b-12c9614c0c05',
  '406948b1-a8d4-493d-9672-90df47580540',
  'f618a107-87e1-4af6-b66c-7fb8908508bb',
  'edf3b7d2-cb42-41d7-93c0-afa2a395521b',
  '8c20978f-74eb-4a27-b28c-3dcda62ef51a',
  '9412ba5b-4db0-4824-9f35-4f5f930f2738',
  '4261748a-4287-4758-aaab-6d5be3e99e52',
  'e4d5a592-5957-421c-8106-a28616a5feff',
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

function trackBody(track) {
  const album = track.album || {};
  const rawId = String(track.id);
  const meta = trackMeta(track);
  return {
    id: /^-?\d+$/.test(rawId) ? Number(rawId) : rawId,
    title: track.title, duration: track.duration,
    trackNumber: track.trackNumber || 1, volumeNumber: track.volumeNumber || 1,
    version: null, explicit: false, artist: track.artist, artists: track.artists,
    album: {
      id: safeInt31(album.id, 0), title: album.title || '未知专辑', cover: album.cover || 'none',
      videoCover: null, numberOfTracks: 1, releaseDate: '2020-01-01',
    },
    url: 'https://listen.tidal.com/track/' + track.id,
    ...meta, ...TRACK_EXTRA, ...streamingFlags(track, meta.availability),
  };
}

function playlistBody(row) {
  const uuid = row.uuid || (row.id != null ? 'pl_' + row.id : '');
  const img = row.image || null;
  const creator = row.creator || {id: 1, name: 'bridge'};
  const ts = '2024-01-01T00:00:00.000+0000';
  return copyPlaylistMeta({
    uuid, title: row.title, numberOfTracks: row.numberOfTracks ?? row.trackCount ?? 0,
    numberOfVideos: 0, description: row.description || '', duration: 0,
    lastUpdated: row.lastUpdated || ts, created: row.created || ts, lastItemAddedAt: row.lastItemAddedAt || ts,
    image: img, squareImage: row.squareImage ?? img,
    type: row.type === 'EDITORIAL' ? 'EDITORIAL' : 'USER', publicPlaylist: true, sharingLevel: 'PUBLIC',
    url: 'https://listen.tidal.com/playlist/' + uuid,
    creator: {id: safeInt31(creator.id, 1), name: creator.name || 'bridge', type: 'USER'},
  }, row);
}

const sourceExt = (s) => (/flac/i.test(s.mimeType || '') || s.format === 'flac' ? 'flac'
  : /mp4|aac|m4a/i.test(s.mimeType || '') || s.format === 'm4a' ? 'm4a' : 'mp3');
const sourceFingerprint = (s) => (s.md5 || s.size
  ? [s.md5 || '', s.size || '', s.bitrate || '', s.format || ''].join('|')
  : [s.bitrate || '', s.format || '', s.url ? s.url.slice(0, 64) : ''].join('|'));
const unwrapTrack = (e) => trackBody(e && e.item ? e.item : e);
const wrapTrack = (e) => ({...(e && e.item ? e : {type: 'track', cut: null}), item: unwrapTrack(e)});
const debugFlags = () => {
  try { return JSON.parse(fs.readFileSync(process.env.BRIDGE_FLAGS_FILE || '/tmp/dj-bridge-flags', 'utf8')); }
  catch { return {}; }
};

function createTidalGateway({services, providerName, audioDir = DEFAULT_AUDIO_DIR, ffmpeg, log: logPath, cukStore, strictCatalog: strictCatalogOption} = {}) {
  const strictCatalog = strictCatalogOption === true || (strictCatalogOption == null && process.env.BRIDGE_STRICT_CATALOG === '1');
  const ffmpegBin = resolveFfmpeg(ffmpeg);
  const primary = resolvePrimaryProvider(services, providerName);
  const {catalog, provider} = services.servicesFor(primary);
  const libraryCache = services.catalogCache || createCatalogCache();
  const gw = createGatewayHelpers({services, primary, catalog, libraryCache, logPath, cacheScope: 'tidal'});
  const audioSettings = services.audioSettings || createAudioSettingsStore();
  const loginGate = createLoginGate({services, provider: primary});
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
  const recentPlans = new Map(), transcodeJobs = new Map(), downloadJobs = new Map(), streamSources = new Map();
  fs.mkdirSync(audioDir, {recursive: true, mode: 0o700});

  const json = (res, status, body) => (res.setHeader('X-DJ-Music-Bridge', primary), shared.sendJson(res, status, body));
  const log = createFileLogger(logPath, 'TIDAL_GATEWAY_LOG');
  const {record, observeFfmpeg} = createPlaybackDiagnostics(logPath, 'tidal');
  const wantsFlac = (req) => (req._bridgeClient ? req._bridgeClient !== 'djay' : !/djay/i.test(String(req.headers['user-agent'] || '')));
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

  function sendStrict(res, error) {
    const code = error?.code;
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
    return hit ? json(res, hit[0], {error: hit[2], code: hit[1]}) : json(res, 502, {error: '曲库或音频暂时不可用', code: 'upstream_error'});
  }

  async function readCreatedPlaylist(id) {
    try { return await catalog.playlist(id); }
    catch (error) { if (String(id).includes(':')) throw error; return catalog.playlist(primary + ':' + id); }
  }

  async function playbackSource(id, level) {
    const started = Date.now();
    const account = gw.playbackAccount();
    const run = (fn) => (typeof services.withAccount === 'function' ? services.withAccount(account ? {...account, provider: primary} : null, fn) : fn());
    let source;
    try {
      if (await isTrackUnavailable(catalog, id, run)) {
        throw Object.assign(new Error('曲目不可播放'), {status: 403, code: 'PLAYBACK_UNAVAILABLE'});
      }
      const allowLow = audioSettings.allowLow();
      source = await run(() => provider.resolvePlayback(catalog.resolveTrackId(id), {authenticated: Boolean(account), level, allowLow}));
    } catch (error) {
      record(error?.code === 'PLAYBACK_LOW_BITRATE' ? 'bitrate' : 'source', 'failed', {started, quality: level, error});
      if (account && ['UPSTREAM_RISK_CONTROL', 'ACCESS_DENIED', 'LOGIN_REQUIRED'].includes(error?.code)) markAccountInvalid();
      throw error;
    }
    const allowLow = audioSettings.allowLow();
    try { assertBitrate(source, {allowLow}); }
    catch (error) {
      record(source ? 'bitrate' : 'source', 'failed', {started, quality: level, allowLow, audio: source, error});
      throw error;
    }
    record('source', source?.url ? 'ok' : 'missing', {started, quality: level, allowLow, audio: source});
    return source;
  }

  function safeRawTrackId(id) {
    try { return String(catalog.resolveTrackId(id)); } catch { return null; }
  }

  function manifestFor(id, source, target) {
    const mimeType = target === 'source' ? (source.mimeType || MIME[sourceExt(source)] || 'audio/mpeg') : (MIME[target] || 'audio/mpeg');
    const codecs = target === 'flac' || /flac/i.test(mimeType) ? 'flac'
      : target === 'm4a' || /mp4|aac|m4a/i.test(mimeType) ? 'mp4a.40.2' : 'mp3';
    const ext = codecs === 'flac' ? '.flac' : codecs === 'mp4a.40.2' ? '.m4a' : '.mp3';
    return Buffer.from(JSON.stringify({
      mimeType, codecs, encryptionType: 'NONE', encryptionKey: '',
      urls: ['https://api.tidal.com/stream/p/' + encodeURIComponent(primary) + '/' + id + ext],
    })).toString('base64');
  }

  function planFor(req, source, quality, level) {
    const isFlac = sourceExt(source) === 'flac';
    const lossless = quality === 'LOSSLESS' || quality === 'HI_RES';
    const forced = debugFlags().forceFormat;
    if (forced === 'mp3') return {container: isFlac ? 'mp3' : 'source', declared: 'HIGH', blocking: false, forced: true};
    if (forced === 'flac') return {container: isFlac ? 'source' : 'flac', declared: lossless ? 'HI_RES' : 'LOSSLESS', blocking: false, forced: true};
    if (forced === 'aac' || forced === 'm4a') return {container: isFlac ? 'source' : 'm4a', declared: 'HIGH', blocking: !isFlac, forced: true};
    // 无论客户端发来 LOW/HIGH/LOSSLESS，拿到真 FLAC 一律直通并如实声明 LOSSLESS/HI_RES；
    // 拿到 MP3 时 djay 直通 MP3，Serato/rekordbox 自动硬编 LC-AAC M4A（两者均按 manifest 真实编码解码）。
    if (isFlac) return {container: 'source', declared: quality === 'HI_RES' ? 'HI_RES' : 'LOSSLESS', blocking: false};
    if (!wantsFlac(req)) {
      return {container: 'source', declared: level === 'standard' || quality === 'LOW' ? 'LOW' : 'HIGH', blocking: false};
    }
    return {container: 'm4a', declared: 'HIGH', blocking: true};
  }

  let pruneAt = 0;
  function maybePrune() {
    const now = Date.now();
    if (now - pruneAt < 60_000) return;
    pruneAt = now;
    try {
      const r = pruneAudioCache(audioDir, {
        maxBytes: Number(process.env.TIDAL_GATEWAY_CACHE_BYTES || 2 * 1024 ** 3),
        maxAgeMs: Number(process.env.TIDAL_GATEWAY_CACHE_DAYS || 7) * 24 * 3600 * 1000,
      });
      if (r.removed) log('[cache] removed ' + r.removed + ' files, freed ' + Math.round(r.freed / 1024) + 'KB');
    } catch (error) { record('cache_write', 'failed', {started: now, error}); }
  }

  function startTranscode(source, id, container = 'flac') {
    const started = Date.now();
    maybePrune();
    const target = path.join(audioDir, id + '.' + container);
    const temp = target + '.part', sidecar = target + '.json', key = id + '.' + container;
    const fingerprint = sourceFingerprint(source);
    const codecArgs = container === 'flac' ? ['-c:a', 'flac']
      : container === 'm4a' ? ['-c:a', detectAacEncoder(ffmpegBin), '-b:a', '320k', '-movflags', '+faststart']
        : ['-c:a', 'libmp3lame', '-b:a', '320k'];
    const job = {promise: null, listeners: new Set(), target};
    job.promise = new Promise((resolve, reject) => {
      const directWrite = container === 'm4a';
      const output = {format: container, bitrate: container === 'flac' ? undefined : 320000};
      const ff = observeFfmpeg(output, () => spawn(ffmpegBin, directWrite
        ? ['-loglevel', 'error', '-i', source.url, '-vn', ...codecArgs, '-f', 'mp4', temp]
        : ['-loglevel', 'error', '-i', source.url, '-vn', ...codecArgs, '-f', container === 'flac' ? 'flac' : 'mp3', 'pipe:1'],
      {windowsHide: true, stdio: directWrite ? ['ignore', 'ignore', 'pipe'] : ['ignore', 'pipe', 'pipe']}));
      const sink = directWrite ? null : fs.createWriteStream(temp, {mode: 0o600});
      sink?.once(errorMonitor, (error) => record('cache_write', 'failed', {started, format: container, error}));
      job.attach = (res) => {
        job.listeners.add(res);
        ff.stdout.on('data', (chunk) => { if (!res.writableEnded) { try { res.write(chunk); } catch {} } });
        res.on('close', () => { job.listeners.delete(res); if (!res.writableEnded) { try { res.end(); } catch {} } });
      };
      job.ff = ff;
      if (sink) ff.stdout.pipe(sink);
      ff.stderr.resume();
      ff.on('error', (error) => { if (sink) sink.destroy(); reject(error); });
      ff.on('close', (code) => {
        const finish = () => {
          for (const res of job.listeners) { if (!res.writableEnded) { try { res.end(); } catch {} } }
          if (code === 0) {
            try {
              fs.renameSync(temp, target);
              fs.writeFileSync(sidecar, JSON.stringify({
                provider: primary, rawId: safeRawTrackId(id), fingerprint, md5: source.md5 || null, size: source.size || null,
              }), {mode: 0o644});
              record('cache_write', 'ok', {started, format: container, bytes: sink?.bytesWritten});
              return resolve(target);
            } catch (error) {
              record('cache_write', 'failed', {started, format: container, error});
              return reject(error);
            }
          }
          fs.rmSync(temp, {force: true});
          reject(new Error('转码失败（ffmpeg exit ' + code + '）'));
        };
        if (sink) sink.end(finish); else finish();
      });
    });
    job.promise.catch(() => {}).finally(() => transcodeJobs.delete(key));
    transcodeJobs.set(key, job);
    return job;
  }

  function cacheReady(file, fingerprint, format, report = true) {
    const started = Date.now();
    const ready = isAudioCacheReady(file, fingerprint);
    if (report) record('cache_read', ready ? 'hit' : 'miss', {started, format});
    return ready;
  }

  function cachedFallback(id) {
    const started = Date.now();
    const expectedRaw = safeRawTrackId(id);
    if (!expectedRaw) return null;
    for (const container of ['flac', 'm4a', 'mp3']) {
      const file = path.join(audioDir, id + '.' + container);
      try {
        const bytes = fs.statSync(file).size;
        if (bytes <= 4096) continue;
        const meta = JSON.parse(fs.readFileSync(file + '.json', 'utf8'));
        if (meta?.provider === primary && String(meta.rawId || '') === expectedRaw) {
          record('cache_fallback', 'hit', {started, format: container, bytes});
          return {file, container};
        }
      } catch (error) {
        if (error.code !== 'ENOENT') record('cache_read', 'failed', {started, format: container, error});
      }
    }
    record('cache_fallback', 'miss', {started});
    return null;
  }

  function downloadSourceToCache(source, id, ext) {
    if (!source?.url || source.trial || !/^https?:\/\//i.test(source.url)) return null;
    const key = id + '.' + ext;
    if (downloadJobs.has(key)) return downloadJobs.get(key);
    maybePrune();
    const target = path.join(audioDir, key), temp = target + '.dl.part';
    const fingerprint = sourceFingerprint(source);
    const promise = (async () => {
      const started = Date.now();
      let action = 'cache_write';
      try {
        fs.mkdirSync(audioDir, {recursive: true, mode: 0o700});
        action = 'download';
        const response = await fetch(source.url, {
          headers: {'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'},
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok || !response.body) {
          record('download', 'failed', {started, format: ext, httpStatus: response.status});
          await response.body?.cancel();
          return null;
        }
        await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temp, {mode: 0o600}));
        action = 'cache_write';
        const bytes = fs.statSync(temp).size;
        const valid = bytes > 4096;
        record('download', valid ? 'ok' : 'invalid', {started, format: ext, httpStatus: response.status, bytes});
        if (!valid) { fs.rmSync(temp, {force: true}); return null; }
        fs.renameSync(temp, target);
        fs.writeFileSync(target + '.json', JSON.stringify({
          provider: primary, rawId: safeRawTrackId(id), fingerprint, md5: source.md5 || null, size: source.size || null,
        }), {mode: 0o644});
        record('cache_write', 'ok', {started, format: ext, bytes});
        return target;
      } catch (error) {
        record(error?.path === temp || error?.syscall === 'write' ? 'cache_write' : action, 'failed', {started, format: ext, error});
        fs.rmSync(temp, {force: true});
        return null;
      }
      finally { downloadJobs.delete(key); }
    })();
    downloadJobs.set(key, promise);
    return promise;
  }

  const streamKey = (id, level) => (gw.playbackRevision() || gw.accountRevision() || gw.accountUid() || 'anon') + ':' + id + ':' + level;
  function cachedStreamSource(id, level) {
    const key = streamKey(id, level), hit = streamSources.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > 180_000) { streamSources.delete(key); return null; }
    return hit.source;
  }
  function rememberStreamSource(id, level, source) {
    if (!source) return;
    streamSources.set(streamKey(id, level), {source, at: Date.now()});
    if (streamSources.size > 128) streamSources.delete(streamSources.keys().next().value);
  }

  async function serveStream(req, res, id, quality) {
    const started = Date.now();
    const effectiveQuality = quality || recallQuality(req, id);
    const level = sourceLevel(effectiveQuality, req);
    let source = cachedStreamSource(id, level);
    if (!source) {
      try { source = await playbackSource(id, level); rememberStreamSource(id, level, source); }
      catch (error) {
        const hit = cachedFallback(id);
        if (hit) return serveLocalFile(req, res, hit.file, MIME[hit.container]);
        return sendStrict(res, error);
      }
    }
    const plan = planFor(req, source, effectiveQuality, level);
    const fp = sourceFingerprint(source);
    if (plan.container === 'source') {
      const ext = sourceExt(source), cachedFile = path.join(audioDir, id + '.' + ext);
      const mime = source.mimeType || MIME[ext] || 'audio/mpeg';
      if (cacheReady(cachedFile, fp, ext, !req.headers.range)) return serveLocalFile(req, res, cachedFile, mime);
      if (req.method === 'GET') downloadSourceToCache(source, id, ext);
      try { return await sendAudio(source, req, res, {contentType: mime}); }
      catch (error) {
        record('stream', 'failed', {started, format: ext, error});
        if (!res.headersSent) {
          const hit = cachedFallback(id);
          if (hit) return serveLocalFile(req, res, hit.file, MIME[hit.container]);
        }
        throw error;
      }
    }
    const container = plan.container, key = id + '.' + container, cachedFile = path.join(audioDir, key);
    if (cacheReady(cachedFile, fp, container, !req.headers.range)) return serveLocalFile(req, res, cachedFile, MIME[container]);
    if (plan.blocking) {
      try { return serveLocalFile(req, res, await (transcodeJobs.get(key) || startTranscode(source, id, container)).promise, MIME[container]); }
      catch (error) {
        const hit = cachedFallback(id);
        if (hit) return serveLocalFile(req, res, hit.file, MIME[hit.container]);
        record('stream', 'failed', {started, format: container, httpStatus: 502, error});
        return json(res, 502, {error: '转码失败'});
      }
    }
    const running = transcodeJobs.get(key);
    if (running) {
      try { return serveLocalFile(req, res, await running.promise, MIME[container]); }
      catch (error) {
        record('stream', 'failed', {started, format: container, httpStatus: 502, error});
        return json(res, 502, {error: error.message});
      }
    }
    const job = startTranscode(source, id, container);
    res.writeHead(200, {'Content-Type': MIME[container] || 'audio/mpeg', 'Cache-Control': 'no-store'});
    job.attach(res);
    return undefined;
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
    if (wantsHtml && !/djay/i.test(ua) && !isLoopback) {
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
          await run(() => commitCatalogWrite({...base, op: 'like', trackId: tid, liked: req.method !== 'DELETE'}));
        }
        return json(res, 200, {status: 'ok'}), true;
      }
      if ((createRoute || v2CreateRoute) && (req.method === 'POST' || req.method === 'PUT')) {
        const created = await run(() => commitCatalogWrite({...base, op: 'create', name: title}));
        const pl = playlistBody(await readCreatedPlaylist(created.id));
        if (v2CreateRoute) {
          const ts = '2024-01-01T00:00:00.000Z';
          return json(res, 200, {id: pl.uuid, itemType: 'PLAYLIST', addedAt: ts, lastModifiedAt: ts, name: pl.title, parent: null, data: pl}), true;
        }
        return json(res, 201, pl), true;
      }
      if (playlistRoute) {
        const id = stripPlaylistPrefix(decodeURIComponent(playlistRoute[1])), pid = rawPid(id);
        if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
          await run(() => commitCatalogWrite({...base, op: 'update', playlistId: pid, catalogPlaylistId: id, name: title}));
          return json(res, 200, playlistBody(await readCreatedPlaylist(id))), true;
        }
        if (req.method === 'DELETE') {
          await run(() => commitCatalogWrite({...base, op: 'delete', playlistId: pid, catalogPlaylistId: id}));
          return json(res, 200, {deleted: true}), true;
        }
      }
      if (itemsRoute && req.method === 'POST') {
        const id = stripPlaylistPrefix(decodeURIComponent(itemsRoute[1]));
        const trackIds = parseTrackIds(body.trackIds ?? body.trackId ?? q?.get('trackIds') ?? q?.get('trackId'));
        const r = await run(() => commitCatalogWrite({...base, op: 'add', playlistId: rawPid(id), catalogPlaylistId: id, trackIds}));
        return json(res, 200, {version: Date.now(), itemIds: [], totalNumberOfItems: Number.isFinite(r.count) ? r.count : null, changed: Number.isFinite(r.added) ? r.added : null}), true;
      }
      if (itemRoute && req.method === 'DELETE') {
        const id = stripPlaylistPrefix(decodeURIComponent(itemRoute[1])), ref = decodeURIComponent(itemRoute[2]);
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

  async function route(req, res) {
    const url = new URL(req.url, 'https://' + (req.headers.host || 'api.tidal.com'));
    log('[tidal] ' + req.method + ' ' + url.pathname.split('/')[1]);
    let p = url.pathname.replace(/^\/v\d+/, '');
    if (p.length > 1 && p.endsWith('/')) p = p.replace(/\/+$/, '');
    const q = url.searchParams;
    const limit = Number(q.get('limit') ?? (p.startsWith('/search') ? 25 : 50));
    const offset = Number(q.get('offset') ?? 0);
    const chartId = chartIdOf(primary);
    const readOnly = req.method === 'GET' || req.method === 'HEAD';

    if (url.pathname === '/__version') return json(res, 200, {pid: process.pid, audioDir, provider: primary});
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
    if (['/moods', '/notifications', '/questionnaires', '/pages', '/genres', '/featured', '/filters'].includes(p)
        || /^\/(featured|filters)\//.test(p)) return json(res, 200, emptyPage(limit, offset));

    if (p === '/me/tracks' || p === '/me/recent/played/tracks' || p === '/me/recommendations') {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        const result = await gw.runWithAccount(() => catalog.likedTracks(uid, {limit, offset}), true);
        return json(res, 200, {limit, offset, totalNumberOfItems: result.totalNumberOfItems, items: result.items.map((row) => ({type: 'track', cut: null, addedAt: row?.created || '2024-01-01T00:00:00.000+0000', item: unwrapTrack(row)}))});
      } catch (error) { return sendStrict(res, error); }
    }

    const albumOne = /^\/albums\/([^/]+)$/.exec(p);
    if (albumOne) {
      const key = decodeURIComponent(albumOne[1]);
      try { if (typeof catalog.album === 'function') return json(res, 200, await catalog.album(key)); } catch {}
      return json(res, 200, {id: key, title: '', numberOfTracks: 0, duration: 0, artists: [], items: []});
    }
    const artistOne = /^\/artists\/([^/]+)$/.exec(p);
    if (artistOne) {
      const key = decodeURIComponent(artistOne[1]);
      try { if (typeof catalog.artist === 'function') return json(res, 200, await catalog.artist(key)); } catch {}
      return json(res, 200, {id: key, name: '', picture: null});
    }

    if (p === '/favorites/tracks' || /^\/users\/[^/]+\/favorites\/tracks$/.test(p)) {
      if (!readOnly) {
        if (await dispatchWrite(req, res, p, q)) return;
        return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      }
      const uid = gw.accountUid();
      if (!uid) return json(res, 401, {error: '未登录', code: 'login_required'});
      if (typeof catalog.likedTracks !== 'function') return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const result = await gw.cachedLikedWindow(uid, limit, offset, requestSignal(req, res));
        return json(res, 200, {...result, items: result.items.map((entry) => ({created: '2024-01-01T00:00:00.000+0000', ...(entry?.item ? {type: 'track', cut: null} : {}), item: unwrapTrack(entry)}))});
      } catch (error) { return sendStrict(res, error); }
    }

    if (p === '/favorites/ids' || /^\/users\/[^/]+\/favorites\/ids$/.test(p)) {
      return json(res, 200, {TRACK: [], ALBUM: [], ARTIST: [], PLAYLIST: [], VIDEO: [], MIX: []});
    }
    if (/^\/my-collection\/playlists\/folders(?:\/|$)/.test(p)) {
      if (!readOnly) {
        if (await dispatchWrite(req, res, p, q)) return;
        return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      }
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        const rows = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res));
        const ts = '2024-01-01T00:00:00.000Z';
        const items = rows.items.map((row) => {
          const data = playlistBody(row);
          return {id: data.uuid, itemType: 'PLAYLIST', addedAt: ts, lastModifiedAt: ts, name: data.title || '歌单', parent: null, data};
        });
        return json(res, 200, {lastModifiedAt: ts, totalNumberOfItems: definedTotal(rows.totalNumberOfItems, rows.total, items.length), items});
      } catch (error) { return sendStrict(res, error); }
    }

    const userFav = /^\/users\/[^/]+\/favorites\/(albums|artists|videos|mixes|playlists)$/.exec(p);
    if (userFav) {
      if (userFav[1] !== 'playlists') return json(res, 200, emptyPage(limit, offset));
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        const r = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res));
        return json(res, 200, {limit, offset, totalNumberOfItems: definedTotal(r.totalNumberOfItems, r.total, r.items.length), items: r.items.map((row) => ({created: '2024-01-01T00:00:00.000+0000', type: 'PLAYLIST', cut: null, item: playlistBody(row)}))});
      } catch (error) { return sendStrict(res, error); }
    }
    if (/^\/favorites\/(albums|playlists|artists|videos|mixes)$/.test(p)) return json(res, 200, emptyPage(limit, offset));

    if ((p === '/search' || /^\/search\//.test(p)) && !readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
    if (p === '/search' && q.get('types')) {
      const wanted = String(q.get('types')).toUpperCase().split(',').map((s) => s.trim()).filter(Boolean);
      const out = {artists: emptyPage(limit, offset), albums: emptyPage(limit, offset), tracks: emptyPage(limit, offset), playlists: emptyPage(limit, offset), videos: emptyPage(limit, offset)};
      const searchQ = new URLSearchParams({query: q.get('query') || '', limit: String(limit), offset: String(offset)});
      if (wanted.includes('TRACKS')) {
        const t = await gw.cachedRead('search', '', limit, offset, 'tracks:' + (q.get('query') || ''), () => catalog.search('/search/tracks', searchQ), requestSignal(req, res));
        out.tracks = {...t, items: t.items.map(trackBody)};
      }
      if (wanted.includes('PLAYLISTS')) {
        const pl = await gw.cachedRead('search', '', limit, offset, 'playlists:' + (q.get('query') || ''), () => catalog.search('/search/playlists', searchQ), requestSignal(req, res));
        out.playlists = {...pl, items: pl.items.map(playlistBody)};
      }
      return json(res, 200, out);
    }

    const searchMatch = /^\/search(\/tracks|\/playlists|\/albums|\/artists|\/videos)?$/.exec(p);
    if (searchMatch) {
      const kind = (searchMatch[1] || '').slice(1) || 'tracks';
      if (kind === 'albums' || kind === 'artists' || kind === 'videos') return json(res, 200, emptyPage(limit, offset));
      const result = await gw.cachedRead('search', '', limit, offset, kind + ':' + (q.get('query') || q.get('q') || ''), () => catalog.search(kind === 'playlists' ? '/search/playlists' : '/search/tracks', q), requestSignal(req, res));
      if (kind === 'tracks') result.items = result.items.map(trackBody);
      else if (kind === 'playlists') result.items = result.items.map(playlistBody);
      return json(res, 200, result);
    }

    if (!readOnly && await dispatchWrite(req, res, p, q)) return;

    if (/^\/users\/[^/]+\/playlistsAndFavoritePlaylists$/.test(p)) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        const rows = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res));
        const wrapped = rows.items.map((row) => ({
          type: 'USER_CREATED', created: '2024-01-01T00:00:00.000+0000', cut: null, item: playlistBody(row),
        }));
        return json(res, 200, pagePreservingNull(wrapped, definedTotal(rows.totalNumberOfItems, rows.total, wrapped.length), limit, offset));
      } catch (error) { return sendStrict(res, error); }
    }
    if (p === '/playlists' || /^\/users\/[^/]+\/playlists$/.test(p)) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        const rows = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res));
        return json(res, 200, pagePreservingNull(rows.items.map(playlistBody), definedTotal(rows.totalNumberOfItems, rows.total, rows.items.length), limit, offset));
      } catch (error) { return sendStrict(res, error); }
    }

    const meLibrary = /^\/me\/library\/(songs|albums|artists|playlists|recently-added)$/.exec(p);
    if (meLibrary) {
      const kind = meLibrary[1];
      const wrap = (item, type, createdAt) => ({type, cut: null, addedAt: createdAt || '2024-01-01T00:00:00.000+0000', item});
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {code: 'LOGIN_REQUIRED'});
        if (kind === 'songs' || kind === 'recently-added') {
          const r = await gw.cachedLikedWindow(uid, limit, offset, requestSignal(req, res));
          return json(res, 200, {limit, offset, totalNumberOfItems: r.totalNumberOfItems, items: r.items.map((row) => wrap(unwrapTrack(row), 'track', row?.created))});
        }
        if (kind === 'playlists') {
          const r = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res));
          return json(res, 200, {limit, offset, totalNumberOfItems: r.totalNumberOfItems, items: r.items.map((row) => wrap(playlistBody(row), 'PLAYLIST'))});
        }
        return json(res, 200, emptyPage(limit, offset));
      } catch (error) { return sendStrict(res, error); }
    }

    const list = /^\/playlists\/([^/]+)(\/items|\/tracks)?$/.exec(p);
    if (list) {
      const id = decodeURIComponent(list[1]), sub = list[2] || '';
      const placeholder = {uuid: 'chart', title: '热门', numberOfTracks: 0, description: '', duration: 0, image: null, type: 'PLAYLIST', publicPlaylist: true, url: '', creator: {id: 1, name: primary}};
      if (id === 'chart') {
        if (strictCatalog) return json(res, 200, sub ? emptyPage(limit, offset) : placeholder);
        if (sub) {
          if (offset > 0 || !chartId) return json(res, 200, emptyPage(limit, offset));
          const items = await catalog.playlistTracks(chartId, {limit, offset: 0});
          return json(res, 200, {...items, items: items.items.map(sub === '/tracks' ? unwrapTrack : wrapTrack)});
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
          return json(res, 200, {...items, items: items.items.map(sub === '/tracks' ? unwrapTrack : wrapTrack)});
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
        if (sub) {
          const items = await gw.cachedPlaylistWindow(id, limit, offset, requestSignal(req, res), {fallbackQuery: sub});
          return json(res, 200, {...items, items: items.items.map(sub === '/tracks' ? unwrapTrack : wrapTrack)});
        }
        return json(res, 200, playlistBody(await gw.cachedRead('playlist', id, 1, 0, 'meta', () => gw.runWithPlaylistOwner(id, () => catalog.playlist(id)), requestSignal(req, res))));
      } catch (error) { return sendStrict(res, error); }
    }

    if (/^\/tracks\/([^/]+)\/radio$/.test(p)) {
      try {
        const r = chartId ? await catalog.playlistTracks(chartId, {limit, offset}) : emptyPage(limit, offset);
        return json(res, 200, {limit, offset, totalNumberOfItems: r.totalNumberOfItems, items: r.items.map((e) => ({item: unwrapTrack(e), type: 'track', cut: null, source: 'radio'}))});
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
        try { items.push(trackBody(await catalog.track(tid))); } catch {}
      }
      return json(res, 200, page(items, items.length, limit, offset));
    }
    const detail = /^\/tracks\/([^/]+)$/.exec(p);
    if (detail) return json(res, 200, trackBody(await catalog.track(decodeURIComponent(detail[1]))));

    const info = /^\/tracks\/([^/]+)\/playbackinfo(?:postpaywall)?$/.exec(p);
    if (info) {
      const id = decodeURIComponent(info[1]), quality = requestedQuality(req);
      const level = sourceLevel(quality, req);
      let source;
      try { source = await playbackSource(id, level); rememberStreamSource(id, level, source); }
      catch (error) {
        if (error?.code === 'PLAYBACK_UNAVAILABLE' || error?.code === 'playback_unavailable') return sendStrict(res, error);
        const hit = cachedFallback(id);
        if (!hit) return sendStrict(res, error);
        source = {url: '', mimeType: MIME[hit.container], format: hit.container, bitrate: hit.container === 'flac' ? 999000 : 320000, cachedOnly: true};
      }
      const track = trackBody(await catalog.track(id));
      let plan = planFor(req, source, quality, level);
      if (source.cachedOnly) plan = {container: source.format, declared: plan.declared, blocking: false};
      rememberPlan(req, id, quality);
      if (!source.cachedOnly && source.url && /^https?:\/\//i.test(source.url)) {
        const fp = sourceFingerprint(source);
        if (plan.container === 'source') {
          const ext = sourceExt(source);
          if (!cacheReady(path.join(audioDir, id + '.' + ext), fp, ext)) downloadSourceToCache(source, id, ext);
        } else {
          const key = id + '.' + plan.container;
          if (!transcodeJobs.has(key) && !cacheReady(path.join(audioDir, key), fp, plan.container)) startTranscode(source, id, plan.container);
        }
      }
      return json(res, 200, {
        trackId: track.id, audioQuality: plan.declared, audioMode: 'STEREO', audioModes: ['STEREO'],
        manifestMimeType: 'application/vnd.tidal.bts', manifest: manifestFor(id, source, plan.container), assetPresentation: 'FULL',
      });
    }

    const stream = /^\/stream\/(?:p\/[^/]+\/)?([^/]+)$/.exec(p);
    if (stream) return serveStream(req, res, decodeURIComponent(stream[1]).replace(/\.(m4a|mp4|flac|mp3)$/i, ''), requestedQuality(req));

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

  return async function handler(req, res) {
    try {
      if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return json(res, 405, {error: '仅支持读取与歌单写操作'});
      await route(req, res);
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      const status = error.status || 502;
      log('[error] ' + status);
      json(res, status, {error: status === 502 ? '上游服务或媒体暂时不可用' : error.message});
    }
  };
}

function createGatewayServer(options) {
  const server = https.createServer({key: fs.readFileSync(options.key), cert: fs.readFileSync(options.cert)}, createTidalGateway(options));
  server.on('tlsClientError', (error) => { if (process.env.TIDAL_GATEWAY_LOG) fs.appendFile(process.env.TIDAL_GATEWAY_LOG, 'tls ' + error.message + '\n', () => {}); });
  return server;
}

module.exports = {createTidalGateway, createGatewayServer, trackBody, playlistBody, pruneAudioCache};
