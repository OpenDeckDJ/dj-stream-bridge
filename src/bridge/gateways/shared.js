'use strict';

// 入口网关共用的协议、缓存、转码、登录闸门与文件响应工具。

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {serveLocalFile} = require('../../host/catalog/media');
const {collectPlaylistSnapshot, sliceSnapshot} = require('../../host/catalog/cache');
const {bundledMediaTool} = require('../../host/catalog/media-tools');
const {recordDiagnostic} = require('../../host/diagnostics');

const AVAILABILITY = new Set(['full', 'preview', 'unavailable', 'unknown']);
const KNOWN_CLIENTS = new Set(['rekordbox', 'serato', 'djay', 'virtualdj', 'traktor', 'crossdj']);
const encoderCache = new Map();
const sharedHeadProbes = new WeakMap();
const coverHttpAgent = new http.Agent({keepAlive: true, maxSockets: 64});
const coverHttpsAgent = new https.Agent({keepAlive: true, maxSockets: 64});
const COVER_CACHE_MAX_ITEMS = 512;
const COVER_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const COVER_CACHE_SINGLE_MAX = 512 * 1024;
const coverCache = new Map();
const coverInflight = new Map();
let coverCacheBytes = 0;

function readCoverCache(key) {
  const hit = coverCache.get(key);
  if (!hit) return null;
  coverCache.delete(key);
  coverCache.set(key, hit);
  return hit;
}

function writeCoverCache(key, entry) {
  if (!entry?.body || entry.body.length === 0 || entry.body.length > COVER_CACHE_SINGLE_MAX) return;
  const prev = coverCache.get(key);
  if (prev) {
    coverCacheBytes -= prev.body.length;
    coverCache.delete(key);
  }
  coverCache.set(key, entry);
  coverCacheBytes += entry.body.length;
  while (coverCache.size > COVER_CACHE_MAX_ITEMS || coverCacheBytes > COVER_CACHE_MAX_BYTES) {
    const oldestKey = coverCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = coverCache.get(oldestKey);
    coverCacheBytes -= oldest?.body?.length || 0;
    coverCache.delete(oldestKey);
  }
}

function defaultUserCacheDir(baseName) {
  const uid = process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : 0;
  return path.join(os.tmpdir(), uid > 0 ? baseName + '-u' + uid : baseName);
}

function isPermissionError(error) {
  return Boolean(error && (error.code === 'EACCES' || error.code === 'EPERM'));
}

