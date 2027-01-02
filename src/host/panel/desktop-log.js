'use strict';

const childProcess = require('node:child_process');
const {randomBytes} = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {version} = require('../../../package.json');
const {normalizeAudioSettings} = require('../catalog/audio-settings');
const {normalizeUnavailablePolicy} = require('../catalog/unavailable-policy');
const {profiles} = require('../router');
const {createZipBuffer} = require('./zip');

const CHECKS = new Set(['catalog', 'entry', 'directory', 'certificate', 'plugin', 'proxy', 'recovery', 'discover', 'health', 'login']);
const STATES = new Set(['pass', 'fail', 'skipped', 'pending', 'not_tested']);
const PLUGIN_STATES = new Set(['installed', 'missing', 'protected', 'not_tested']);
const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{1,31}$/;
const PLUGIN_VER = /^[0-9A-Za-z._-]{1,24}$/;
const PLUGIN_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BRIDGE_LOG_BYTES = 256 * 1024;
const MAX_APP_LOG_BYTES = 128 * 1024;
const MAX_CONFIG_BYTES = 64 * 1024;

async function desktopDirectory() {
  if (os.platform() !== 'win32') return path.join(os.homedir(), 'Desktop');
  const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' +
    '[Console]::Write([Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory))';
  const dir = await new Promise((resolve, reject) => {
    childProcess.execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', command],
      {encoding: 'utf8', windowsHide: true, timeout: 8000}, (err, stdout) => err ? reject(err) : resolve(stdout));
  });
  if (!path.win32.isAbsolute(dir)) throw Object.assign(new Error('无法定位桌面'), {code: 'ENOENT'});
  return dir;
}

const fields = (data) => Object.entries(data).map(([key, value]) => key + '=' + value).join('  ');

