'use strict';

// SoundCloud 入口：把任意已加载音乐插件挂到 DJ 软件内置的 SoundCloud 通道（rekordbox / djay / Serato）。

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const {spawn: nodeSpawn} = require('node:child_process');
const os = require('node:os');
const nodePath = require('node:path');
const {Readable} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {sendAudio} = require('../../host/catalog/media');
const {commitCatalogWrite, providerStatus} = require('../../host/catalog/write');
const {createAudioSettingsStore} = require('../../host/catalog/audio-settings');
const shared = require('./shared');

const {sendJson: json, coverUrl, proxyCover, serveLocalFile, assertBitrate, resolveFfmpeg,
  detectAacEncoder, requestSignal, readJsonBody, normalizeBridgeClient, clientFromOAuth,
  trackMeta, copyPlaylistMeta, resolvePrimaryProvider, createFileLogger,
  createLoginGate, maybeServeLoginGatePage, appLabelForRedirect, handoffPage, isTrackUnavailable, createGatewayHelpers} = shared;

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

const MP3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_SAMPLERATES = [44100, 48000, 32000, 0];

function id3v2Length(buf) {
  if (buf.length < 10 || buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return 0;
  const footer = (buf[5] & 0x10) ? 10 : 0;
  return 10 + footer + (((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f));
}

function parseMp3Frame(buf, pos) {
  if (pos + 4 > buf.length || buf[pos] !== 0xff || (buf[pos + 1] & 0xe0) !== 0xe0) return null;
  const ver = (buf[pos + 1] >> 3) & 3;
  const layer = (buf[pos + 1] >> 1) & 3;
  const brIdx = (buf[pos + 2] >> 4) & 0xf;
  const srIdx = (buf[pos + 2] >> 2) & 3;
  const pad = (buf[pos + 2] >> 1) & 1;
  if (ver !== 3 || layer !== 1 || brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const bitrate = MP3_BITRATES[brIdx] * 1000;
  const sampleRate = MP3_SAMPLERATES[srIdx];
  const length = Math.floor((144 * bitrate) / sampleRate) + pad;
  if (length < 24 || pos + length > buf.length) return null;
  return {sampleRate, bitrate, length, duration: 1152 / sampleRate};
}

function inspectMp3SampleRate(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(16);
    if (fs.readSync(fd, head, 0, 16, 0) < 10) return null;
    const start = id3v2Length(head);
    const probe = Buffer.alloc(16384);
    const n = fs.readSync(fd, probe, 0, probe.length, start);
    const slice = probe.subarray(0, n);
    for (let i = 0; i + 4 <= slice.length; i += 1) {
      const f = parseMp3Frame(slice, i);
      if (f && (i + f.length + 4 > slice.length || parseMp3Frame(slice, i + f.length))) return f.sampleRate;
    }
    return null;
  } catch { return null; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
}

function mp3ByteRanges(file, targetBytes = 400000) {
  const buf = fs.readFileSync(file);
  const totalSize = buf.length;
  const ranges = [];
  let pos = id3v2Length(buf);
  let foundFrame = false;
  while (pos + 4 <= buf.length && pos < id3v2Length(buf) + 16384) {
    const f = parseMp3Frame(buf, pos);
    if (f) { foundFrame = true; break; }
    pos += 1;
  }
  if (!foundFrame) {
    for (let off = 0; off < totalSize; off += targetBytes) {
      const len = Math.min(targetBytes, totalSize - off);
      ranges.push({offset: off, length: len, duration: Math.max(0.5, len / 40000)});
    }
    return ranges;
  }
  const firstFramePos = pos;
  let segStart = 0, segDur = 0;
  while (pos + 4 <= totalSize) {
    const f = parseMp3Frame(buf, pos);
    if (!f) { pos += 1; continue; }
    const nextPos = pos + f.length;
    const audioBase = segStart === 0 ? firstFramePos : segStart;
    if (pos > segStart && nextPos - audioBase > targetBytes && segDur > 0) {
      ranges.push({offset: segStart, length: pos - segStart, duration: segDur});
      segStart = pos;
      segDur = 0;
    }
    segDur += f.duration;
    pos = nextPos;
  }
  if (segStart < totalSize) {
    ranges.push({offset: segStart, length: totalSize - segStart, duration: Math.max(0.5, segDur || (totalSize - segStart) / 40000)});
  }
  return ranges;
}

function createSoundCloudGateway({services, providerName, audioDir, log: logPath = process.env.SOUNDCLOUD_GATEWAY_LOG, spawnImpl} = {}) {
  const spawn = spawnImpl || nodeSpawn;
  const ffmpegBin = resolveFfmpeg();
  const primary = resolvePrimaryProvider(services, providerName);
  const {catalog, provider} = services.servicesFor(primary, true);
  const libraryCache = services.catalogCache || null;
  const gw = createGatewayHelpers({services, primary, catalog, libraryCache, cacheScope: 'sc'});
  const audioSettings = services.audioSettings || createAudioSettingsStore();
  const loginGate = createLoginGate({services, provider: primary});
  const log = createFileLogger(logPath);

  // O(1) 双向映射：按实体（track / playlist）独立分表并压在正 31 位整数区间（1..2147483647）防 Serato int32 溢出，
  // 持久化到 shared/state 目录，重启网关或重启电脑后历史歌单/曲目不会 404，且兼容反查历史无符号映射。
  const idStoreBase = audioDir || services.sharedDir || services.stateDir || null;
  const idStorePath = idStoreBase ? nodePath.join(idStoreBase, 'sc-ids-' + primary + '.json') : null;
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
    } catch (error) { if (error.code !== 'ENOENT') log('[ids] 载入失败：' + error.message); }
  }
  let idSaveTimer = null;
  function writeIdStoreNow() {
    if (!idStorePath) return;
    try {
      const dir = nodePath.dirname(idStorePath);
      fs.mkdirSync(dir, {recursive: true});
      const tmp = idStorePath + '.' + process.pid + '.tmp';
      const payload = {
        v: 2,
        tracks: Object.fromEntries(maps.track.f),
        playlists: Object.fromEntries(maps.playlist.f),
        ...(legacyRev.size ? {legacy: Object.fromEntries(legacyRev)} : {}),
      };
      fs.writeFileSync(tmp, JSON.stringify(payload), {mode: 0o644});
      fs.renameSync(tmp, idStorePath);
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        try { const owner = fs.statSync(dir); fs.chownSync(idStorePath, owner.uid, owner.gid); } catch {}
      }
    } catch (error) { log('[ids] 保存失败：' + error.message); }
  }
  function persistIds() {
    if (!idStorePath || idSaveTimer) return;
    idSaveTimer = setTimeout(() => { idSaveTimer = null; writeIdStoreNow(); }, 150);
    idSaveTimer.unref?.();
  }

  function numericId(raw, kind = 'track') {
    const bucket = kind === 'playlist' ? maps.playlist : maps.track;
    const key = String(raw), known = bucket.f.get(key);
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
  function resolveClientTrack(value) {
    const id = String(parseRef(value).id), hit = lookupRawId(id, 'track');
    if (hit !== undefined) return hit;
    if (/^-?\d+$/.test(id)) throw Object.assign(new Error('未知曲目'), {status: 404, code: 'not_found'});
    return id;
  }

  const uidOf = () => gw.accountUid() || '1';
  const transcodingOf = (numeric, duration, mode) => (mode === 'hls'
    ? {url: PARTNER_HOST + '/media/' + numeric + '/hls?__p=' + encodeURIComponent(primary), preset: 'aac_160k', duration, snipped: false, format: {protocol: 'hls', mime_type: 'audio/mp4'}}
    : {url: PARTNER_HOST + '/media/' + numeric + '/progressive?__p=' + encodeURIComponent(primary), preset: 'mp3_128k', duration, snipped: false, format: {protocol: 'progressive', mime_type: 'audio/mpeg'}});

  function artworkUrl(rawCover) {
    const resolved = coverUrl(rawCover);
    // 经本桥 HTTPS 反代并带 -large.jpg 后缀，规避 ATS / image/jpg 并兼容 djay/rekordbox/Serato 的 -t500x500 改写。
    return resolved ? PARTNER_HOST + '/images/n2_' + Buffer.from(resolved, 'utf8').toString('hex') + '-large.jpg' : null;
  }

  function trackBody(track) {
    const numeric = numericId(String(track.id), 'track');
    const duration = Number(track.durationMs ?? track.duration ?? 0);
    const hls = PARTNER_HOST + '/v2/tracks/' + numeric + '/p/' + encodeURIComponent(primary) + '/hls.m3u8';
    const urn = 'soundcloud:tracks:' + numeric;
    const artistName = track.artists?.[0]?.name || 'bridge';
    const artistId = hashId('artist:' + (track.artists?.[0]?.id || artistName));
    const meta = trackMeta(track);
    const hlsTc = transcodingOf(numeric, duration, 'hls');
    return {
      id: numeric, uid: String(numeric), kind: 'track', urn, title: track.title,
      duration, full_duration: duration, created_at: '2020-01-01T00:00:00Z', display_date: '2020-01-01T00:00:00Z',
      user: {id: artistId, kind: 'user', urn: 'soundcloud:users:' + artistId, username: artistName, permalink_url: 'https://soundcloud.com/bridge'},
      artists: (Array.isArray(track.artists) ? track.artists : []).map((a) => ({id: a?.id != null ? String(a.id) : null, name: a?.name ? String(a.name) : ''})),
      ...meta, artwork_url: artworkUrl(track.album?.cover),
      waveform_url: PARTNER_HOST + '/v2/tracks/' + numeric + '/waveform',
      genre: track.album?.title || '', tag_list: '', hls_hq: hls, hls_sq: hls,
      stream_url: 'https://api.soundcloud.com/v2/tracks/' + numeric + '/stream',
      media_href: PARTNER_HOST + '/tracks/' + urn + '/play',
      policy: 'ALLOW', access: meta.availability === 'unavailable' ? 'blocked' : (meta.availability === 'preview' ? 'preview' : 'playable'),
      monetization_model: 'SUB_HIGH_TIER', track_authorization: 'local',
      transcoding: hlsTc, media: {transcoding: hlsTc, transcodings: [hlsTc, transcodingOf(numeric, duration, 'progressive')]},
      streamable: meta.availability !== 'unavailable', downloadable: false, embeddable_by: 'all',
      license: 'all-rights-reserved', permalink_url: 'https://soundcloud.com/bridge/tracks/' + numeric,
    };
  }

  function playlistBody(row, tracks, {fixedNumeric} = {}) {
    const numeric = fixedNumeric ?? numericId(String(row.id), 'playlist');
    const creatorId = hashId('creator:' + (row.creator?.name || 'unknown'));
    const mapped = Array.isArray(tracks) ? tracks.map(trackBody) : [];
    return copyPlaylistMeta({
      id: numeric, kind: 'playlist', urn: 'soundcloud:playlists:' + numeric,
      title: row.title, description: row.description || '',
      track_count: row.trackCount ?? mapped.length,
      duration: mapped.reduce((sum, item) => sum + Number(item.duration || 0), 0),
      is_album: false, playlist_type: 'playlist', set_type: 'playlist', sharing: 'public',
      artwork_url: artworkUrl(row.cover),
      created_at: '2020-01-01T00:00:00Z', display_date: '2020-01-01T00:00:00Z', last_modified: '2020-01-01T00:00:00Z',
      permalink_url: 'https://soundcloud.com/local/sets/' + numeric,
      user: {id: creatorId, kind: 'user', urn: 'soundcloud:users:' + creatorId, username: row.creator?.name || '本地桥', permalink_url: 'https://soundcloud.com/local'},
      tracks: mapped,
    }, row);
  }

  const hlsJobs = new Map(), mp3Jobs = new Map();
  const cacheBase = audioDir || nodePath.join(os.tmpdir(), 'dj-bridge-hls');
  const hlsRoot = nodePath.join(cacheBase, 'hls-fmp4', primary);
  const mp3Root = nodePath.join(cacheBase, 'sc-mp3', primary);

  const MEDIA_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

  const runFfmpeg = (args) => new Promise((resolve, reject) => {
    const ff = spawn(ffmpegBin, args, {stdio: ['ignore', 'ignore', 'pipe']});
    let err = '';
    ff.stderr.on('data', (c) => { err += c.toString().slice(0, 400); });
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg ' + code + ' ' + err))));
  });

  async function runFfmpegFromSource(source, buildArgs, tmpDir) {
    if (spawnImpl || !/^https?:\/\//i.test(String(source?.url || ''))) {
      return runFfmpeg(buildArgs(source.url));
    }
    const response = await fetch(source.url, {headers: {'User-Agent': MEDIA_UA, Accept: '*/*'}, signal: AbortSignal.timeout(60_000)});
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('upstream ' + response.status);
    }
    const isMp4 = /mp4|m4a/i.test(source.mimeType || '') || source.format === 'm4a';
    if (isMp4) {
      const tmpIn = nodePath.join(tmpDir, 'src-' + crypto.randomBytes(4).toString('hex') + '.m4a');
      try {
        await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(tmpIn, {mode: 0o600}));
        return await runFfmpeg(buildArgs(tmpIn));
      } finally { fs.rmSync(tmpIn, {force: true}); }
    }
    const ff = spawn(ffmpegBin, buildArgs('pipe:0'), {stdio: ['pipe', 'ignore', 'pipe']});
    let err = '';
    ff.stderr.on('data', (c) => { err += c.toString().slice(0, 400); });
    ff.stdin.on('error', () => {});
    const exitPromise = new Promise((resolve, reject) => {
      ff.on('error', reject);
      ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg ' + code + ' ' + err))));
    });
    const feedPromise = pipeline(Readable.fromWeb(response.body), ff.stdin).catch((e) => {
      try { ff.stdin.end(); } catch {}
      return e;
    });
    const [feedErr] = await Promise.all([feedPromise, exitPromise]);
    if (feedErr instanceof Error && feedErr.code !== 'EPIPE' && feedErr.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw feedErr;
  }

  async function ensureHls(id, source, level = 'exhigh') {
    const dir = nodePath.join(hlsRoot, level, String(id));
    const playlist = nodePath.join(dir, 'index.m3u8'), mediaFile = nodePath.join(dir, 'stream.m4s');
    const jobKey = level + ':' + id;
    if (fs.existsSync(playlist) && fs.existsSync(mediaFile)) return playlist;
    if (hlsJobs.has(jobKey)) return hlsJobs.get(jobKey);
    const job = (async () => {
      fs.mkdirSync(dir, {recursive: true});
      const tmpPl = playlist + '.part', tmpSeg = nodePath.join(dir, 'stream.part.m4s');
      try {
        await runFfmpegFromSource(source, (input) => ['-y', '-loglevel', 'error', '-i', input, '-vn',
          '-c:a', spawnImpl ? 'aac' : detectAacEncoder(ffmpegBin), '-b:a', '256k', '-f', 'hls',
          '-hls_time', '10', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
          '-hls_flags', 'single_file', '-hls_list_size', '0', '-hls_segment_filename', tmpSeg, tmpPl], dir);
        fs.renameSync(tmpSeg, mediaFile);
        fs.writeFileSync(tmpPl, fs.readFileSync(tmpPl, 'utf8')
          .replace(/URI="stream\.part\.m4s"/g, 'URI="segment/stream.m4s"')
          .replace(/^stream\.part\.m4s$/gm, 'segment/stream.m4s'));
        fs.renameSync(tmpPl, playlist);
        return playlist;
      } catch (error) { fs.rmSync(tmpPl, {force: true}); fs.rmSync(tmpSeg, {force: true}); throw error; }
    })();
    hlsJobs.set(jobKey, job);
    job.catch(() => {}).finally(() => hlsJobs.delete(jobKey));
    return job;
  }

  function isReadyDjayMp3(file) {
    try {
      if (fs.statSync(file).size <= 4096) return false;
      if (spawnImpl) return true;
      return inspectMp3SampleRate(file) === 44100;
    } catch { return false; }
  }

  async function ensureMp3(id, source, level = 'exhigh') {
    const dir = nodePath.join(mp3Root, level);
    fs.mkdirSync(dir, {recursive: true});
    const target = nodePath.join(dir, String(id) + '.mp3');
    const jobKey = level + ':' + id;
    if (isReadyDjayMp3(target)) return target;
    if (mp3Jobs.has(jobKey)) return mp3Jobs.get(jobKey);
    const isMp3 = /mpeg|mp3/i.test(source.mimeType || '') || source.format === 'mp3';
    const encodeArgs = ['-ar', '44100', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '320k'];
    const job = (async () => {
      const temp = target + '.part';
      const resampled = target + '.44k.part';
      try {
        if (!spawnImpl && isMp3 && /^https?:\/\//i.test(String(source?.url || ''))) {
          const response = await fetch(source.url, {headers: {'User-Agent': MEDIA_UA, Accept: '*/*'}, signal: AbortSignal.timeout(60_000)});
          if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error('upstream ' + response.status); }
          await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temp, {mode: 0o644}));
          if (fs.statSync(temp).size <= 4096) throw new Error('empty audio');
          // djay Pro 的 ARHLSMP3Decoder 仅稳定解码 44.1 kHz MP3；98% 的 44.1kHz 曲目直接落盘，仅对 48kHz 等异采样率曲目重采样。
          if (inspectMp3SampleRate(temp) !== 44100) {
            await runFfmpeg(['-y', '-loglevel', 'error', '-i', temp, '-vn', ...encodeArgs, '-f', 'mp3', resampled]);
            fs.rmSync(temp, {force: true});
            fs.renameSync(resampled, target);
          } else {
            fs.renameSync(temp, target);
          }
        } else {
          await runFfmpegFromSource(source, (input) => ['-y', '-loglevel', 'error', '-i', input, '-vn', ...encodeArgs, '-f', 'mp3', temp], dir);
          fs.renameSync(temp, target);
        }
        return target;
      } catch (error) {
        fs.rmSync(temp, {force: true});
        fs.rmSync(resampled, {force: true});
        throw error;
      }
    })();
    mp3Jobs.set(jobKey, job);
    job.catch(() => {}).finally(() => mp3Jobs.delete(jobKey));
    return job;
  }

  function userBody() {
    const uid = uidOf(), account = gw.currentAccount() || {};
    const name = account.nickname || account.nick || account.name || ('bridge-' + primary);
    const product = {id: 'go-plus', name: 'SoundCloud Go+'};
    return {
      id: Number(uid) || 1, kind: 'user', urn: 'soundcloud:users:' + uid, username: name, permalink: name,
      permalink_url: 'https://soundcloud.com/' + uid, full_name: name, first_name: name, last_name: '',
      country: 'CN', country_code: 'CN', avatar_url: '', description: '',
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
  const checkPlayable = (raw) => isTrackUnavailable(catalog, raw, (fn) => gw.runWithPlaybackAccount(fn));

  // SoundCloud 协议最高输出 256k AAC (HLS fMP4) 或 320k MP3，无 FLAC 档位；
  // 全局选无损时优先取 exhigh（320k MP3），避免先拉 40MB+ FLAC 再压 AAC/MP3 拖慢或超时，不可用时再回落无损。
  const playbackOpts = () => {
    const q = audioSettings.get().quality;
    return {authenticated: Boolean(gw.playbackAccount() || gw.accountUid()), level: q === 'lossless' ? 'exhigh' : q, allowLow: audioSettings.allowLow()};
  };
  async function resolveScSource(raw, opts) {
    try {
      const source = await gw.runWithPlaybackAccount(() => provider.resolvePlayback(raw, opts));
      assertBitrate(source, {allowLow: opts.allowLow});
      return source;
    } catch (error) {
      if (opts.level === 'exhigh' && audioSettings.get().quality === 'lossless'
        && ['PLAYBACK_UNAVAILABLE', 'PLAYBACK_LOW_BITRATE'].includes(error?.code)) {
        const fallback = await gw.runWithPlaybackAccount(() => provider.resolvePlayback(raw, {...opts, level: 'lossless'}));
        assertBitrate(fallback, {allowLow: opts.allowLow});
        return fallback;
      }
      throw error;
    }
  }

  async function serveStream(req, res, numeric, forceMp3 = false) {
    const raw = rawId(numeric), opts = playbackOpts();
    const cacheBucket = gw.playbackCacheScope(opts.level);
    if (forceMp3) {
      const cached = nodePath.join(mp3Root, cacheBucket, String(raw) + '.mp3');
      if (isReadyDjayMp3(cached)) return serveLocalFile(req, res, cached, 'audio/mpeg');
    }
    if (await checkPlayable(raw)) return json(res, 403, {error: '曲目不可播放', code: 'playback_unavailable'});
    const source = await resolveScSource(raw, opts);
    const isMp3 = /mpeg|mp3/i.test(source.mimeType || '') || source.format === 'mp3';
    const isDjay = req._bridgeClient ? req._bridgeClient === 'djay' : /djay/i.test(String(req.headers['user-agent'] || ''));
    if (forceMp3 && (!isMp3 || isDjay)) return serveLocalFile(req, res, await ensureMp3(raw, source, cacheBucket), 'audio/mpeg');
    return sendAudio(source, req, res, source.mimeType ? {contentType: source.mimeType} : {});
  }

  function extractTrackRefs(value) {
    if (typeof value === 'string') return value.split(',').map((s) => s.trim()).filter(Boolean);
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const item of value) {
      if (item == null) continue;
      if (typeof item === 'object') {
        const ref = item.urn ?? item.id ?? item.track_id ?? item.trackId;
        if (ref != null && String(ref).trim()) out.push(String(ref).trim());
      } else if (String(item).trim()) {
        out.push(String(item).trim());
      }
    }
    return out;
  }

  async function dispatchLibraryWrite(req, res, p) {
    if (req.method === 'GET' || req.method === 'HEAD') return false;
    const createPath = p === '/playlists' || p === '/me/playlists' || p === '/users/me/playlists' || /^\/users\/[^/]+\/playlists$/.test(p);
    const playlistOne = /^\/playlists\/([^/]+)$/.exec(p);
    const playlistTracks = /^\/playlists\/([^/]+)\/tracks(?:\/([^/]+))?$/.exec(p);
    const likeTrack = /^\/(?:(?:me|users\/[^/]+)\/)?likes\/tracks\/([^/]+)$/.exec(p);
    const likePlaylist = /\/(?:likes|favorites)\/playlists(?:\/|$)/.test(p);
    const library = /^\/me\/library/.test(p) || p === '/collections' || /^\/experiences\//.test(p);
    if (!createPath && !playlistOne && !playlistTracks && !likeTrack && !likePlaylist && !library) return false;
    try {
      await gw.requireWriter();
      const body = await readJsonBody(req, {formFallback: true});
      const plBody = body.playlist && typeof body.playlist === 'object' ? body.playlist : body;
      const base = {
        provider, cache: libraryCache, catalog, providerName: primary,
        accountRevision: gw.accountRevision(), resolveTrackId: resolveClientTrack, log,
      };
      const run = (work) => gw.runWithAccount(work);
      if (likePlaylist || (library && !createPath)) { await run(() => commitCatalogWrite({...base, op: 'favoritePlaylist'})); return json(res, 200, {status: 'ok'}), true; }
      if (likeTrack) { await run(() => commitCatalogWrite({...base, op: 'like', trackId: decodeURIComponent(likeTrack[1]), liked: req.method !== 'DELETE'})); return json(res, 200, {status: 'ok'}), true; }
      if (createPath && req.method === 'POST') {
        const title = plBody.title || plBody.name || body.title || body.name;
        const created = await run(() => commitCatalogWrite({...base, op: 'create', name: title}));
        const initialRefs = extractTrackRefs(plBody.tracks ?? body.track_ids ?? body.trackIds);
        if (initialRefs.length) {
          await run(() => commitCatalogWrite({...base, op: 'add', playlistId: String(created.id), trackIds: initialRefs}));
        }
        let tracks = [];
        try { tracks = (await run(() => catalog.playlistTracks(String(created.id), {limit: 500, offset: 0})))?.items || []; } catch {}
        return json(res, 201, playlistBody({...created, trackCount: tracks.length || created.trackCount || 0}, tracks)), true;
      }
      if (playlistOne && (req.method === 'PUT' || req.method === 'PATCH')) {
        const id = rawId(parseRef(playlistOne[1]).id, 'playlist');
        const newTitle = plBody.title ?? plBody.name ?? body.title ?? body.name;
        const rawTracksField = plBody.tracks !== undefined ? plBody.tracks : body.tracks;
        const hasTracks = Array.isArray(rawTracksField);
        let updated = null;
        if (newTitle != null && String(newTitle).trim()) {
          updated = await run(() => commitCatalogWrite({...base, op: 'update', playlistId: id, name: String(newTitle)}));
        }
        if (hasTracks) {
          const curPage = await run(() => catalog.playlistTracks(id, {limit: 500, offset: 0}));
          const curRaw = (curPage?.items || []).map((t) => String(t.id));
          const curSet = new Set(curRaw);
          const wantedRefs = extractTrackRefs(rawTracksField);
          const wantedRaw = [];
          const wantedSet = new Set();
          for (const ref of wantedRefs) {
            const r = resolveClientTrack(ref);
            if (!wantedSet.has(r)) { wantedSet.add(r); wantedRaw.push(r); }
          }
          const toAdd = wantedRaw.filter((r) => !curSet.has(r));
          const toRemove = curRaw.filter((r) => !wantedSet.has(r));
          if (toAdd.length) {
            await run(() => commitCatalogWrite({...base, op: 'add', playlistId: id, trackIds: toAdd.map((r) => String(numericId(r, 'track')))}));
          }
          for (const r of toRemove) {
            await run(() => commitCatalogWrite({...base, op: 'remove', playlistId: id, trackId: String(numericId(r, 'track'))}));
          }
        }
        if (!updated && !hasTracks) {
          updated = await run(() => commitCatalogWrite({...base, op: 'update', playlistId: id, name: newTitle}));
        }
        let meta = updated || {id, title: newTitle || ''}, items = [];
        try {
          const [m, pg] = await Promise.all([
            run(() => catalog.playlist(id)),
            run(() => catalog.playlistTracks(id, {limit: 500, offset: 0})),
          ]);
          if (m) meta = m;
          items = pg?.items || [];
        } catch {}
        return json(res, 200, playlistBody(meta, items)), true;
      }
      if (playlistOne && req.method === 'DELETE') {
        const id = rawId(parseRef(playlistOne[1]).id, 'playlist');
        await run(() => commitCatalogWrite({...base, op: 'delete', playlistId: id}));
        return json(res, 200, {id, deleted: true}), true;
      }
      if (playlistTracks && req.method === 'POST') {
        const id = rawId(parseRef(playlistTracks[1]).id, 'playlist');
        const list = extractTrackRefs(body.track_ids ?? body.trackIds ?? plBody.tracks);
        const r = await run(() => commitCatalogWrite({...base, op: 'add', playlistId: id, trackIds: list}));
        return json(res, 200, {id, changed: Number.isFinite(r.added) ? r.added : null}), true;
      }
      if (playlistTracks && req.method === 'DELETE' && playlistTracks[2]) {
        const id = rawId(parseRef(playlistTracks[1]).id, 'playlist');
        const r = await run(() => commitCatalogWrite({...base, op: 'remove', playlistId: id, trackId: String(parseRef(playlistTracks[2]).id)}));
        return json(res, 200, {id, changed: Number.isFinite(r.removed) ? r.removed : null}), true;
      }
      return json(res, 405, {error: '不支持该请求方法', code: 'method_not_allowed'}), true;
    } catch (error) { return sendFailure(res, error), true; }
  }

  async function route(req, res, url) {
    const p = url.pathname;
    const path = p.replace(/^\/v2(?=\/)/, '').replace(/\/+$/, '') || '/';
    const q = url.searchParams;
    const limit = Number(q.get('limit') || 25), offset = Number(q.get('offset') || 0);
    const readOnly = req.method === 'GET' || req.method === 'HEAD';
    log('[sc] ' + req.method + ' ' + (req.headers.host || '') + p + url.search);

    if (await dispatchLibraryWrite(req, res, path)) return;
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
      return json(res, 200, {url: PARTNER_HOST + '/v2/tracks/' + media[1] + '/p/' + encodeURIComponent(primary) + (media[2] === 'hls' ? '/hls.m3u8' : '/stream.mp3')});
    }
    if (/^\/tracks\/([^/]+)\/(?:play\/)?beacons(?:&ts=\d+)?$/.test(path)) {
      if (['POST', 'PUT', 'PATCH'].includes(req.method)) req.resume();
      res.writeHead(204, {'Cache-Control': 'no-store'});
      return res.end();
    }

    const playCall = /^\/tracks\/([^/]+)\/play$/.exec(path);
    if (playCall) {
      if (!readOnly) return json(res, 405, {error: '不支持该请求方法', code: 'method_not_allowed'});
      const numeric = String(parseRef(playCall[1]).id), raw = rawId(numeric);
      if (await checkPlayable(raw)) return json(res, 403, {error: '曲目不可播放', code: 'playback_unavailable'});
      const ua = String(req.headers['user-agent'] || '');
      const isRekordbox = req._bridgeClient ? req._bridgeClient === 'rekordbox' : /rekordbox/i.test(ua);
      const isDjay = req._bridgeClient ? req._bridgeClient === 'djay' : /djay/i.test(ua);
      const prefix = PARTNER_HOST + '/v2/tracks/' + numeric + '/p/' + encodeURIComponent(primary);
      const streamUrl = prefix + '/stream.mp3', hlsUrl = prefix + (isDjay ? '/djay.m3u8' : '/hls.m3u8');
      const beaconUrl = PARTNER_HOST + '/tracks/' + numeric + '/play/beacons';
      const beacons = {play: beaconUrl, pause: beaconUrl, stop: beaconUrl, checkpoint: beaconUrl};
      if (isRekordbox) return json(res, 200, {media: {http: streamUrl, hls: '', rtmp: '', http_hq: '', preview_mp3_128_url: streamUrl, hls_hq: '', hls_sq: ''}, beacons});
      try {
        const sessionId = crypto.randomUUID();
        const trackObj = trackBody(await gw.runWithAccount(() => catalog.track(raw)));
        const opts = playbackOpts(), cacheBucket = gw.playbackCacheScope(opts.level);
        if (isDjay) {
          resolveScSource(raw, opts).then((src) => (src?.url ? ensureMp3(raw, src, cacheBucket) : null)).catch(() => {});
        } else {
          resolveScSource(raw, opts).then((src) => (src?.url ? ensureHls(raw, src, opts.level) : null)).catch(() => {});
        }
        return json(res, 200, {
          track: trackObj,
          media: {http: streamUrl, hls: hlsUrl, rtmp: '', http_hq: streamUrl, preview_mp3_128_url: streamUrl, hls_hq: hlsUrl, hls_sq: hlsUrl},
          session_id: sessionId, play_session_id: sessionId, beacons,
        });
      } catch (error) {
        log('[play] ' + raw + ' ' + (error.code || '') + ' ' + (error.message || error));
        return json(res, 404, {error: '曲目不可用'});
      }
    }

    const hlsPlaylist = /^\/tracks\/([^/]+)(?:\/p\/[^/]+)?\/(hls|djay)\.m3u8$/.exec(path);
    if (hlsPlaylist) {
      const numeric = String(parseRef(hlsPlaylist[1]).id), raw = rawId(numeric);
      const isDjay = hlsPlaylist[2] === 'djay' || /djay/i.test(String(req.headers['user-agent'] || ''));
      try {
        const opts = playbackOpts(), cacheBucket = gw.playbackCacheScope(opts.level);
        const source = await resolveScSource(raw, opts);
        if (isDjay) {
          const mp3File = await ensureMp3(raw, source, cacheBucket);
          const ranges = mp3ByteRanges(mp3File, 400000);
          const maxDur = Math.max(1, Math.ceil(ranges.reduce((m, r) => Math.max(m, r.duration), 1)));
          const lines = ['#EXTM3U', '#EXT-X-VERSION:4', '#EXT-X-TARGETDURATION:' + maxDur, '#EXT-X-MEDIA-SEQUENCE:0'];
          for (const seg of ranges) {
            lines.push('#EXTINF:' + seg.duration.toFixed(3) + ',', '#EXT-X-BYTERANGE:' + seg.length + '@' + seg.offset, 'stream.mp3');
          }
          lines.push('#EXT-X-ENDLIST');
          res.writeHead(200, {'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store'});
          return res.end(lines.join('\n') + '\n');
        }
        const segAbs = PARTNER_HOST + '/v2/tracks/' + numeric + '/p/' + encodeURIComponent(primary) + '/stream.m4s';
        const body = fs.readFileSync(await ensureHls(raw, source, opts.level), 'utf8')
          .split(/\r?\n/).filter((line) => !/^#EXT-X-PLAYLIST-TYPE:/i.test(line)).join('\n')
          .replace(/URI="segment\/stream\.m4s"/g, 'URI="' + segAbs + '"')
          .replace(/^segment\/stream\.m4s$/gm, segAbs);
        res.writeHead(200, {'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store'});
        return res.end(body);
      } catch (error) {
        log('[hls] ' + primary + ' ' + raw + ' ' + (error.code || error.message));
        res.writeHead(502, {'Content-Type': 'text/plain; charset=utf-8'});
        return res.end('hls unavailable');
      }
    }
    const hlsSegment = /^\/tracks\/([^/]+)(?:\/segment|\/p\/[^/]+)\/(stream\.m4s|init\.mp4|seg\d+\.ts)$/.exec(path);
    if (hlsSegment) {
      const segId = String(rawId(parseRef(hlsSegment[1]).id)), activeLvl = playbackOpts().level;
      const file = [...new Set([activeLvl, 'exhigh', 'lossless', 'standard'])]
        .map((lvl) => nodePath.join(hlsRoot, lvl, segId, hlsSegment[2]))
        .find((candidate) => fs.existsSync(candidate));
      if (!file) { res.writeHead(404); return res.end(); }
      return serveLocalFile(req, res, file, hlsSegment[2].endsWith('.ts') ? 'video/mp2t' : 'audio/mp4');
    }

    if (/\/search$/.test(path) || /^\/(?:catalog\/)?search\/(tracks|playlists|all)$/.test(path) || path === '/experiences/search') {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      const query = q.get('q') || q.get('query') || '', kind = (q.get('type') || q.get('kind') || '').toLowerCase();
      const wantsPl = kind === 'playlist' || kind === 'playlists' || /\/search\/playlists$/.test(path);
      try {
        const page = await gw.cachedRead('search', '', limit, offset, (wantsPl ? 'playlists:' : 'tracks:') + query,
          () => gw.runWithAccount(() => catalog.search(wantsPl ? '/search/playlists' : '/search/tracks', new URLSearchParams({query, limit: String(limit), offset: String(offset)}))),
          requestSignal(req, res));
        const rows = page.items.map(wantsPl ? (row) => playlistBody(row) : trackBody);
        return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), rows.length)});
      } catch { return json(res, 200, {collection: [], next_href: null}); }
    }

    if (/^\/experiences\/(home|library|liked_songs(\/tracks)?|genres)$/.test(path) || path === '/collections'
        || /^\/recommendations(\/tracks)?$/.test(path) || /^\/me\/library(\/pinned|\/tracks|\/playlists)?$/.test(path)
        || path === '/me/recent/played/tracks' || path === '/recently-played/tracks') {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {status: 401, code: 'login_required'});
        if (/library|playlists|collections/i.test(path)) {
          const page = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res), {withAccount: true});
          const rows = page.items.map((row) => playlistBody(row));
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), rows.length)});
        }
        const page = await gw.cachedLikedWindow(uid, limit, offset, requestSignal(req, res));
        const rows = page.items.map(trackBody);
        return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), rows.length)});
      } catch (error) { return sendFailure(res, error); }
    }

    let match = /^\/playlists\/([^/]+)(\/tracks)?$/.exec(path);
    if (match) {
      if (!readOnly) return json(res, 405, {error: '不支持该请求方法', code: 'method_not_allowed'});
      const refNum = parseRef(match[1]).id, raw = rawId(refNum, 'playlist'), sig = requestSignal(req, res);
      try {
        if (match[2]) {
          const page = await gw.cachedPlaylistWindow(raw, limit, offset, sig, {withAccount: true});
          const rows = page.items.map(trackBody);
          return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), rows.length)});
        }
        const [row, page] = await Promise.all([
          gw.cachedRead('playlist', raw, 1, 0, 'meta', () => gw.runWithPlaylistOwner(raw, () => catalog.playlist(raw)), sig),
          gw.cachedPlaylistWindow(raw, 500, 0, sig, {withAccount: true}),
        ]);
        return json(res, 200, playlistBody(row, page.items));
      } catch (error) {
        // Serato/djay 本地缓存里可能残留失效歌单 URN；仅对确定性不存在返回良性空结果，避免弹“无法连接服务器”横幅。
        if (error?.code === 'NOT_FOUND' || error?.code === 'not_found' || error?.status === 404) {
          if (match[2]) return json(res, 200, {collection: [], next_href: null});
          const reqId = Number(normalizeSignedId(refNum));
          const fixedNumeric = Number.isSafeInteger(reqId) && reqId > 0 ? reqId : hashId('stale:' + refNum);
          return json(res, 200, playlistBody({id: raw, title: '歌单', trackCount: 0}, [], {fixedNumeric}));
        }
        return sendFailure(res, error);
      }
    }

    if (path === '/me/playlists' || path === '/users/me/playlists') {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {status: 401, code: 'login_required'});
        const page = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res), {withAccount: true});
        const rows = page.items.map((row) => playlistBody(row));
        return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), rows.length)});
      } catch (error) { return sendFailure(res, error); }
    }
    if (path === '/me/likes/tracks' || /^\/users\/([^/]+)\/likes\/tracks$/.test(path)) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      try {
        const uid = gw.accountUid();
        if (!uid) throw Object.assign(new Error('未登录'), {status: 401, code: 'login_required'});
        if (typeof catalog.likedTracks !== 'function') return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
        const page = await gw.cachedLikedWindow(uid, limit, offset, requestSignal(req, res));
        const rows = page.items.map(trackBody);
        return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), rows.length)});
      } catch (error) { return sendFailure(res, error); }
    }
    if (path === '/me/likes/playlists' || /^\/users\/([^/]+)\/(?:likes\/playlists|tracks\/uploads)$/.test(path)) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      return json(res, 200, {collection: [], next_href: null});
    }

    match = /^\/users\/([^/]+)\/playlists$/.exec(path);
    if (match) {
      if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
      const refId = parseRef(match[1]).id, mapped = rawId(refId);
      const uid = /^me$/i.test(refId) ? gw.accountUid() : (mapped !== refId ? mapped.replace(/^artist:/, '') : gw.accountUid());
      if (!uid) return json(res, 401, {error: '请先登录当前曲库', code: 'login_required'});
      try {
        const page = await gw.cachedUserPlaylists(uid, limit, offset, requestSignal(req, res), {withAccount: true});
        const rows = page.items.map((row) => playlistBody(row));
        return json(res, 200, {collection: rows, next_href: nextHref(url, limit, offset, pageTotal(page), rows.length)});
      } catch (error) { return sendFailure(res, error); }
    }

    if (path === '/trending' || path.startsWith('/trending/')) {
      const chartId = typeof services.chartIdOf === 'function' ? services.chartIdOf(primary) : (provider.chartPlaylistId || null);
      try {
        if (!chartId) return json(res, 200, {collection: [], next_href: null});
        const page = await gw.runWithAccount(() => catalog.playlistTracks(chartId, {limit, offset}));
        return json(res, 200, {collection: page.items.map(trackBody), next_href: null});
      } catch { return json(res, 200, {collection: [], next_href: null}); }
    }

    match = /^\/tracks\/([^/]+)((?:\/p\/[^/]+)?\/stream(?:\.mp3)?)?$/.exec(path);
    if (match) {
      const ref = parseRef(match[1]);
      if (match[2]) return serveStream(req, res, ref.id, match[2].endsWith('.mp3'));
      return json(res, 200, trackBody(await gw.runWithAccount(() => catalog.track(rawId(ref.id)))));
    }

    match = /\/images\/([^/]+)/.exec(path);
    if (match) return proxyCover(res, match[1], () => json(res, 404, {error: 'no image'}));
    if (!readOnly) return json(res, 501, {error: '当前曲库不支持该功能', code: 'unsupported'});
    return json(res, 200, {collection: [], next_href: null});
  }

  return async function handler(req, res) {
    try { await route(req, res, new URL(req.url, 'https://' + (req.headers.host || 'api.soundcloud.com'))); }
    catch (error) {
      log('[sc-error] ' + req.method + ' ' + req.url + ' -> ' + (error.code || '') + ' ' + (error.message || error));
      if (res.headersSent) { res.end(); return; }
      json(res, error.status || 502, {error: error.status && error.status < 500 ? error.message : '上游服务或媒体暂时不可用'});
    }
  };
}

const createSoundCloudServer = (options) => https.createServer(
  {key: fs.readFileSync(options.key), cert: fs.readFileSync(options.cert)},
  createSoundCloudGateway(options),
);

module.exports = {createSoundCloudGateway, createSoundCloudServer, inspectMp3SampleRate, mp3ByteRanges};
