'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {sharedStateDir} = require('../transport');

const CLIENT_PROFILES = ['djay', 'serato', 'rekordbox', 'virtualdj', 'crossdj'];
const PROFILE_SET = new Set(CLIENT_PROFILES);

const WIN_EXE_CANDIDATES = {
  virtualdj: ['virtualdj.exe', 'virtualdj8.exe', 'virtualdj_64.exe', 'virtualdj_32.exe'],
  rekordbox: ['rekordbox.exe'],
  serato: ['Serato DJ Pro.exe', 'Serato DJ Lite.exe', 'Serato DJ.exe'],
  djay: ['djayApp.exe', 'djay.exe', 'djay Pro.exe'],
  crossdj: ['CrossDJ.exe', 'Cross DJ.exe', 'Cross DJ 4.exe'],
};

const WIN_EXE_PATTERNS = {
  virtualdj: /^virtual\s*dj.*\.exe$/i,
  rekordbox: /^rekordbox\.exe$/i,
  serato: /^serato\s*dj(?:\s*(?:pro|lite))?\.exe$/i,
  djay: /^djay(?:app|\s*pro)?\.exe$/i,
  crossdj: /^cross\s*dj.*\.exe$/i,
};

const MAC_APP_PATTERNS = {
  virtualdj: /virtual\s*dj/i,
  rekordbox: /rekordbox/i,
  serato: /serato\s*dj/i,
  djay: /djay/i,
  crossdj: /cross\s*dj/i,
};

