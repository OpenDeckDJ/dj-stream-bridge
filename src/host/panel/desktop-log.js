'use strict';

const childProcess = require('node:child_process');
const {randomBytes} = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {version} = require('../../../package.json');
const {normalizeAudioSettings} = require('../catalog/audio-settings');
const {profiles} = require('../router');

const CHECKS = new Set(['catalog', 'entry', 'directory', 'certificate', 'plugin', 'proxy', 'recovery', 'discover', 'health', 'login']);
const STATES = new Set(['pass', 'fail', 'skipped', 'pending', 'not_tested']);
const PLUGIN_STATES = new Set(['installed', 'missing', 'protected', 'not_tested']);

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

function formatLog(at, {audio, clients, selected, health, certificate, plugin, events}) {
  const lines = [
    'DJ Music Bridge 程序日志  v' + version,
    '导出时间（UTC）  ' + at,
    '运行环境  ' + process.platform + '  ' + process.arch + '  Node.js ' + process.version,
    '', '【音频设置】', fields(normalizeAudioSettings(audio)),
    '', '【已发现的 DJ 软件】',
  ];
  const known = clients.filter((c) => profiles.has(c.clientId));
  if (!known.length) lines.push('暂无扫描结果');
  for (const c of known) {
    const version = typeof c.version === 'string' && /^\d{1,5}(\.\d{1,6}){0,3}$/.test(c.version) ? c.version : '未知';
    lines.push(c.clientId + '  ' + fields({
      version, installCount: c.installCount, running: c.running, selected: selected.includes(c.clientId),
      pluginState: PLUGIN_STATES.has(c.pluginState) ? c.pluginState : 'unknown',
    }));
  }
  lines.push('', '【最近一次自检】');
  const checks = (health?.checks || []).filter((c) => CHECKS.has(c.id) && STATES.has(c.status));
  if (!checks.length) lines.push('暂无自检结果');
  for (const check of checks) lines.push(check.id + '  ' + check.status);
  if (STATES.has(certificate?.status)) lines.push('证书最近核验  ' + certificate.status);
  if (PLUGIN_STATES.has(plugin?.state)) lines.push('VirtualDJ 插件  ' + plugin.state);

  lines.push('', '【近期操作与播放事件（UTC）】');
  if (!events.length) lines.push('暂无记录');
  for (const {at, ...event} of events) lines.push(at + '  ' + fields(event));
  return lines.join(os.EOL) + os.EOL;
}

async function writeDesktopLog(snapshot) {
  const dir = await desktopDirectory();
  const at = new Date().toISOString();
  const fileName = 'DJ-Music-Bridge-' + at.replace(/[:.]/g, '-') + '-' + randomBytes(4).toString('hex') + '.txt';
  await fs.writeFile(path.join(dir, fileName), formatLog(at, snapshot), {encoding: 'utf8', flag: 'wx', mode: 0o600});
  return {fileName};
}

module.exports = {writeDesktopLog};
