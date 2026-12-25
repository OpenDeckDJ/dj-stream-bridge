'use strict';

// 按已发现/运行中的 DJ 软件，从各软件标准日志目录只读采集近期日志（严格白名单、限制体积，绝不触碰设置/数据库/凭证文件）。

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1536 * 1024;
const MAX_FILES_PER_APP = 5;
const RECENT_AGE_MS = 14 * 24 * 3600 * 1000;

function readTailUtf8(file, maxBytes = MAX_FILE_BYTES) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size <= 0) return {text: '', size: stat.size, truncated: false, mtime: stat.mtime};
  const len = Math.min(stat.size, maxBytes);
  const offset = Math.max(0, stat.size - len);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, offset);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const firstNl = text.indexOf('\n');
      if (firstNl >= 0 && firstNl < 256) text = text.slice(firstNl + 1);
      text = '[... earlier bytes truncated ...]\n' + text;
    }
    return {text, size: stat.size, truncated: offset > 0, mtime: stat.mtime};
  } finally {
    fs.closeSync(fd);
  }
}

function safeFileName(name) {
  return String(name || 'log.txt').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '') || 'log.txt';
}

function listRecentLogFiles(dir, {allowNames, allowExt = /\.(log|txt)$/i, denyNames = /setting|grant|token|cookie|account|auth|secret|cred|key|license|db|sqlite/i, maxFiles = MAX_FILES_PER_APP} = {}) {
  let entries;
  try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return []; }
  const now = Date.now();
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (denyNames.test(name)) continue;
    if (allowNames && !allowNames.test(name)) continue;
    if (!allowNames && !allowExt.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const stat = fs.statSync(full);
      if (stat.size <= 0) continue;
      if (now - stat.mtimeMs > RECENT_AGE_MS && !allowNames) continue;
      candidates.push({full, name, size: stat.size, mtimeMs: stat.mtimeMs});
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, maxFiles);
}

function clientLogSources(clientId, {platform = os.platform(), home = os.homedir(), env = process.env} = {}) {
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  if (clientId === 'rekordbox') {
    const allowNames = /^(?:Tidal|SoundCloud|SoundCloudHttp|rekordbox(?:_lyric|agent|network|streaming)?.*)\.(?:log|txt)$/i;
    if (platform === 'darwin') {
      return [
        {dir: path.join(home, 'Library', 'Logs', 'Pioneer', 'rekordbox6'), allowNames},
        {dir: path.join(home, 'Library', 'Logs', 'Pioneer', 'rekordbox'), allowNames},
      ];
    }
    if (platform === 'win32') {
      return [
        {dir: path.join(appData, 'Pioneer', 'rekordbox6'), allowNames},
        {dir: path.join(localAppData, 'Pioneer', 'rekordbox6'), allowNames},
        {dir: path.join(appData, 'Pioneer', 'rekordbox6', 'Logs'), allowNames},
        {dir: path.join(localAppData, 'Pioneer', 'rekordbox6', 'Logs'), allowNames},
        {dir: path.join(appData, 'Pioneer', 'rekordbox'), allowNames},
      ];
    }
  }
  if (clientId === 'serato') {
    const allowNames = /^(?:Serato|DJ|Library|Log|Network|Streaming).*\.(?:log|txt)$/i;
    if (platform === 'darwin') {
      return [
        {dir: path.join(home, 'Library', 'Logs', 'Serato'), maxFiles: 3},
        {dir: path.join(home, 'Music', '_Serato_', 'Logs'), maxFiles: 3},
        {dir: path.join(home, 'Library', 'Application Support', 'Serato'), allowNames, maxFiles: 3},
      ];
    }
    if (platform === 'win32') {
      return [
        {dir: path.join(localAppData, 'Serato'), allowNames, maxFiles: 3},
        {dir: path.join(localAppData, 'Serato', 'Logs'), maxFiles: 3},
        {dir: path.join(home, 'Music', '_Serato_', 'Logs'), maxFiles: 3},
      ];
    }
  }
  if (clientId === 'djay') {
    if (platform === 'darwin') {
      return [{dir: path.join(home, 'Library', 'Logs', 'Algoriddim'), maxFiles: 3}];
    }
    if (platform === 'win32') {
      return [
        {dir: path.join(localAppData, 'Algoriddim', 'djay Pro', 'Logs'), maxFiles: 3},
        {dir: path.join(localAppData, 'Algoriddim', 'Logs'), maxFiles: 3},
        {dir: path.join(appData, 'Algoriddim', 'Logs'), maxFiles: 3},
      ];
    }
  }
  if (clientId === 'virtualdj') {
    if (platform === 'darwin') {
      return [
        {dir: path.join(home, 'Library', 'Application Support', 'VirtualDJ', 'Logs'), maxFiles: 3},
        {dir: path.join(home, 'Documents', 'VirtualDJ', 'Logs'), maxFiles: 3},
      ];
    }
    if (platform === 'win32') {
      return [
        {dir: path.join(localAppData, 'VirtualDJ', 'Logs'), maxFiles: 3},
        ...(env.OneDrive ? [{dir: path.join(env.OneDrive, 'Documents', 'VirtualDJ', 'Logs'), maxFiles: 3}] : []),
        ...(env.OneDriveConsumer ? [{dir: path.join(env.OneDriveConsumer, 'Documents', 'VirtualDJ', 'Logs'), maxFiles: 3}] : []),
        {dir: path.join(home, 'OneDrive', 'Documents', 'VirtualDJ', 'Logs'), maxFiles: 3},
        {dir: path.join(home, 'Documents', 'VirtualDJ', 'Logs'), maxFiles: 3},
      ];
    }
  }
  if (clientId === 'crossdj') {
    if (platform === 'darwin') {
      return [
        {dir: path.join(home, 'Library', 'Containers', 'com.mixvibes.CrossDJiPhone', 'Data', 'Library', 'Logs'), maxFiles: 3},
        {dir: path.join(home, 'Library', 'Logs', 'Mixvibes'), maxFiles: 3},
        {dir: path.join(home, 'Library', 'Logs', 'CrossDJ'), maxFiles: 3},
      ];
    }
    if (platform === 'win32') {
      return [
        {dir: path.join(appData, 'Mixvibes', 'Cross DJ', 'Logs'), maxFiles: 3},
        {dir: path.join(localAppData, 'Mixvibes', 'Cross DJ', 'Logs'), maxFiles: 3},
      ];
    }
  }
  return [];
}