function stripPathQuotes(value) {
  let text = String(value ?? '').trim();
  while (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function normalizeWinPath(value) {
  return stripPathQuotes(value).replace(/\//g, '\\').toLowerCase();
}

function isWinInstallerExe(file) {
  const norm = normalizeWinPath(file);
  if (!norm || !norm.endsWith('.exe')) return true;
  if (/\\package cache\\|\\windows\\installer\\/i.test(norm)) return true;
  const base = norm.split('\\').pop() || '';
  return /^(?:unins\d*|uninstall|setup|install|bootstrapper|msiexec)/i.test(base)
    || /(?:unins\d*|uninstall|installer|setup)\.exe$/i.test(base);
}

function defaultClientPathsFile(sharedDir = null) {
  const root = sharedDir || sharedStateDir();
  return path.join(root, 'client-paths.json');
}

function resolveMacAppBinary(appDir, {statSync, readdirSync, readFileSync}) {
  const plist = path.posix.join(appDir, 'Contents', 'Info.plist');
  const macosDir = path.posix.join(appDir, 'Contents', 'MacOS');
  let execName = null;
  if (statSync(plist, {throwIfNoEntry: false})?.isFile()) {
    try {
      const raw = readFileSync(plist, 'utf8');
      const m = raw.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/);
      if (m && m[1].trim()) execName = m[1].trim();
    } catch {}
    if (!execName && readFileSync === fs.readFileSync && process.platform === 'darwin') {
      try {
        execName = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', plist],
          {encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore']}).trim() || null;
      } catch {}
    }
  }
  if (execName) {
    const candidate = path.posix.join(macosDir, execName);
    if (statSync(candidate, {throwIfNoEntry: false})?.isFile()) return candidate;
  }
  try {
    for (const entry of readdirSync(macosDir, {withFileTypes: true})) {
      const name = typeof entry === 'string' ? entry : entry.name;
      if (!name || name.startsWith('.')) continue;
      const candidate = path.posix.join(macosDir, name);
      if (statSync(candidate, {throwIfNoEntry: false})?.isFile()) return candidate;
    }
  } catch {}
  return null;
}

function findWinExeInDir(profile, dir, {statSync, readdirSync}) {
  const p = path.win32;
  const exactNames = WIN_EXE_CANDIDATES[profile] || [];
  for (const name of exactNames) {
    const full = p.join(dir, name);
    if (statSync(full, {throwIfNoEntry: false})?.isFile() && !isWinInstallerExe(full)) return full;
  }
  let entries = [];
  try { entries = readdirSync(dir, {withFileTypes: true}); } catch { entries = []; }
  const pattern = WIN_EXE_PATTERNS[profile];
  const dirs = [];
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    const isDir = typeof entry === 'string'
      ? Boolean(statSync(p.join(dir, name), {throwIfNoEntry: false})?.isDirectory())
      : entry.isDirectory();
    if (isDir) {
      dirs.push(name);
      continue;
    }
    if (pattern && pattern.test(name)) {
      const full = p.join(dir, name);
      if (!isWinInstallerExe(full) && statSync(full, {throwIfNoEntry: false})?.isFile()) return full;
    }
  }
  // Support selecting a parent install folder such as D:\rekordbox or D:\Serato or D:\Atomix Productions.
  const nestedMatches = [];
  for (const sub of dirs) {
    if (profile === 'rekordbox' && /^rekordbox/i.test(sub)) nestedMatches.push(p.join(dir, sub));
    else if (profile === 'serato' && /^serato/i.test(sub)) nestedMatches.push(p.join(dir, sub));
    else if (profile === 'virtualdj' && /^virtual\s*dj/i.test(sub)) nestedMatches.push(p.join(dir, sub));
    else if (profile === 'djay' && /^djay/i.test(sub)) nestedMatches.push(p.join(dir, sub));
    else if (profile === 'crossdj' && /^(?:cross\s*dj|mixvibes)/i.test(sub)) nestedMatches.push(p.join(dir, sub));
  }
  nestedMatches.sort((a, b) => b.localeCompare(a, undefined, {numeric: true, sensitivity: 'base'}));
  for (const subDir of nestedMatches) {
    for (const name of exactNames) {
      const full = p.join(subDir, name);
      if (statSync(full, {throwIfNoEntry: false})?.isFile() && !isWinInstallerExe(full)) return full;
    }
    try {
      for (const child of readdirSync(subDir, {withFileTypes: true})) {
        const cname = typeof child === 'string' ? child : child.name;
        if (pattern && pattern.test(cname)) {
          const full = p.join(subDir, cname);
          if (!isWinInstallerExe(full) && statSync(full, {throwIfNoEntry: false})?.isFile()) return full;
        }
      }
    } catch {}
  }
  return null;
}

function resolveManualClientExecutable(profile, rawInput, deps = {}) {
  const cleanProfile = String(profile || '').trim().toLowerCase();
  if (!PROFILE_SET.has(cleanProfile)) {
    throw Object.assign(new Error('不支持的 DJ 软件标识'), {status: 422, code: 'BAD_CLIENT'});
  }
  const platform = deps.platform || process.platform;
  const statSync = deps.statSync || fs.statSync;
  const readdirSync = deps.readdirSync || fs.readdirSync;
  const readFileSync = deps.readFileSync || fs.readFileSync;
  const realpathSync = deps.realpathSync || (fs.realpathSync?.native || fs.realpathSync);
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;

  const cleaned = stripPathQuotes(rawInput);
  if (!cleaned) {
    throw Object.assign(new Error('请输入 DJ 软件的安装路径或主程序文件'), {status: 422, code: 'BAD_CLIENT_PATH'});
  }
  if (!pathImpl.isAbsolute(cleaned)) {
    const example = platform === 'win32' ? 'D:\\VirtualDJ\\virtualdj.exe' : '/Applications/VirtualDJ.app';
    throw Object.assign(new Error('请输入完整的绝对路径，例如 ' + example), {status: 422, code: 'BAD_CLIENT_PATH'});
  }

  const stat = statSync(cleaned, {throwIfNoEntry: false});
  if (!stat) {
    throw Object.assign(new Error('找不到该路径，请确认文件或文件夹存在'), {status: 422, code: 'PATH_NOT_FOUND'});
  }

  let resolved = null;
  if (platform === 'win32') {
    if (stat.isDirectory()) {
      resolved = findWinExeInDir(cleanProfile, cleaned, {statSync, readdirSync});
      if (!resolved) {
        throw Object.assign(
          new Error('在这个文件夹里没有找到对应的主程序（.exe），请直接选择软件的 .exe 文件'),
          {status: 422, code: 'EXE_NOT_FOUND'},
        );
      }
    } else if (stat.isFile()) {
      if (/\.lnk$/i.test(cleaned)) {
        throw Object.assign(
          new Error('这是快捷方式（.lnk），请改选软件安装目录或 .exe 主程序文件'),
          {status: 422, code: 'BAD_CLIENT_PATH'},
        );
      }
      if (!/\.exe$/i.test(cleaned)) {
        throw Object.assign(
          new Error('请选择软件的 .exe 主程序文件，或选择包含它的安装目录'),
          {status: 422, code: 'BAD_CLIENT_PATH'},
        );
      }
      if (isWinInstallerExe(cleaned)) {
        throw Object.assign(
          new Error('看起来这是安装程序或卸载程序，请选择安装后的软件主程序（例如 virtualdj.exe）'),
          {status: 422, code: 'INSTALLER_EXE'},
        );
      }
      resolved = cleaned;
    } else {
      throw Object.assign(new Error('无法识别该路径类型，请选择文件或文件夹'), {status: 422, code: 'BAD_CLIENT_PATH'});
    }
  } else {
    if (stat.isDirectory()) {
      if (/\.app$/i.test(cleaned) || statSync(path.posix.join(cleaned, 'Contents', 'Info.plist'), {throwIfNoEntry: false})?.isFile()) {
        resolved = resolveMacAppBinary(cleaned, {statSync, readdirSync, readFileSync});
      } else {
        const pattern = MAC_APP_PATTERNS[cleanProfile];
        try {
          for (const entry of readdirSync(cleaned, {withFileTypes: true})) {
            const name = typeof entry === 'string' ? entry : entry.name;
            if (!/\.app$/i.test(name)) continue;
            if (pattern && !pattern.test(name)) continue;
            const hit = resolveMacAppBinary(path.posix.join(cleaned, name), {statSync, readdirSync, readFileSync});
            if (hit) { resolved = hit; break; }
          }
        } catch {}
      }
      if (!resolved) {
        throw Object.assign(new Error('未在该目录中找到可执行的 DJ 软件应用（.app）'), {status: 422, code: 'EXE_NOT_FOUND'});
      }
    } else if (stat.isFile()) {
      resolved = cleaned;
    } else {
      throw Object.assign(new Error('无法识别该路径类型，请选择应用或可执行文件'), {status: 422, code: 'BAD_CLIENT_PATH'});
    }
  }

  try { return realpathSync(resolved); } catch { return resolved; }
}

function normalizeStorePayload(raw) {
  const out = {};
  const source = raw && typeof raw === 'object' && raw.clients && typeof raw.clients === 'object'
    ? raw.clients
    : (raw && typeof raw === 'object' ? raw : {});
  for (const profile of CLIENT_PROFILES) {
    const value = source[profile];
    if (typeof value === 'string' && value.trim()) out[profile] = value.trim();
  }
  return out;
}

function createClientPathsStore(file = defaultClientPathsFile()) {
  let cache = {};
  let stamp = null;

  function load() {
    if (!file) return cache;
    let stat;
    try { stat = fs.statSync(file); }
    catch (err) {
      if (err.code === 'ENOENT') { cache = {}; stamp = 'missing'; return cache; }
      return cache;
    }
    const nextStamp = stat.mtimeMs + ':' + stat.size;
    if (nextStamp === stamp) return cache;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      cache = normalizeStorePayload(parsed);
      stamp = nextStamp;
    } catch {
      cache = {};
      stamp = nextStamp;
    }
    return cache;
  }

  function persist(next) {
    cache = {...next};
    if (!file) return cache;
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({version: 1, clients: cache}, null, 2) + '\n', {mode: 0o600});
    fs.renameSync(tmp, file);
    try {
      const stat = fs.statSync(file);
      stamp = stat.mtimeMs + ':' + stat.size;
    } catch { stamp = null; }
    return cache;
  }

  return {
    file,
    getAll() {
      return {...load()};
    },
    listEntries({validateExists = true} = {}) {
      const current = load();
      const out = [];
      for (const profile of CLIENT_PROFILES) {
        const target = current[profile];
        if (!target) continue;
        if (validateExists && !fs.statSync(target, {throwIfNoEntry: false})?.isFile()) continue;
        out.push({profile, file: target});
      }
      return out;
    },
    set(profile, rawInput, deps) {
      const cleanProfile = String(profile || '').trim().toLowerCase();
      const resolved = resolveManualClientExecutable(cleanProfile, rawInput, deps);
      const next = {...load(), [cleanProfile]: resolved};
      persist(next);
      return {clientId: cleanProfile, path: resolved, paths: {...next}};
    },
    remove(profile) {
      const cleanProfile = String(profile || '').trim().toLowerCase();
      if (!PROFILE_SET.has(cleanProfile)) {
        throw Object.assign(new Error('不支持的 DJ 软件标识'), {status: 422, code: 'BAD_CLIENT'});
      }
      const current = {...load()};
      const removed = Object.hasOwn(current, cleanProfile);
      delete current[cleanProfile];
      persist(current);
      return {clientId: cleanProfile, removed, paths: {...current}};
    },
    reload() {
      stamp = null;
      return {...load()};
    },
  };
}

module.exports = {
  CLIENT_PROFILES,
  stripPathQuotes,
  defaultClientPathsFile,
  resolveManualClientExecutable,
  createClientPathsStore,
};
