'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {constants} = require('node:os');
const {profiles} = require('./router');
const {discoverEntryModules} = require('./entries');

const entries = discoverEntryModules();
const MAX_FILE_BYTES = 512 * 1024;
const actions = {
  panel: new Set([
    'start', 'shutdown', 'scan', 'certificate_install', 'certificate_verify', 'plugin_install', 'plugin_open', 'vdj_install',
    'vdj_uninstall', 'health', 'audio', 'gateway_start', 'gateway_auto_start', 'gateway_stop', 'slot_accounts', 'binding', 'verify',
    'login_start', 'login_poll', 'login_cancel', 'profile_add', 'profile_update', 'profile_switch', 'profile_remove',
    'logout', 'cache', 'catalog_sync', 'playlist_order', 'redeploy', 'helper_install', 'helper_uninstall', 'diagnostic', 'desktop', 'restore', 'uninstall',
  ]),
  playback: new Set(['source', 'bitrate', 'download', 'transcode', 'remux', 'cache_read', 'cache_write', 'cache_fallback', 'stream', 'playlist']),
  catalog: new Set(['playlists', 'page', 'snapshot']),
};
const enums = {
  status: new Set(['pass', 'fail', 'skipped', 'ok', 'failed', 'missing', 'hit', 'miss', 'invalid', 'partial']),
  client: profiles,
  format: new Set(['mp3', 'flac', 'm4a', 'aac', 'hls']),
  quality: new Set(['standard', 'exhigh', 'lossless']),
  syscall: new Set(['spawn', 'open', 'read', 'write', 'stat', 'mkdir', 'rename', 'unlink', 'connect', 'getaddrinfo', 'copyfile', 'rmdir']),
  code: new Set([
    ...Object.keys(constants.errno), 'ABORT_ERR', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
    'UPSTREAM_TIMEOUT', 'UPSTREAM_ERROR', 'UPSTREAM_RISK_CONTROL', 'LOGIN_REQUIRED', 'ACCESS_DENIED',
    'PLAYBACK_UNAVAILABLE', 'PLAYBACK_LOW_BITRATE', 'NOT_FOUND', 'UNSUPPORTED', 'UNSUPPORTED_CAPABILITY',
    'PLUGIN_INVALID', 'PLUGIN_MISSING', 'PLUGIN_LIMIT', 'PLUGIN_BUILD_MISSING', 'PLUGIN_PROTECTED',
    'BAD_AUDIO_SETTINGS', 'BAD_PLUGIN', 'BAD_PROVIDER', 'BAD_PROFILE', 'BAD_SLOT_ACCOUNT', 'BODY_TOO_LARGE',
    'APPLY_FAILED', 'CA_MISMATCH', 'CERT_AUTH_DENIED', 'CERT_NOT_TRUSTED', 'ELEVATION_REQUIRED',
    'GATEWAY_START_FAILED', 'GATEWAY_UNSUPPORTED', 'HOSTS_INACTIVE', 'HOSTS_MISMATCH', 'HOST_UNAVAILABLE',
    'INVALID_ARGUMENT', 'INVALID_SCOPE', 'LOCK_HELD', 'LOGIN_SESSION_GONE', 'PORT_IN_USE', 'QR_UNAVAILABLE',
    'QR_UNSUPPORTED', 'REVISION_MISMATCH', 'SLOT_NOT_FOUND', 'INTERNAL', 'DESKTOP_WRITE_FAILED',
    'NO_DOMAINS', 'NO_RECOVERY', 'BAD_REQUEST', 'BAD_JSON', 'UNSUPPORTED_TYPE', 'REVISION_REQUIRED',
    'TLS_NOT_TRUSTED', 'DESKTOP_READ_FAILED', 'INCOMPLETE_AUDIO',
    'HELPER_AUTH_DENIED', 'HELPER_UNAVAILABLE', 'HELPER_UNSUPPORTED', 'HELPER_ERROR',
  ]),
};
const numbers = ['count', 'bitrate', 'sampleRate', 'durationMs', 'bytes', 'httpStatus', 'exitCode', 'limit', 'offset', 'total', 'pages', 'failedCount'];
const flags = ['replaced', 'unchanged', 'running', 'bound', 'allowLow', 'allowLowBitrate', 'ignoreClientQuality',
  'hostReloaded', 'gatewayReloaded', 'needsGatewayRestart', 'ffmpegBundled', 'ffprobeBundled'];

// 同一份字段白名单用于写入与导出。原始日志、插件错误文本和用户输入不进入分享文件。
function safeEvent(event, at) {
  if (typeof event?.kind !== 'string' || !Object.hasOwn(actions, event.kind) || !actions[event.kind].has(event.action) ||
      !enums.status.has(event.status) || typeof at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)) return null;
  const safe = {at, kind: event.kind, action: event.action};
  if (entries.hasEntry(event.source)) safe.source = event.source;
  for (const [key, allowed] of Object.entries(enums)) if (allowed.has(event[key])) safe[key] = event[key];
  for (const key of numbers) if (Number.isSafeInteger(event[key])) safe[key] = event[key];
  for (const key of flags) if (typeof event[key] === 'boolean') safe[key] = event[key];
  return safe;
}

let pending = Promise.resolve();

function recordDiagnostic(stateDir, event) {
  if (!stateDir) return;
  const row = safeEvent(event, new Date().toISOString());
  if (!row) return;
  const file = path.join(stateDir, 'diagnostics.jsonl');
  pending = pending.then(async () => {
    await fs.mkdir(stateDir, {recursive: true});
    const info = await fs.stat(file).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
    });
    const rotate = info?.size >= MAX_FILE_BYTES;
    if (rotate) await fs.rename(file, file + '.1');
    const line = JSON.stringify(row) + '\n';
    if ((!info || rotate) && process.getuid?.() === 0) {
      // The elevated macOS helper and the user panel share the same log.
      const owner = await fs.stat(stateDir);
      const handle = await fs.open(file, 'a', 0o600);
      try {
        await handle.chown(owner.uid, owner.gid);
        await handle.appendFile(line);
      } finally { await handle.close(); }
    } else await fs.appendFile(file, line, {mode: 0o600});
  }).catch((err) => {
    console.warn('诊断事件写入失败', enums.code.has(err.code) ? err.code : 'IO');
  });
  return pending;
}

async function readDiagnostics(stateDir) {
  if (!stateDir) return [];
  await pending;
  const events = [];
  for (const name of ['diagnostics.jsonl.1', 'diagnostics.jsonl']) {
    let data;
    try { data = await fs.readFile(path.join(stateDir, name), 'utf8'); }
    catch (err) { if (err.code === 'ENOENT') continue; throw err; }
    for (const line of data.split('\n')) {
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); }
      catch (err) { if (err instanceof SyntaxError) continue; throw err; }
      const safe = safeEvent(event, event?.at);
      if (safe) events.push(safe);
    }
  }
  return events;
}

module.exports = {recordDiagnostic, readDiagnostics};