function ensureWritableCacheDir(primaryDir, fallbackDir) {
  try {
    fs.mkdirSync(primaryDir, {recursive: true, mode: 0o700});
    fs.accessSync(primaryDir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return primaryDir;
  } catch (error) {
    if (!isPermissionError(error) || !fallbackDir || path.resolve(fallbackDir) === path.resolve(primaryDir)) throw error;
    fs.mkdirSync(fallbackDir, {recursive: true, mode: 0o700});
    fs.accessSync(fallbackDir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return fallbackDir;
  }
}

function sendJson(res, status, value) {
  const text = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

const pageOf = (items, total, limit, offset) => ({
  limit: Number.isFinite(limit) ? limit : items.length,
  offset: Number.isFinite(offset) ? offset : 0,
  totalNumberOfItems: Number.isFinite(total) ? total : items.length,
  items,
});
const emptyPage = (limit, offset) => pageOf([], 0, limit, offset);

// n2_<hex>（大小写不敏感、无 '-'）与旧版 n1_<base64url> 均为本桥封面句柄；也接受原始 http(s) 地址。
function coverUrl(cover) {
  if (!cover) return null;
  if (/^https?:\/\//.test(cover)) return cover;
  const cleaned = String(cover)
    .replace(/\/(?:\d+x\d+|origin)\.(jpg|jpeg|png|webp)$/i, '')
    .replace(/-(?:large|t\d+x\d+|crop|badge|small|tiny|mini|original)\.(jpg|jpeg|png|webp)$/i, '')
    .replace(/\.(jpg|jpeg|png|webp)$/i, '')
    .replace(/\/+$/, '');
  try {
    if (/^n2_/i.test(cleaned)) {
      const hex = cleaned.slice(3).replace(/\//g, '');
      if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
      const url = Buffer.from(hex, 'hex').toString('utf8');
      return /^https?:\/\//.test(url) ? url : null;
    }
    const url = Buffer.from(cleaned.replace(/^n1_/i, '').replace(/\//g, '-'), 'base64url').toString('utf8');
    return /^https?:\/\//.test(url) ? url : null;
  } catch { return null; }
}

function normalizeCoverTarget(target, requestedSize) {
  try {
    const parsed = new URL(target);
    if (/(^|\.)music\.126\.net$/i.test(parsed.hostname)) {
      if (parsed.protocol === 'http:') parsed.protocol = 'https:';
      const hasExplicitSize = Number.isFinite(requestedSize) && requestedSize >= 80 && requestedSize <= 1280;
      const dim = hasExplicitSize ? Math.round(requestedSize) : 500;
      // 网易云 ?param=500y500 对部分 PNG 原图会以 image/jpg 头返回 PNG 字节，改用 imageView&type=jpeg 输出真 JPEG 且按请求尺寸缩放提速。
      if (hasExplicitSize || !parsed.searchParams.has('imageView') || !parsed.searchParams.has('type')) {
        parsed.searchParams.delete('param');
        parsed.searchParams.set('imageView', '1');
        parsed.searchParams.set('thumbnail', dim + 'y' + dim);
        parsed.searchParams.set('type', 'jpeg');
      }
      return parsed.href;
    }
    return parsed.href;
  } catch { return target; }
}

function coverRequestHeaders(target) {
  const headers = {'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'};
  try {
    const host = new URL(target).hostname;
    if (/(^|\.)music\.126\.net$/i.test(host)) headers.Referer = 'https://music.163.com/';
    else if (/(^|\.)(gtimg\.cn|qq\.com)$/i.test(host)) headers.Referer = 'https://y.qq.com/';
  } catch {}
  return headers;
}

function sniffImageMime(chunk, fallback) {
  if (Buffer.isBuffer(chunk) && chunk.length >= 4) {
    if (chunk[0] === 0xff && chunk[1] === 0xd8 && chunk[2] === 0xff) return 'image/jpeg';
    if (chunk[0] === 0x89 && chunk[1] === 0x50 && chunk[2] === 0x4e && chunk[3] === 0x47) return 'image/png';
    if (chunk.length >= 12 && chunk.toString('ascii', 0, 4) === 'RIFF' && chunk.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    if (chunk.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  }
  return fallback;
}

function writeCachedCover(res, hit, headOnly, options) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(200, {
    'Content-Type': hit.type,
    'Content-Length': String(hit.body.length),
    'Cache-Control': 'public, max-age=86400',
  });
  if (headOnly) res.end();
  else res.end(hit.body);
  options?.log?.('[cover] ' + (headOnly ? 'HEAD ' : '') + '200 ' + hit.type + ' ' + hit.body.length + 'B 0ms cache=hit');
}

function fetchCoverBuffer(target, redirects = 0, attempt = 0) {
  return new Promise((resolve, reject) => {
    const isHttp = target.startsWith('http:');
    const req = (isHttp ? http : https).get(target, {
      agent: isHttp ? coverHttpAgent : coverHttpsAgent,
      headers: coverRequestHeaders(target),
      timeout: 10000,
    }, (r) => {
      const status = r.statusCode || 200;
      if ([301, 302, 303, 307, 308].includes(status) && r.headers.location && redirects < 3) {
        r.resume();
        try { return fetchCoverBuffer(new URL(r.headers.location, target).href, redirects + 1, 0).then(resolve, reject); }
        catch (err) { return reject(err); }
      }
      const rawType = String(r.headers['content-type'] || 'image/jpeg').trim();
      const baseType = /^(?:image\/jpg|application\/octet-stream)\b/i.test(rawType) ? 'image/jpeg' : rawType;
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      r.on('data', (chunk) => {
        total += chunk.length;
        if (total > COVER_CACHE_SINGLE_MAX * 8) {
          tooLarge = true;
          r.destroy();
          return;
        }
        chunks.push(chunk);
      });
      r.on('end', () => {
        if (tooLarge) return reject(new Error('cover too large'));
        const body = Buffer.concat(chunks);
        const ok = status >= 200 && status < 300;
        const type = ok && body.length ? sniffImageMime(body, baseType) : baseType;
        resolve({status, ok, type, body});
      });
      r.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('cover timeout')));
    req.on('error', (err) => {
      if (attempt < 1) return fetchCoverBuffer(target, redirects, attempt + 1).then(resolve, reject);
      reject(err);
    });
  });
}

function proxyCover(res, encoded, notFound = () => sendJson(res, 404, {error: 'no image'}), redirects = 0, attempt = 0, options = {}) {
  const rawTarget = coverUrl(encoded);
  if (!rawTarget) return notFound();
  const target = normalizeCoverTarget(rawTarget, options?.size);
  const headOnly = options?.method === 'HEAD';
  const cached = readCoverCache(target);
  if (cached) {
    writeCachedCover(res, cached, headOnly, options);
    return null;
  }
  const started = Date.now();
  if (!headOnly && redirects === 0 && attempt === 0) {
    let job = coverInflight.get(target);
    if (!job) {
      job = fetchCoverBuffer(target, 0, 0).then((result) => {
        if (result.ok) writeCoverCache(target, {type: result.type, body: result.body});
        return result;
      }).finally(() => {
        if (coverInflight.get(target) === job) coverInflight.delete(target);
      });
      coverInflight.set(target, job);
    }
    job.then((result) => {
      if (res.writableEnded || res.destroyed) return;
      if (!result.ok) options?.log?.('[cover-err] status=' + result.status);
      if (!res.headersSent) {
        res.writeHead(result.status, {
          'Content-Type': result.type,
          'Content-Length': String(result.body.length),
          'Cache-Control': result.ok ? 'public, max-age=86400' : 'no-store',
        });
      }
      res.end(result.body);
      if (result.ok) options?.log?.('[cover] ' + result.status + ' ' + result.type + ' ' + result.body.length + 'B ' + (Date.now() - started) + 'ms');
    }, (err) => {
      options?.log?.('[cover-err] ' + (err?.code || err?.message || 'network'));
      if (!res.headersSent) res.writeHead(502, {'Cache-Control': 'no-store'});
      if (!res.writableEnded) res.end();
    });
    return null;
  }
  const isHttp = target.startsWith('http:');
  const req = (isHttp ? http : https).get(target, {
    agent: isHttp ? coverHttpAgent : coverHttpsAgent,
    headers: coverRequestHeaders(target),
    timeout: 10000,
  }, (r) => {
    const status = r.statusCode || 200;
    if ([301, 302, 303, 307, 308].includes(status) && r.headers.location && redirects < 3) {
      r.resume();
      try { return proxyCover(res, new URL(r.headers.location, target).href, notFound, redirects + 1, 0, options); }
      catch { return notFound(); }
    }
    const rawType = String(r.headers['content-type'] || 'image/jpeg').trim();
    const ok = status >= 200 && status < 300;
    const baseType = /^(?:image\/jpg|application\/octet-stream)\b/i.test(rawType) ? 'image/jpeg' : rawType;
    if (!ok) options?.log?.('[cover-err] status=' + status);
    let sentType = baseType;
    let bytes = 0;
    const sendHeaders = (contentType) => {
      sentType = contentType;
      const headers = {
        'Content-Type': contentType,
        'Cache-Control': ok ? 'public, max-age=86400' : 'no-store',
      };
      if (r.headers['content-length']) headers['Content-Length'] = r.headers['content-length'];
      res.writeHead(status, headers);
    };
    if (headOnly) {
      r.resume();
      sendHeaders(baseType);
      res.end();
      if (ok) options?.log?.('[cover] HEAD ' + status + ' ' + sentType + ' ' + (Date.now() - started) + 'ms');
      return;
    }
    let startedBody = false;
    r.on('data', (chunk) => {
      bytes += chunk.length;
      if (!startedBody) {
        startedBody = true;
        sendHeaders(ok ? sniffImageMime(chunk, baseType) : baseType);
      }
      if (!res.destroyed) res.write(chunk);
    });
    r.on('end', () => {
      if (!startedBody && !res.headersSent) sendHeaders(baseType);
      if (!res.writableEnded) res.end();
      if (ok) options?.log?.('[cover] ' + status + ' ' + sentType + ' ' + bytes + 'B ' + (Date.now() - started) + 'ms');
    });
    r.on('error', () => {
      if (!res.headersSent) res.writeHead(502, {'Cache-Control': 'no-store'});
      if (!res.writableEnded) res.end();
    });
  });
  req.on('timeout', () => req.destroy(new Error('cover timeout')));
  req.on('error', (err) => {
    if (!res.headersSent && attempt < 1) return proxyCover(res, target, notFound, redirects, attempt + 1, options);
    options?.log?.('[cover-err] ' + (err?.code || err?.message || 'network'));
    if (!res.headersSent) res.writeHead(502, {'Cache-Control': 'no-store'});
    if (!res.writableEnded) res.end();
  });
  res.once('close', () => { if (!res.writableEnded) req.destroy(); });
  return req;
}

function resolveFfmpeg(explicit) {
  if (explicit) return explicit;
  if (process.env.FFMPEG) return process.env.FFMPEG;
  const bundled = bundledMediaTool('ffmpeg');
  if (bundled) return bundled;
  for (const candidate of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    try { if (fs.existsSync(candidate)) return candidate; } catch {}
  }
  return 'ffmpeg';
}

function detectAacEncoder(ffmpegBin) {
  if (process.env.BRIDGE_AAC_ENCODER) return process.env.BRIDGE_AAC_ENCODER;
  if (process.platform !== 'darwin') return 'aac';
  if (encoderCache.has(ffmpegBin)) return encoderCache.get(ffmpegBin);
  let codec = 'aac';
  try {
    const out = execFileSync(ffmpegBin, ['-hide_banner', '-encoders'], {encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']});
    if (/\baac_at\b/.test(out)) codec = 'aac_at';
  } catch {}
  encoderCache.set(ffmpegBin, codec);
  return codec;
}

function pruneAudioCache(dir, {maxBytes = 2 * 1024 ** 3, maxAgeMs = 7 * 24 * 3600 * 1000, now = Date.now()} = {}) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return {removed: 0, freed: 0, kept: 0}; }
  const survivors = [];
  let removed = 0, freed = 0;
  for (const name of entries) {
    if (!/\.(flac|mp3|m4a|source|json|part)$/.test(name)) continue;
    const file = path.join(dir, name);
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (now - stat.mtimeMs > maxAgeMs) {
      try { fs.rmSync(file, {force: true}); removed++; freed += stat.size; continue; } catch {}
    }
    survivors.push({file, size: stat.size, mtime: stat.mtimeMs});
  }
  let total = survivors.reduce((sum, entry) => sum + entry.size, 0);
  survivors.sort((a, b) => a.mtime - b.mtime);
  for (const entry of survivors) {
    if (total <= maxBytes) break;
    try { fs.rmSync(entry.file, {force: true}); removed++; freed += entry.size; total -= entry.size; } catch {}
  }
  return {removed, freed, kept: Math.max(0, survivors.length - removed)};
}

function readAudioCache(file, fingerprint) {
  try {
    const {size, mtimeMs} = fs.statSync(file);
    const meta = JSON.parse(fs.readFileSync(file + '.json', 'utf8'));
    return size > 0 && meta.size === size && meta.mtimeMs === mtimeMs && meta.fingerprint === fingerprint ? meta : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    if (isPermissionError(error)) {
      try { fs.rmSync(file, {force: true}); } catch {}
      try { fs.rmSync(file + '.json', {force: true}); } catch {}
      return null;
    }
    throw error;
  }
}

function markAudioCache(file, fingerprint, audio) {
  const {size, mtimeMs} = fs.statSync(file);
  fs.writeFileSync(file + '.json', JSON.stringify({size, mtimeMs, fingerprint, audio}), {mode: 0o600});
}

function requestSignal(req, res) {
  const controller = new AbortController();
  const stop = () => { if (!controller.signal.aborted) controller.abort(); };
  if (req.aborted || req.destroyed) stop();
  req.once('aborted', stop);
  req.once('close', () => { if (req.aborted || req.destroyed) stop(); });
  if (res) res.once('close', () => { if (!res.writableEnded) stop(); });
  return controller.signal;
}

function normalizeBridgeClient(value) {
  const name = String(value || '').trim().toLowerCase();
  return KNOWN_CLIENTS.has(name) ? name : null;
}

function extractClientFromToken(token) {
  const raw = String(token || '').trim().replace(/^(?:Bearer|OAuth)\s+/i, '').trim();
  if (!raw) return null;
  const parts = raw.split('.');
  if (parts.length === 3 && parts[2] === 'dj-music-bridge') {
    try {
      const claim = normalizeBridgeClient(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))?.client);
      if (claim) return claim;
    } catch {}
  }
  const m = /^(?:local-auth-code|dj-music-bridge-(?:local(?:-refresh)?|soundcloud(?:-refresh)?))\.([a-z0-9_-]+)$/i.exec(raw);
  return m ? normalizeBridgeClient(m[1]) : null;
}

const clientFromOAuth = (req, body) => normalizeBridgeClient(req._bridgeClient)
  || extractClientFromToken(body?.code)
  || extractClientFromToken(body?.refresh_token);

async function readJsonBody(req, {formFallback = false} = {}) {
  let buf = req._rawBodyBuf;
  if (!Buffer.isBuffer(buf)) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    buf = req._rawBodyBuf = Buffer.concat(chunks);
  }
  const raw = buf.toString('utf8');
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); }
  catch { return formFallback ? Object.fromEntries(new URLSearchParams(raw)) : {}; }
}

const trackMeta = (track) => ({
  availability: AVAILABILITY.has(track?.availability) ? track.availability : 'unknown',
  bpm: typeof track?.bpm === 'number' && Number.isFinite(track.bpm) ? track.bpm : null,
  key: Number.isInteger(track?.key) && track.key >= 1 && track.key <= 24 ? track.key : null,
  year: Number.isInteger(track?.year) && track.year >= 1000 && track.year <= 9999 ? track.year : null,
});

function copyPlaylistMeta(body, row) {
  for (const key of ['owned', 'favorited', 'editable', 'deletable', 'revision']) {
    if (row[key] !== undefined) body[key] = row[key];
  }
  return body;
}

function resolvePrimaryProvider(services, providerName) {
  const primary = providerName || services.providerNames[0];
  if (!primary || !services.providerNames.includes(primary)) throw Object.assign(new Error('未知音乐平台：' + (primary || '(none)')), {status: 404});
  return primary;
}

function createFileLogger(logPath, envVar) {
  return (line) => {
    const target = logPath || (envVar && process.env[envVar]);
    if (target) fs.appendFile(target, new Date().toISOString() + ' ' + line + '\n', () => {});
  };
}

function appLabelForRedirect(redirect) {
  if (/^rekordboxdj:/i.test(redirect)) return 'Rekordbox';
  if (/^seratodj(?:pro|lite)?:/i.test(redirect)) return 'Serato DJ';
  if (/^(?:algoriddim[-a-z0-9]*|djay[-a-z0-9]*):/i.test(redirect)) return 'djay Pro';
  if (/^virtualdj:/i.test(redirect)) return 'VirtualDJ';
  if (/^com\.mixvibes\.crossdj|^https?:\/\/auth\.mixvibes\.com\/soundcloud\b/i.test(redirect)) return 'Cross DJ';
  return 'DJ 软件';
}

function handoffPage(target, appName = 'DJ 软件') {
  const esc = target.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const safeApp = String(appName).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>正在返回 ' + safeApp + '</title>'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><style>'
    + 'body{background:#111;color:#eee;font:16px/1.7 -apple-system,system-ui,sans-serif;min-height:100vh;margin:0;display:flex;align-items:center;justify-content:center;cursor:pointer}'
    + 'div{max-width:680px;text-align:center;padding:24px}button{margin-top:18px;padding:14px 26px;background:#1db954;color:#111;border:0;border-radius:10px;font-size:17px;font-weight:700;cursor:pointer}'
    + 'ol{text-align:left;display:inline-block;margin:16px 0 0;color:#bbb;font-size:14px}code{color:#8ab4f8;word-break:break-all;font-size:12px}</style></head><body><div>'
    + '<h2>授权已就绪</h2><button id="go">点这里返回 DJ 软件</button>'
    + '<ol><li>点上面的按钮（或点页面任意位置）</li><li>浏览器会弹出“要打开 ' + safeApp + ' 吗？”→ 点 <b>打开</b></li></ol>'
    + '<p style="opacity:.6;font-size:13px;margin-top:18px">若还是没反应：把下面这行复制到地址栏回车</p><p><code id="u">' + esc + '</code></p>'
    + '<button id="copy" style="background:#333;color:#eee;padding:8px 14px;font-size:13px">复制链接</button>'
    + '</div><script>var t=' + JSON.stringify(target) + ';var fired=false;'
    + 'function go(){if(fired)return;fired=true;var b=document.getElementById("go");if(b){b.textContent="已交回 ' + safeApp + '";b.disabled=true;}location.href=t;}'
    + 'document.getElementById("go").onclick=go;document.body.onclick=function(e){if(e.target.id==="copy")return;go();};'
    + 'document.getElementById("copy").onclick=function(e){e.stopPropagation();navigator.clipboard&&navigator.clipboard.writeText(t);};'
    + 'setTimeout(go,600);</script></body></html>';
}

function createLoginGate({services, provider} = {}) {
  const auth = typeof services?.authFor === 'function' ? services.authFor(provider) : null;
  if (!auth) return null;
  return {
    provider,
    hasAccount: () => auth.hasAccount(),
    ensureFresh: () => (typeof auth.ensureFresh === 'function' ? auth.ensureFresh() : true),
    page: (nonce, next, formAction) => (auth.entryPage || auth.page)({nonce, next, formAction}),
    handle: (req, res, url, next) => auth.handle(req, res, url, {next, accounts: services.accounts, services}),
  };
}

async function maybeServeLoginGatePage(loginGate, req, res, next) {
  if (!loginGate || !/text\/html/.test(req.headers.accept || '')) return false;
  if (loginGate.hasAccount() && await loginGate.ensureFresh()) return false;
  const headers = {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'};
  if (loginGate.provider) {
    headers['Set-Cookie'] = '__dj_bridge_login=' + encodeURIComponent(loginGate.provider)
      + '; Path=/__login; HttpOnly; SameSite=Lax' + (req.socket?.encrypted ? '; Secure' : '');
  }
  const formAction = '/__login/cookie?next=' + encodeURIComponent(next)
    + (loginGate.provider ? '&__p=' + encodeURIComponent(loginGate.provider) : '');
  res.writeHead(200, headers);
  res.end(loginGate.page(Math.random().toString(36).slice(2), next, formAction));
  return true;
}

async function inspectTrackAvailability(catalog, id, run) {
  if (typeof catalog.track !== 'function') return {state: 'ok', track: null};
  try {
    const row = await run(() => catalog.track(id));
    if (row?.availability === 'preview') return {state: 'preview', track: row};
    if (row?.availability === 'unavailable') return {state: 'unavailable', track: row};
    return {state: 'ok', track: row || null};
  } catch (error) {
    if (error?.code === 'PLAYBACK_UNAVAILABLE' || error?.code === 'playback_unavailable') {
      return {state: 'unavailable', track: null};
    }
    return {state: 'ok', track: null};
  }
}

async function isTrackUnavailable(catalog, id, run) {
  const {state} = await inspectTrackAvailability(catalog, id, run);
  return state === 'unavailable' || state === 'preview';
}

function prefixPlaylistRow(row, tag) {
  if (!row || typeof row !== 'object' || !tag) return row;
  const prefix = '[' + tag + '] ';
  const next = {...row};
  if (typeof next.title === 'string' && next.title && !next.title.startsWith(prefix)) next.title = prefix + next.title;
  if (typeof next.name === 'string' && next.name && !next.name.startsWith(prefix)) next.name = prefix + next.name;
  return next;
}

function createGatewayHelpers({services, primary, catalog, libraryCache, cacheScope = '', logPath, probeCooldownMs} = {}) {
  const currentProvider = () => {
    if (typeof services?.servicesFor !== 'function') return null;
    try { return services.servicesFor(primary, true).provider || null; } catch { return null; }
  };
  const headProbeCooldown = Number.isFinite(probeCooldownMs)
    ? probeCooldownMs
    : (process.env.BRIDGE_PLAYLIST_PROBE_MS != null ? Number(process.env.BRIDGE_PLAYLIST_PROBE_MS) : 30_000);
  const preparedSnapshots = new WeakMap();
  const canShareRaw = typeof catalog?.userPlaylistsRaw === 'function' && typeof catalog?.projectPlaylist === 'function';
  let headProbes;
  if (canShareRaw && libraryCache && typeof libraryCache === 'object') {
    headProbes = sharedHeadProbes.get(libraryCache);
    if (!headProbes) {
      headProbes = new Map();
      sharedHeadProbes.set(libraryCache, headProbes);
    }
  } else {
    headProbes = new Map();
  }
  const normalizePlaylistId = (id) => {
    const raw = String(id || '').replace(/^pl_/, '');
    const pfx = primary + ':';
    return raw.startsWith(pfx) ? raw.slice(pfx.length) : raw;
  };
  const itemStampOf = (row) => {
    const id = normalizePlaylistId(row?.id ?? row?.uuid ?? '');
    const count = row?.trackCount ?? row?.numberOfTracks ?? '';
    const upd = row?.trackUpdatedAt ?? row?.updatedAt ?? row?.lastUpdated ?? '';
    const title = row?.title ?? row?.name ?? '';
    return {id, stamp: count + ':' + upd + ':' + title};
  };
  const headFingerprint = (items, total) => {
    const slice = Array.isArray(items) ? items.slice(0, 50) : [];
    const stamps = new Map();
    const parts = [];
    for (const row of slice) {
      const {id, stamp} = itemStampOf(row);
      if (id) stamps.set(id, stamp);
      parts.push(id + '=' + stamp);
    }
    return {total: total == null ? null : Number(total), sig: parts.join('|'), stamps};
  };
  const authKind = () => (typeof services.authKindOf === 'function' ? services.authKindOf(primary) : 'cookie');
  const uidFrom = (a) => {
    if (!a) return null;
    if (a.uid) return String(a.uid);
    const m = /(?:^|;\s*)uin=([0-9]+)/.exec(a.cookie || '');
    return m ? m[1] : null;
  };
  const policy = () => (typeof services.slotAccountPolicy === 'function' ? services.slotAccountPolicy(primary) : null);
  const libraryAccounts = () => {
    const p = policy();
    if (p?.libraryProfiles?.length) return p.libraryProfiles;
    const accounts = services.accounts;
    if (!accounts) return [];
    const fallback = authKind() === 'session' ? (accounts.current?.() || null) : (accounts.currentProvider?.(primary) || null);
    return fallback ? [fallback] : [];
  };
  const currentAccount = () => libraryAccounts()[0] || null;
  const playbackAccount = () => policy()?.playbackProfile || currentAccount();
  const accountUid = () => uidFrom(currentAccount());
  const runAsAccount = (account, fn, scoped = false) => (typeof services.withAccount === 'function'
    ? services.withAccount(scoped && account ? {...account, provider: primary} : account, fn) : fn());
  const runWithAccount = (fn, scoped = false) => runAsAccount(currentAccount(), fn, scoped);
  const runWithPlaybackAccount = (fn, scoped = true) => runAsAccount(playbackAccount(), fn, scoped);
  const runWithPlaylistOwner = (playlistId, fn, scoped = true) => {
    const owner = services.resolvePlaylistOwner?.(primary, playlistId);
    return runAsAccount(owner || currentAccount(), fn, scoped);
  };
  const accountRevision = () => {
    const p = policy();
    if (p?.policyKey) return p.policyKey;
    return typeof services.accountRevisionOf === 'function' ? (services.accountRevisionOf(primary) || '') : '';
  };
  const playbackRevision = () => {
    const pb = playbackAccount();
    if (!pb) return '';
    const p = policy();
    if (p?.hasOverride && p.pbKey) return 'pb:' + p.pbKey;
    return (typeof services.accountRevisionOf === 'function' ? (services.accountRevisionOf(primary) || '') : '') || pb.id || uidFrom(pb) || '';
  };
  const playbackCacheScope = (level, allowLow) => {
    const revision = playbackRevision();
    const account = revision ? Buffer.from(String(revision)).toString('base64url') : 'guest';
    return level + (allowLow ? '-low-' : '-') + account;
  };
  const requireWriter = async () => {
    if ((services.accounts || typeof services.accountFor === 'function') && !accountUid()) {
      throw Object.assign(new Error('未登录'), {status: 401, code: 'login_required'});
    }
    return null;
  };
  const scopedQuery = (query) => (cacheScope ? (query ? cacheScope + ':' + query : cacheScope) : (query || ''));
  const checkSync = () => {
    if (services?.checkExternalSync?.()) headProbes.clear();
  };
  const cachedRead = (kind, rawResourceId, limit, offset, query, load, signal) => {
    checkSync();
    if (!libraryCache || typeof libraryCache.read !== 'function') return load();
    const resId = kind === 'playlist' ? normalizePlaylistId(rawResourceId) : String(rawResourceId || '');
    return libraryCache.read({
      provider: primary, accountRevision: accountRevision(), kind,
      rawResourceId: resId, query: scopedQuery(query),
      offset, limit, signal, load,
    });
  };
  const catalogEvent = (action, status, fields) => {
    if (logPath) recordDiagnostic(path.dirname(logPath), {
      kind: 'catalog', source: cacheScope === 'sc' ? 'soundcloud' : cacheScope, action, status, ...fields,
    });
  };
  const fetchLibraryPage = async (uid, page) => {
    const {limit, offset} = page;
    const started = Date.now();
    try {
      const result = canShareRaw
        ? await catalog.userPlaylistsRaw(uid, page)
        : await catalog.userPlaylists(uid, page);
      const total = result.totalNumberOfItems ?? result.total;
      const count = result.items.length;
      const invalid = (result.offset != null && Number(result.offset) !== offset) || (!count && offset < total);
      catalogEvent('page', invalid ? 'invalid' : 'ok', {limit, offset, count, total, durationMs: Date.now() - started});
      return result;
    } catch (err) {
      catalogEvent('page', 'failed', {limit, offset, code: err.code, httpStatus: err.status, durationMs: Date.now() - started});
      throw err;
    }
  };
  const libraryQuery = () => (canShareRaw ? '' : scopedQuery(''));
  const cachedUserPlaylists = (uid, limit, offset, signal, {withAccount = false, reverse = false, client = null} = {}) => {
    checkSync();
    const activeClient = client || policy()?.client || null;
    const toPage = (snapshot) => {
      const orderStore = services?.playlistOrder;
      const canOrder = typeof orderStore?.apply === 'function';
      const orderRev = canOrder && typeof orderStore.revision === 'function' ? orderStore.revision(primary) : null;
      const cacheKey = (orderRev != null ? String(orderRev) : '') + ':' + (activeClient || '');
      let orderedItems;
      let cacheMap = snapshot && typeof snapshot === 'object' ? preparedSnapshots.get(snapshot) : null;
      let byKey = cacheMap?.get(cacheKey) || null;
      if (byKey && orderRev != null) {
        orderedItems = byKey.ordered;
      } else {
        const rawItems = snapshot?.items || [];
        const projectedItems = canShareRaw ? rawItems.map((row) => catalog.projectPlaylist(row)) : rawItems;
        orderedItems = canOrder
          ? orderStore.apply(primary, projectedItems, {forGateway: true, client: activeClient})
          : projectedItems;
        if (snapshot && typeof snapshot === 'object' && orderRev != null) {
          if (!cacheMap) {
            cacheMap = new Map();
            preparedSnapshots.set(snapshot, cacheMap);
          }
          if (cacheMap.size > 16) cacheMap.clear();
          byKey = {orderRev, ordered: orderedItems, reversed: null};
          cacheMap.set(cacheKey, byKey);
        }
      }
      let finalItems = orderedItems;
      if (reverse && orderedItems.length > 1) {
        if (byKey) {
          if (!byKey.reversed) byKey.reversed = [...orderedItems].reverse();
          finalItems = byKey.reversed;
        } else {
          finalItems = [...orderedItems].reverse();
        }
      }
      const orderedSnap = finalItems === snapshot?.items ? snapshot : {...snapshot, items: finalItems};
      const page = sliceSnapshot(orderedSnap, limit, offset);
      // A complete local snapshot can drive continuation links even when the provider omits its total.
      if (cacheScope === 'sc' && page.total == null) page.total = finalItems.length;
      catalogEvent('playlists', 'ok', {limit, offset, count: page.items.length, total: finalItems.length});
      return page;
    };
    const p = policy();
    const list = libraryAccounts();
    if (list.length > 1) {
      const loadMerged = async (inner) => {
        const libraries = await Promise.all(list.map(async (acc) => {
          const accUid = uidFrom(acc);
          if (!accUid) throw Object.assign(new Error('歌单账号暂未就绪'), {code: 'LOGIN_REQUIRED'});
          const snap = await runAsAccount(acc, () => collectPlaylistSnapshot((page) => fetchLibraryPage(accUid, page), {signal: inner, pageSize: 100}), true);
          return {acc, items: snap.items || []};
        }));
        const seen = new Set(), items = [];
        for (const {acc, items: rows} of libraries) {
          const tag = p?.mergeLabel !== false ? (acc.label || acc.nick || acc.uid || acc.id) : '';
          for (const row of rows) {
            const rawId = row?.id ?? row?.uuid;
            if (rawId != null) {
              const key = String(rawId);
              if (seen.has(key)) continue;
              seen.add(key);
              services.rememberPlaylistOwner?.(primary, key, acc.id);
            }
            items.push(tag ? prefixPlaylistRow(row, tag) : row);
          }
        }
        return {items, total: items.length, totalNumberOfItems: items.length};
      };
      const read = libraryCache && typeof libraryCache.read === 'function'
        ? libraryCache.read({
          provider: primary, accountRevision: accountRevision(), kind: 'library',
          rawResourceId: 'merged:' + list.map((a) => a.id || uidFrom(a) || '').join(','), query: libraryQuery(),
          offset: 0, limit: 1, signal, load: loadMerged,
        })
        : loadMerged(signal);
      return Promise.resolve(read).then(toPage);
    }
    const single = list[0] || null;
    const effectiveUid = (p?.hasOverride && uidFrom(single)) || uid;
    const useAcct = withAccount || Boolean(p?.hasOverride && single);
    const fetchPage = (page) => (useAcct ? runAsAccount(single, () => fetchLibraryPage(effectiveUid, page), true) : fetchLibraryPage(effectiveUid, page));
    const libQuery = libraryQuery();
    const accRev = accountRevision();
    const libResourceId = 'all:' + String(effectiveUid == null ? '' : effectiveUid);
    const libKeyReq = {
      provider: primary, accountRevision: accRev, kind: 'library',
      rawResourceId: libResourceId, query: libQuery, offset: 0, limit: 1,
    };
    const probeKey = [primary, accRev || '', libQuery, String(effectiveUid == null ? '' : effectiveUid)].join('\0');
    const tagOwners = (snapshot) => {
      if (single?.id && Array.isArray(snapshot?.items)) {
        for (const row of snapshot.items) {
          const rawId = row?.id ?? row?.uuid;
          if (rawId != null) services.rememberPlaylistOwner?.(primary, String(rawId), single.id);
        }
      }
      const total = snapshot?.totalNumberOfItems ?? snapshot?.total ?? snapshot?.items?.length ?? 0;
      const prev = headProbes.get(probeKey);
      headProbes.set(probeKey, {
        ...headFingerprint(snapshot?.items, total),
        checkedAt: Date.now(),
        inflight: prev?.inflight || null,
      });
      return snapshot;
    };
    const waitBounded = (promise, ms) => new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(val);
      };
      const onAbort = () => done(null);
      const timer = setTimeout(() => done(null), ms);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, {once: true});
      promise.then(done, () => done(null));
    });
    const probeAndRefresh = async () => {
      if (offset !== 0 || !(headProbeCooldown > 0) || !libraryCache || typeof libraryCache.invalidate !== 'function') return null;
      const entry = headProbes.get(probeKey);
      if (!entry) return null;
      if (entry.inflight) return waitBounded(entry.inflight, 900);
      if (Date.now() - entry.checkedAt < headProbeCooldown) return null;
      // 刚触发 SWR 或已有全量歌单刷新在途时，不再并行发起冗余的 50 条头部探测。
      if (libraryCache.isRefreshing?.(libKeyReq)) {
        entry.checkedAt = Date.now();
        return null;
      }
      entry.checkedAt = Date.now();
      const job = (async () => {
        try {
          const head = await fetchPage({limit: 50, offset: 0});
          const headTotal = head?.totalNumberOfItems ?? head?.total ?? null;
          const nextFp = headFingerprint(head?.items, headTotal);
          const totalChanged = nextFp.total != null && entry.total != null && nextFp.total !== entry.total;
          const sigChanged = nextFp.sig !== entry.sig;
          if (!totalChanged && !sigChanged) return null;
          if (libraryCache.isRefreshing?.(libKeyReq)) return null;
          // 精准失效发生曲目数、更新时间或歌单名变化的歌单（规范化 ID 同时覆盖 TIDAL 与 SoundCloud 缓存），并立即刷新全量歌单快照。
          for (const [id, stamp] of nextFp.stamps) {
            if (!entry.stamps.has(id) || entry.stamps.get(id) !== stamp) {
              const rawPid = normalizePlaylistId(id);
              for (const rid of new Set([id, rawPid, primary + ':' + rawPid, 'pl_' + primary + ':' + rawPid])) {
                libraryCache.invalidate({provider: primary, accountRevision: accRev, kinds: ['playlist'], rawResourceId: rid});
              }
              try { currentProvider()?.invalidateCache?.({rawResourceId: rawPid}); } catch {}
            }
          }
          libraryCache.invalidate({provider: primary, accountRevision: accRev, kinds: ['library']});
          return await libraryCache.read({
            ...libKeyReq, background: true,
            load: (inner) => collectPlaylistSnapshot(fetchPage, {signal: inner, pageSize: 100}).then(tagOwners),
          });
        } catch {
          return null;
        }
      })().finally(() => {
        const cur = headProbes.get(probeKey);
        if (cur && cur.inflight === job) cur.inflight = null;
      });
      entry.inflight = job;
      // 前台最多等待 900ms 轻量探测：网络正常时（~350ms）立即返回最新歌单；网络或代理抖动时先秒开缓存，探测继续在后台落盘。
      return waitBounded(job, 900);
    };
    const wasLoaded = headProbes.has(probeKey);
    const read = libraryCache && typeof libraryCache.read === 'function'
      ? libraryCache.read({
        ...libKeyReq, signal,
        load: (inner) => collectPlaylistSnapshot(fetchPage, {signal: inner, pageSize: 100}).then(tagOwners),
      })
      : collectPlaylistSnapshot(fetchPage, {signal, pageSize: 100}).then(tagOwners);
    return Promise.resolve(read).then(async (snap) => {
      const fresh = wasLoaded ? await probeAndRefresh() : null;
      return toPage(fresh || snap);
    });
  };
  const cachedPlaylistWindow = async (id, limit, offset, signal, {withAccount = false, fallbackQuery = 'tracks', prefetchAhead = 0} = {}) => {
    const WINDOW = 500;
    const owner = services.resolvePlaylistOwner?.(primary, id);
    const useAcct = withAccount || Boolean(owner) || Boolean(policy()?.hasOverride);
    const fetch = (opts) => (useAcct ? runAsAccount(owner || currentAccount(), () => catalog.playlistTracks(id, opts), true) : catalog.playlistTracks(id, opts));
    const ownerTag = owner?.id ? 'o:' + owner.id + ':' : '';
    const winOffset = Math.floor(offset / WINDOW) * WINDOW;
    const relOffset = offset - winOffset;
    if (limit <= WINDOW && relOffset + limit <= WINDOW) {
      const win = await cachedRead('playlist', id, WINDOW, winOffset, ownerTag + 'win', () => fetch({limit: WINDOW, offset: winOffset}), signal);
      if (prefetchAhead > 0 && libraryCache && typeof libraryCache.read === 'function') {
        const items = Array.isArray(win?.items) ? win.items : [];
        const total = Number(win?.totalNumberOfItems ?? win?.total ?? 0);
        const hasMore = (Number.isFinite(total) && total > winOffset + WINDOW) || (total === 0 && items.length >= WINDOW);
        if (hasMore) {
          const maxEnd = Number.isFinite(total) && total > 0 ? total : (winOffset + WINDOW * (prefetchAhead + 1));
          for (let step = 1; step <= prefetchAhead; step += 1) {
            const nextOffset = winOffset + step * WINDOW;
            if (nextOffset >= maxEnd) break;
            cachedRead('playlist', id, WINDOW, nextOffset, ownerTag + 'win', () => fetch({limit: WINDOW, offset: nextOffset}), undefined).catch(() => {});
          }
        }
      }
      return {...win, limit, offset, items: (Array.isArray(win.items) ? win.items : []).slice(relOffset, relOffset + limit)};
    }
    return cachedRead('playlist', id, limit, offset, ownerTag + fallbackQuery, () => fetch({limit, offset}), signal);
  };
  const cachedLikedWindow = async (uid, limit, offset, signal, {query = ''} = {}) => {
    const WINDOW = 500;
    const winOffset = Math.floor(offset / WINDOW) * WINDOW;
    const relOffset = offset - winOffset;
    const scope = query ? query + ':win' : 'win';
    if (limit <= WINDOW && relOffset + limit <= WINDOW) {
      const win = await cachedRead('liked', String(uid), WINDOW, winOffset, scope, () => runWithAccount(() => catalog.likedTracks(uid, {limit: WINDOW, offset: winOffset}), true), signal);
      return {...win, limit, offset, items: (Array.isArray(win.items) ? win.items : []).slice(relOffset, relOffset + limit)};
    }
    return cachedRead('liked', String(uid), limit, offset, query, () => runWithAccount(() => catalog.likedTracks(uid, {limit, offset}), true), signal);
  };
    const resetHeadProbe = () => {
      for (const key of [...headProbes.keys()]) {
        if (key.startsWith(primary + '\0')) headProbes.delete(key);
      }
    };
    const onLibraryMutated = ({refreshLibrary = true} = {}) => {
      resetHeadProbe();
      try { services?.syncCatalog?.({broadcast: true, clearLocal: false}); } catch {}
      if (!refreshLibrary) return;
      const uid = accountUid();
      if (!uid) return;
      // 写操作完成后静默在后台预热共享歌单快照，切去另一个槽位（SC ↔ TIDAL）时直接秒出最新歌单。
      Promise.resolve().then(() => cachedUserPlaylists(uid, 50, 0, undefined, {withAccount: true})).catch(() => {});
    };
    return {
    policy, libraryAccounts, currentAccount, playbackAccount, accountUid,
    runWithAccount, runWithPlaybackAccount, runWithPlaylistOwner,
    accountRevision, playbackRevision, playbackCacheScope, requireWriter,
    cachedRead, cachedUserPlaylists, cachedPlaylistWindow, cachedLikedWindow,
    resetHeadProbe, onLibraryMutated,
  };
}

module.exports = {
  sendJson, pageOf, emptyPage, coverUrl, proxyCover, serveLocalFile,
  defaultUserCacheDir, ensureWritableCacheDir, isPermissionError,
  resolveFfmpeg, detectAacEncoder, pruneAudioCache, readAudioCache, markAudioCache,
  requestSignal, readJsonBody, normalizeBridgeClient, extractClientFromToken, clientFromOAuth,
  trackMeta, copyPlaylistMeta, resolvePrimaryProvider, createFileLogger,
  createLoginGate, maybeServeLoginGatePage, appLabelForRedirect, handoffPage, inspectTrackAvailability, isTrackUnavailable, createGatewayHelpers,
};