function safeVersion(value) {
  if (typeof value !== 'string') return '未知';
  const trimmed = value.trim();
  const normalized = /^\d+(?:\s*,\s*\d+){1,3}$/.test(trimmed) ? trimmed.replace(/\s*,\s*/g, '.') : trimmed;
  return /^\d{1,5}(\.\d{1,6}){0,3}$/.test(normalized) ? normalized : '未知';
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PRIVATE_KEY_RE = new RegExp('-----' + 'BEGIN [^\n-]*PRIVATE KEY-----[\\s\\S]*?-----' + 'END [^\n-]*PRIVATE KEY-----', 'gi');

function sanitizeDiagnosticText(raw, {redactPaths = []} = {}) {
  let text = String(raw ?? '');
  if (!text) return '';
  // 私钥块整段抹除
  text = text.replace(PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]');
  // HTTP 敏感头与凭证键值
  text = text.replace(/((?:authorization|proxy-authorization|cookie|set-cookie|x-csrf-token|x-panel-csrf)\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]');
  text = text.replace(/\b(Bearer|OAuth)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  // JWT
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_.-]{4,}\b/g, '[REDACTED_JWT]');
  // URL/表单/JSON 常见敏感参数
  text = text.replace(/([?&"'\s,;](?:access_token|refresh_token|id_token|token|cookie|password|passwd|secret|client_secret|session_?id|auth_?code|code|MUSIC_U|__csrf|qm_keyst|p_skey|skey)\s*[:=]\s*["']?)[^"'\s&;,\r\n}]+/gi, '$1[REDACTED]');
  // 自定义根路径与系统用户家目录路径脱敏（避免泄露用户名）
  for (const p of redactPaths) {
    if (typeof p === 'string' && p.length >= 4) {
      text = text.replace(new RegExp(escapeRegExp(p), 'gi'), '<APP_DIR>');
    }
  }
  text = text.replace(/([A-Za-z]:\\Users\\)[^\\/\r\n"'`]+/g, '$1<USER>');
  text = text.replace(/(\/(?:Users|home)\/)[^/\r\n"'`]+/g, '$1<USER>');
  return text;
}

function readTailSafe(file, maxBytes) {
  if (!file) return null;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return null;
    const len = Math.min(stat.size, maxBytes);
    const offset = Math.max(0, stat.size - len);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      const read = fs.readSync(fd, buf, 0, len, offset);
      let text = buf.subarray(0, read).toString('utf8');
      if (offset > 0) {
        const nl = text.indexOf('\n');
        if (nl >= 0 && nl < 256) text = text.slice(nl + 1);
        text = '[... earlier bytes truncated ...]\n' + text;
      }
      return {text, originalBytes: stat.size, truncated: offset > 0, mtime: stat.mtime};
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function formatLog(at, {audio, unavailable, clients, selected, health, certificate, plugin, gateway, installedPlugins, manualPaths, bindings, events}) {
  const lines = [
    'DJ Streaming Bridge 程序日志  v' + version,
    '导出时间（UTC）  ' + at,
    '运行环境  ' + process.platform + '  ' + process.arch + '  Node.js ' + process.version,
    '', '【音频设置】', fields(normalizeAudioSettings(audio)),
    ...(unavailable ? ['', '【无版权曲目策略】', fields(normalizeUnavailablePolicy(unavailable))] : []),
    '', '【已发现的 DJ 软件】',
  ];
  const known = (Array.isArray(clients) ? clients : []).filter((c) => profiles.has(c.clientId));
  if (!known.length) lines.push('暂无扫描结果');
  for (const c of known) {
    lines.push(c.clientId + '  ' + fields({
      version: safeVersion(c.version), installCount: c.installCount, running: c.running, selected: (selected || []).includes(c.clientId),
      pluginState: PLUGIN_STATES.has(c.pluginState) ? c.pluginState : 'unknown',
    }));
  }
  if (manualPaths && typeof manualPaths === 'object') {
    const configuredManual = Object.keys(manualPaths).filter((id) => profiles.has(id) && typeof manualPaths[id] === 'string' && manualPaths[id].trim());
    if (configuredManual.length) {
      lines.push('手动指定路径  ' + configuredManual.join('  '));
    }
  }
  if (bindings && Array.isArray(bindings.clients) && bindings.clients.length) {
    lines.push('', '【槽位绑定】');
    for (const row of bindings.clients) {
      if (!profiles.has(row.client)) continue;
      const slots = (row.slots || []).filter((s) => s?.providerId && PLUGIN_ID.test(s.providerId))
        .map((s) => s.slot + '=' + s.providerId);
      if (slots.length) lines.push(row.client + '  ' + slots.join('  '));
    }
  }
  lines.push('', '【最近一次自检】');
  if (typeof health?.checkedAt === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(health.checkedAt)) {
    lines.push('检查时间（UTC）  ' + health.checkedAt);
  }
  const checks = (health?.checks || []).filter((c) => CHECKS.has(c.id) && STATES.has(c.status));
  if (!checks.length) lines.push('暂无自检结果');
  for (const check of checks) lines.push(check.id + '  ' + check.status);
  if (STATES.has(certificate?.status)) lines.push('证书最近核验  ' + certificate.status);
  if (PLUGIN_STATES.has(plugin?.state)) lines.push('VirtualDJ 插件  ' + plugin.state);
  if (gateway && typeof gateway === 'object' && typeof gateway.running === 'boolean') {
    const gwFields = {
      running: gateway.running,
      hostsManaged: Boolean(gateway.hostsManaged),
      needsRefresh: Boolean(gateway.needsRefresh),
      activeDomains: Array.isArray(gateway.activeDomains) ? gateway.activeDomains.length : 0,
      plannedDomains: Array.isArray(gateway.domains) ? gateway.domains.length : 0,
      ...(typeof gateway.helperMode === 'boolean' ? {helperMode: gateway.helperMode} : {}),
      ...(typeof gateway.netextMode === 'boolean' ? {netextMode: gateway.netextMode} : {}),
      ...(Number.isInteger(gateway.port) ? {port: gateway.port} : {}),
    };
    lines.push('', '【当前网关状态】', fields(gwFields));
  }

  if (Array.isArray(installedPlugins)) {
    const validPlugins = installedPlugins.filter((p) => p && typeof p.id === 'string' && PLUGIN_ID.test(p.id));
    if (validPlugins.length) {
      lines.push('', '【已安装曲库插件】');
      for (const p of validPlugins) {
        lines.push(p.id + '  ' + fields({
          version: typeof p.version === 'string' && PLUGIN_VER.test(p.version) ? p.version : '未标注',
          releaseDate: typeof p.releaseDate === 'string' && PLUGIN_DATE.test(p.releaseDate) ? p.releaseDate : '未知',
          ...(p.virtualHostOnly ? {virtualHostOnly: true} : {}),
        }));
      }
    }
  }

  lines.push('', '【近期操作与播放事件（UTC）】');
  const eventList = Array.isArray(events) ? events : [];
  if (!eventList.length) lines.push('暂无记录');
  for (const {at: ts, ...event} of eventList) lines.push(ts + '  ' + fields(event));
  return lines.join(os.EOL) + os.EOL;
}

async function buildDiagnosticZip(at, snapshot) {
  const summaryText = formatLog(at, snapshot);
  const stateDir = typeof snapshot.stateDir === 'string' ? snapshot.stateDir : null;
  const rootDir = typeof snapshot.rootDir === 'string'
    ? snapshot.rootDir
    : (stateDir && path.basename(stateDir) === 'recovery' ? path.resolve(stateDir, '..', '..') : null);
  const sharedDir = typeof snapshot.sharedDir === 'string'
    ? snapshot.sharedDir
    : (rootDir ? path.join(rootDir, 'shared') : null);
  const redactPaths = [stateDir, rootDir, sharedDir, os.homedir()].filter(Boolean);
  const clean = (text) => sanitizeDiagnosticText(text, {redactPaths});

  const entries = [];
  const included = [];
  const notes = [];
  const pushText = (name, text, meta = {}) => {
    const buf = Buffer.from(text, 'utf8');
    entries.push({name, data: buf, mtime: meta.mtime});
    included.push({
      name,
      bytes: buf.length,
      ...(Number.isFinite(meta.originalBytes) ? {originalBytes: meta.originalBytes} : {}),
      ...(meta.truncated ? {truncated: true} : {}),
    });
  };

  pushText('summary.txt', summaryText);

  if (Array.isArray(snapshot.events) && snapshot.events.length) {
    const jsonl = snapshot.events.map((e) => JSON.stringify(e)).join('\n') + '\n';
    pushText('bridge/diagnostics.jsonl', jsonl);
  }

  if (stateDir) {
    const gwLog = readTailSafe(path.join(stateDir, 'entry-gateway.log'), MAX_BRIDGE_LOG_BYTES);
    if (gwLog) pushText('bridge/entry-gateway.log', clean(gwLog.text), gwLog);
    else notes.push({target: 'bridge/entry-gateway.log', status: 'not_found'});

    const appLog = readTailSafe(path.join(path.dirname(stateDir), 'app.log'), MAX_APP_LOG_BYTES);
    if (appLog) pushText('bridge/app.log', clean(appLog.text), appLog);
    else notes.push({target: 'bridge/app.log', status: 'not_found'});
  }

  // 仅收集严格白名单内的非敏感配置文件（绝不碰任何 *-account.json、*.sqlite、证书私钥或插件源码）。
  const safeConfigs = [
    ...(rootDir ? [{name: 'bridge/bindings.json', file: path.join(rootDir, 'bindings.json')}] : []),
    ...(sharedDir ? [
      {name: 'bridge/playlist-order.json', file: path.join(sharedDir, 'playlist-order.json')},
      {name: 'bridge/audio-settings.json', file: path.join(sharedDir, 'audio-settings.json')},
      {name: 'bridge/unavailable-policy.json', file: path.join(sharedDir, 'unavailable-policy.json')},
      {name: 'bridge/client-paths.json', file: path.join(sharedDir, 'client-paths.json')},
    ] : []),
  ];
  for (const cfg of safeConfigs) {
    const read = readTailSafe(cfg.file, MAX_CONFIG_BYTES);
    if (read) pushText(cfg.name, clean(read.text), read);
  }

  if (typeof snapshot.collectClientLogs === 'function') {
    try {
      const collected = await snapshot.collectClientLogs({
        clients: snapshot.clients || [],
        selected: snapshot.selected || [],
      });
      for (const item of collected?.files || []) {
        if (!item?.name || typeof item.text !== 'string') continue;
        pushText(item.name, clean(item.text), item);
      }
      for (const note of collected?.notes || []) notes.push(note);
    } catch (err) {
      notes.push({target: 'dj-apps', status: 'skipped', reason: err?.code || 'collect_error'});
    }
  }

  const manifest = {
    schema: 1,
    app: 'DJ Streaming Bridge',
    version,
    exportedAt: at,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    redaction: 'Cookies, tokens, Authorization headers, JWTs, private keys, and user home paths are redacted; account files and private plugins are never included.',
    files: included,
    notes,
  };
  pushText('manifest.json', JSON.stringify(manifest, null, 2) + '\n');

  return {buffer: createZipBuffer(entries), fileCount: entries.length};
}

async function writeDesktopLog(snapshot) {
  const dir = await desktopDirectory();
  const at = new Date().toISOString();
  const fileName = 'DJ-Streaming-Bridge-' + at.replace(/[:.]/g, '-') + '-' + randomBytes(4).toString('hex') + '.zip';
  const {buffer, fileCount} = await buildDiagnosticZip(at, snapshot || {});
  await fsp.writeFile(path.join(dir, fileName), buffer, {flag: 'wx', mode: 0o600});
  return {fileName, fileCount};
}

module.exports = {writeDesktopLog, buildDiagnosticZip, formatLog, sanitizeDiagnosticText};