async function collectWindowsSchannelEvents({platform = os.platform(), env = process.env} = {}) {
  if (platform !== 'win32') return null;
  const powershell = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$since = (Get-Date).AddHours(-6)',
    '$events = Get-WinEvent -FilterHashtable @{LogName="System"; ProviderName="Schannel"; StartTime=$since} -MaxEvents 40 -ErrorAction SilentlyContinue',
    'if (-not $events) { Write-Output "No Schannel events in last 6 hours."; exit 0 }',
    'foreach ($e in $events) {',
    '  $xml = [xml]$e.ToXml()',
    '  $props = @()',
    '  foreach ($d in $xml.Event.EventData.Data) { if ($d.Name -and $d.Name -ne "Certificate" -and $d."#text") { $props += ($d.Name + "=" + $d."#text") } }',
    '  Write-Output ("{0}  EventID={1}  Level={2}  {3}" -f $e.TimeCreated.ToUniversalTime().ToString("o"), $e.Id, $e.LevelDisplayName, ($props -join "  "))',
    '}',
  ].join('; ');
  try {
    const stdout = await new Promise((resolve, reject) => {
      childProcess.execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', windowsHide: true, timeout: 6000, maxBuffer: 256 * 1024,
      }, (err, out) => (err ? reject(err) : resolve(out)));
    });
    const trimmed = String(stdout || '').trim();
    return trimmed ? trimmed + '\n' : null;
  } catch {
    return null;
  }
}

async function collectDjClientLogs({clients = [], selected = [], platform = os.platform(), home = os.homedir(), env = process.env, includeSchannel = true} = {}) {
  const targetClients = [];
  const seenClient = new Set();
  for (const row of Array.isArray(clients) ? clients : []) {
    const id = typeof row === 'string' ? row : row?.clientId;
    if (!id || seenClient.has(id)) continue;
    const active = typeof row === 'string' || row.running === true || selected.includes(id) || row.detected === true;
    if (!active) continue;
    seenClient.add(id);
    targetClients.push(id);
  }
  for (const id of Array.isArray(selected) ? selected : []) {
    if (id && !seenClient.has(id)) {
      seenClient.add(id);
      targetClients.push(id);
    }
  }

  const files = [];
  const notes = [];
  let totalBytes = 0;

  for (const clientId of targetClients) {
    const sources = clientLogSources(clientId, {platform, home, env});
    const picked = new Set();
    let appCount = 0;
    for (const src of sources) {
      if (appCount >= MAX_FILES_PER_APP || totalBytes >= MAX_TOTAL_BYTES) break;
      const found = listRecentLogFiles(src.dir, src);
      for (const item of found) {
        if (appCount >= MAX_FILES_PER_APP || totalBytes >= MAX_TOTAL_BYTES) break;
        const safe = safeFileName(item.name);
        const entryName = 'dj-apps/' + clientId + '/' + safe;
        if (picked.has(entryName)) continue;
        try {
          const remaining = Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - totalBytes);
          const read = readTailUtf8(item.full, remaining);
          if (!read.text.trim()) continue;
          picked.add(entryName);
          files.push({
            name: entryName,
            text: read.text,
            originalBytes: read.size,
            truncated: read.truncated,
            mtime: read.mtime,
          });
          totalBytes += Buffer.byteLength(read.text, 'utf8');
          appCount += 1;
        } catch (err) {
          notes.push({client: clientId, file: safe, status: 'skipped', reason: err.code || 'read_error'});
        }
      }
    }
    if (!appCount) notes.push({client: clientId, status: 'not_found'});
  }

  if (includeSchannel && platform === 'win32') {
    const schannel = await collectWindowsSchannelEvents({platform, env});
    if (schannel) {
      files.push({name: 'system/windows-schannel.txt', text: schannel, originalBytes: Buffer.byteLength(schannel, 'utf8'), truncated: false});
    }
  }

  return {files, notes};
}

module.exports = {collectDjClientLogs, clientLogSources, readTailUtf8};
