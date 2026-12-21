'use strict';

const childProcess = require('node:child_process');
const {randomBytes} = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {version} = require('../../../package.json');
const {normalizeAudioSettings} = require('../catalog/audio-settings');
const {normalizeUnavailablePolicy} = require('../catalog/unavailable-policy');
const {profiles} = require('../router');

const CHECKS = new Set(['catalog', 'entry', 'directory', 'certificate', 'plugin', 'proxy', 'recovery', 'discover', 'health', 'login']);
const STATES = new Set(['pass', 'fail', 'skipped', 'pending', 'not_tested']);
const PLUGIN_STATES = new Set(['installed', 'missing', 'protected', 'not_tested']);
const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{1,31}$/;
const PLUGIN_VER = /^[0-9A-Za-z._-]{1,24}$/;
const PLUGIN_DATE = /^\d{4}-\d{2}-\d{2}$/;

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

function formatLog(at, {audio, unavailable, clients, selected, health, certificate, plugin, gateway, installedPlugins, events}) {
  const lines = [
    'DJ Streaming Bridge 程序日志  v' + version,
    '导出时间（UTC）  ' + at,
    '运行环境  ' + process.platform + '  ' + process.arch + '  Node.js ' + process.version,
    '', '【音频设置】', fields(normalizeAudioSettings(audio)),
    ...(unavailable ? ['', '【无版权曲目策略】', fields(normalizeUnavailablePolicy(unavailable))] : []),
    '', '【已发现的 DJ 软件】',
  ];
  const known = clients.filter((c) => profiles.has(c.clientId));
  if (!known.length) lines.push('暂无扫描结果');
  for (const c of known) {
    lines.push(c.clientId + '  ' + fields({
      version: safeVersion(c.version), installCount: c.installCount, running: c.running, selected: selected.includes(c.clientId),
      pluginState: PLUGIN_STATES.has(c.pluginState) ? c.pluginState : 'unknown',
    }));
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
        }));
      }
    }
  }

  lines.push('', '【近期操作与播放事件（UTC）】');
  if (!events.length) lines.push('暂无记录');
  for (const {at, ...event} of events) lines.push(at + '  ' + fields(event));
  return lines.join(os.EOL) + os.EOL;
}

async function writeDesktopLog(snapshot) {
  const dir = await desktopDirectory();
  const at = new Date().toISOString();
  const fileName = 'DJ-Streaming-Bridge-' + at.replace(/[:.]/g, '-') + '-' + randomBytes(4).toString('hex') + '.txt';
  await fs.writeFile(path.join(dir, fileName), formatLog(at, snapshot), {encoding: 'utf8', flag: 'wx', mode: 0o600});
  return {fileName};
}

module.exports = {writeDesktopLog};
