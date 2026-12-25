'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');

const MAX_PLUGIN_BYTES = 512 * 1024;
const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{1,31}$/;
const PLUGIN_FILE = /^[a-z0-9][a-z0-9-]{1,31}\.js$/;
const PLUGIN_VERSION = /^[0-9A-Za-z._-]{1,24}$/;
const PLUGIN_DATE = /^\d{4}-\d{2}-\d{2}$/;
const VIRTUAL_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const RESERVED_VHOST = /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/i;
const loadedStamps = new Map();

function isValidVirtualHost(raw) {
  if (typeof raw !== 'string') return false;
  const host = raw.trim().toLowerCase();
  return VIRTUAL_HOST.test(host) && !RESERVED_VHOST.test(host);
}

function normalizeVirtualHosts(raw, label = '') {
  const out = Object.create(null);
  if (raw == null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw pluginError('PLUGIN_INVALID', 'virtualHosts 必须是 {主机名: 处理函数} 对象' + (label ? '：' + label : ''));
  }
  for (const [rawHost, handler] of Object.entries(raw)) {
    const host = String(rawHost).trim().toLowerCase();
    if (!isValidVirtualHost(host)) throw pluginError('PLUGIN_INVALID', 'virtualHosts 主机名不合法：' + rawHost);
    if (typeof handler !== 'function') throw pluginError('PLUGIN_INVALID', 'virtualHosts 处理函数缺失：' + rawHost);
    if (Object.hasOwn(out, host)) throw pluginError('PLUGIN_INVALID', 'virtualHosts 主机名重复：' + rawHost);
    out[host] = handler;
  }
  return out;
}

function extractStaticVirtualHosts(source) {
  if (typeof source !== 'string' || !source.includes('virtualHosts')) return [];
  const hosts = new Set();
  const re = /\bvirtualHosts\s*[:=]\s*\{/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    let i = match.index + match[0].length;
    let depth = 1;
    let quote = null;
    let lineComment = false;
    let blockComment = false;
    let escaped = false;
    let expectKey = true;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      const next = source[i + 1];
      if (lineComment) {
        if (ch === '\n') lineComment = false;
        i += 1; continue;
      }
      if (blockComment) {
        if (ch === '*' && next === '/') { blockComment = false; i += 2; continue; }
        i += 1; continue;
      }
      if (quote) {
        if (escaped) { escaped = false; i += 1; continue; }
        if (ch === '\\') { escaped = true; i += 1; continue; }
        if (ch === quote) quote = null;
        i += 1; continue;
      }
      if (ch === '/' && next === '/') { lineComment = true; i += 2; continue; }
      if (ch === '/' && next === '*') { blockComment = true; i += 2; continue; }
      if (depth === 1 && expectKey) {
        if (/\s/.test(ch)) { i += 1; continue; }
        if (ch === '\'' || ch === '"') {
          const q = ch;
          let j = i + 1;
          let key = '';
          while (j < source.length && source[j] !== q) {
            if (source[j] === '\\') { j += 2; continue; }
            key += source[j++];
          }
          if (source[j] === q) {
            let k = j + 1;
            while (k < source.length && /\s/.test(source[k])) k += 1;
            if (source[k] === ':') {
              const candidate = key.trim().toLowerCase();
              if (isValidVirtualHost(candidate)) hosts.add(candidate);
              expectKey = false;
              i = k + 1;
              continue;
            }
          }
        }
      }
      if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; i += 1; continue; }
      if (ch === '{' || ch === '(' || ch === '[') { depth += 1; i += 1; continue; }
      if (ch === '}' || ch === ')' || ch === ']') {
        depth -= 1;
        if (depth === 1 && ch === '}') expectKey = false;
        i += 1; continue;
      }
      if (depth === 1 && ch === ',') { expectKey = true; i += 1; continue; }
      i += 1;
    }
  }
  return [...hosts].sort();
}

function detectStaticVirtualHostOnly(source, virtualHostDomains) {
  if (!Array.isArray(virtualHostDomains) || !virtualHostDomains.length) return false;
  if (/\bvirtualHostOnly\s*:\s*true\b|\bcatalog\s*:\s*false\b/.test(source)) return true;
  if (/\bvirtualHostOnly\s*:\s*false\b|\bcatalog\s*:\s*true\b/.test(source)) return false;
  return !/\b(?:resolvePlayback|getUserPlaylists|getTrack|getPlaylistTracks|listFeeds|readFeed|createAuth|verifyCookie|loginMethods|browserLogin|chartPlaylistId)\b/.test(source);
}

function detectProviderVirtualHostOnly(plugin, provider) {
  const domains = Object.keys((provider && provider.virtualHosts) || plugin?.virtualHosts || {});
  if (!domains.length) return false;
  if (plugin?.virtualHostOnlyExplicit === true) return true;
  if (plugin?.virtualHostOnlyExplicit === false) return false;
  const hasCatalog = Boolean(
    typeof provider?.resolvePlayback === 'function'
    || typeof provider?.getUserPlaylists === 'function'
    || typeof provider?.getTrack === 'function'
    || typeof provider?.getPlaylistTracks === 'function'
    || typeof provider?.listFeeds === 'function'
    || typeof provider?.readFeed === 'function'
    || typeof plugin?.createAuth === 'function'
    || typeof plugin?.verifyCookie === 'function'
    || plugin?.chartPlaylistId
  );
  return !hasCatalog;
}

function sanitizeVersion(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim().replace(/^v/i, '');
  return PLUGIN_VERSION.test(trimmed) ? trimmed : null;
}

function sanitizeReleaseDate(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return PLUGIN_DATE.test(trimmed) ? trimmed : null;
}

function extractStaticField(source, propName, pattern) {
  const exportsIdx = source.lastIndexOf('module.exports');
  const tail = exportsIdx >= 0 ? source.slice(exportsIdx) : source;
  const resolveIdent = (ident) => {
    const re = new RegExp('\\b(?:const|let|var)\\s+' + ident + '\\s*=\\s*[\'"]([^\'"]+)[\'"]');
    const val = re.exec(source)?.[1] || null;
    return val && pattern.test(val.trim()) ? val.trim() : null;
  };
  const direct = new RegExp('\\bexports\\.' + propName + '\\s*=\\s*[\'"]([^\'"]+)[\'"]').exec(source);
  if (direct && pattern.test(direct[1].trim())) return direct[1].trim();
  const lit = new RegExp('\\b' + propName + '\\s*:\\s*[\'"]([^\'"]+)[\'"]').exec(tail);
  if (lit && pattern.test(lit[1].trim())) return lit[1].trim();
  const identProp = new RegExp('\\b' + propName + '\\s*:\\s*([A-Za-z_$][A-Za-z0-9_$]*)\\b').exec(tail);
  if (identProp) return resolveIdent(identProp[1]);
  return null;
}
const pendingInstalls = new Map();
const busyCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);

function pluginError(code, message) {
  return Object.assign(new Error(message), {code});
}

function assertPlaintext(file, bytes) {
  if (!bytes.length) throw pluginError('PLUGIN_INVALID', '插件文件为空：' + file);
  if (bytes.length > MAX_PLUGIN_BYTES) throw pluginError('PLUGIN_INVALID', '插件文件超出大小限制：' + file);
  if (bytes.includes(0)) throw pluginError('PLUGIN_INVALID', '插件必须是明文 JavaScript，检测到二进制内容');
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw pluginError('PLUGIN_INVALID', '插件必须是 UTF-8 明文');
  return text;
}

function extractStaticName(source, fileName = '') {
  const exportsIdx = source.lastIndexOf('module.exports');
  const tail = exportsIdx >= 0 ? source.slice(exportsIdx) : source;
  const resolveIdent = (ident) => {
    const re = new RegExp('\\b(?:const|let|var)\\s+' + ident + '\\s*=\\s*[\'"]([a-z0-9][a-z0-9-]{1,31})[\'"]');
    return re.exec(source)?.[1] || null;
  };
  const directAssign = /\bexports\.name\s*=\s*['"]([a-z0-9][a-z0-9-]{1,31})['"]/.exec(source);
  if (directAssign) return directAssign[1];
  const identAssign = /\bexports\.name\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(source);
  if (identAssign) {
    const val = resolveIdent(identAssign[1]);
    if (val) return val;
  }
  const litProp = /\bname\s*:\s*['"]([a-z0-9][a-z0-9-]{1,31})['"]/.exec(tail);
  if (litProp) return litProp[1];
  const identProp = /\bname\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(tail);
  if (identProp) {
    const val = resolveIdent(identProp[1]);
    if (val) return val;
  }
  if (/\{\s*(?:[\s\S]*?,\s*)?name\s*(?:,|\})/.test(tail)) {
    const val = resolveIdent('name');
    if (val) return val;
  }
  if (PLUGIN_FILE.test(fileName)) return fileName.slice(0, -3);
  return null;
}

function loadPlugin(file, {slot = 1, fresh = false} = {}) {
  if (!file) return null;
  const resolved = path.resolve(file);
  let stat;
  try { stat = fs.statSync(resolved); }
  catch (error) {
    if (busyCodes.has(error.code)) throw error;
    throw pluginError('PLUGIN_MISSING', '找不到插件文件：' + resolved);
  }
  if (!stat.isFile()) throw pluginError('PLUGIN_INVALID', '插件必须是单个文件：' + resolved);
  if (stat.size > MAX_PLUGIN_BYTES) throw pluginError('PLUGIN_INVALID', '插件文件超出大小限制：' + resolved);
  const bytes = fs.readFileSync(resolved);
  assertPlaintext(resolved, bytes);
  const stamp = stat.mtimeMs + ':' + stat.size;
  if (fresh || loadedStamps.get(resolved) !== stamp) {
    try { delete require.cache[require.resolve(resolved)]; } catch {}
  }
  const mod = require(resolved);
  loadedStamps.set(resolved, stamp);
  if (!mod || typeof mod !== 'object') throw pluginError('PLUGIN_INVALID', '插件必须导出对象');
  const {name} = mod;
  if (typeof name !== 'string' || !PLUGIN_NAME.test(name)) {
    throw pluginError('PLUGIN_INVALID', '插件需导出合法的 name');
  }
  const virtualHosts = normalizeVirtualHosts(mod.virtualHosts, resolved);
  const virtualHostDomains = Object.keys(virtualHosts).sort();
  const hasCreateProvider = typeof mod.createProvider === 'function';
  const hasTopLevelFeeds = typeof mod.listFeeds === 'function' && typeof mod.readFeed === 'function';
  if (!hasCreateProvider && !virtualHostDomains.length && !hasTopLevelFeeds) {
    throw pluginError('PLUGIN_INVALID', '插件需导出 createProvider(api)、listFeeds/readFeed 或 virtualHosts');
  }
  const createProvider = hasCreateProvider
    ? mod.createProvider
    : hasTopLevelFeeds
      ? () => ({
        searchTracks: typeof mod.searchTracks === 'function' ? mod.searchTracks : () => ({items: [], total: 0, limit: 25, offset: 0}),
        ...(typeof mod.getTrack === 'function' ? {getTrack: mod.getTrack} : {}),
        ...(typeof mod.resolvePlayback === 'function' ? {resolvePlayback: mod.resolvePlayback} : {}),
        listFeeds: mod.listFeeds,
        readFeed: mod.readFeed,
      })
      : () => ({searchTracks: () => ({items: [], total: 0})});
  const createAuth = typeof mod.createAuth === 'function' ? mod.createAuth : null;
  const verifyCookie = typeof mod.verifyCookie === 'function' ? mod.verifyCookie : null;
  const refreshCookie = typeof mod.refreshCookie === 'function' ? mod.refreshCookie : null;
  const authKind = mod.authKind === 'none'
    ? 'none'
    : mod.authKind === 'session'
      ? 'session'
      : mod.authKind === 'cookie'
        ? 'cookie'
        : ((mod.anonymousBrowse === true || hasTopLevelFeeds) && !createAuth && !verifyCookie ? 'none' : 'cookie');
  const chartPlaylistId = typeof mod.chartPlaylistId === 'string' ? mod.chartPlaylistId : null;
  const curatedPlaylistIds = Array.isArray(mod.curatedPlaylistIds)
    ? [...new Set(mod.curatedPlaylistIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))].slice(0, 20)
    : [];
  const displayName = typeof mod.displayName === 'string' && mod.displayName.trim() ? mod.displayName.trim() : name;
  const version = sanitizeVersion(mod.version);
  const releaseDate = sanitizeReleaseDate(mod.releaseDate);
  const localApi = mod.localApi === true;
  const virtualHostOnlyExplicit = mod.virtualHostOnly === true || mod.catalog === false
    ? true
    : (mod.virtualHostOnly === false || mod.catalog === true ? false : (!hasCreateProvider ? true : null));
  const virtualHostOnly = virtualHostDomains.length > 0 && (
    virtualHostOnlyExplicit === true
    || (virtualHostOnlyExplicit === null && detectStaticVirtualHostOnly(bytes.toString('utf8'), virtualHostDomains))
  );
  return {
    name, displayName, version, releaseDate, slot, file: resolved, createProvider, authKind,
    chartPlaylistId, curatedPlaylistIds, createAuth, verifyCookie, refreshCookie, localApi,
    virtualHosts, virtualHostDomains, virtualHostOnly, virtualHostOnlyExplicit,
  };
}

function loadPlugins(files) {
  const loaded = [];
  for (const [index, file] of files.filter(Boolean).entries()) {
    const plugin = loadPlugin(file, {slot: index + 1});
    if (loaded.some((entry) => entry.name === plugin.name)) {
      throw pluginError('PLUGIN_LIMIT', '同名插件只能加载一次：' + plugin.name);
    }
    loaded.push(plugin);
  }
  return loaded;
}

function buildRegistry(plugins, api, options = {}) {
  const registry = {};
  for (const plugin of plugins) {
    let provider;
    const opts = typeof options === 'function' ? options(plugin.name) : options;
    try { provider = plugin.createProvider(api, opts); }
    catch (error) { throw pluginError('PLUGIN_INVALID', '插件初始化失败（' + plugin.name + '）：' + error.message); }
    if (!provider || typeof provider !== 'object') {
      throw pluginError('PLUGIN_INVALID', '插件 createProvider 必须返回对象（' + plugin.name + '）');
    }
    // 支持纯 Feed 插件无需强制手写 searchTracks
    if (typeof provider.searchTracks !== 'function' && typeof provider.listFeeds === 'function' && typeof provider.readFeed === 'function') {
      provider = {...provider, searchTracks: () => ({items: [], total: 0, limit: 25, offset: 0})};
    }
    if (typeof plugin.createAuth === 'function') {
      Object.defineProperty(provider, 'createAuth', {value: plugin.createAuth, enumerable: false, configurable: true});
    }
    if (typeof plugin.verifyCookie === 'function') {
      Object.defineProperty(provider, 'verifyCookie', {value: plugin.verifyCookie, enumerable: false, configurable: true});
    }
    if (typeof plugin.refreshCookie === 'function') {
      Object.defineProperty(provider, 'refreshCookie', {value: plugin.refreshCookie, enumerable: false, configurable: true});
    }
    const mergedVHosts = Object.assign(Object.create(null), plugin.virtualHosts || {});
    if (provider && provider.virtualHosts != null && provider.virtualHosts !== plugin.virtualHosts) {
      Object.assign(mergedVHosts, normalizeVirtualHosts(provider.virtualHosts, plugin.name));
    }
    const virtualHostOnly = detectProviderVirtualHostOnly(plugin, {...provider, virtualHosts: mergedVHosts});
    Object.defineProperties(provider, {
      authKind: {value: plugin.authKind || 'cookie', enumerable: false, configurable: true},
      chartPlaylistId: {value: plugin.chartPlaylistId ?? null, enumerable: false, configurable: true},
      curatedPlaylistIds: {value: plugin.curatedPlaylistIds || [], enumerable: false, configurable: true},
      virtualHosts: {value: mergedVHosts, enumerable: false, configurable: true},
      virtualHostOnly: {value: virtualHostOnly, enumerable: false, configurable: true},
    });
    registry[plugin.name] = provider;
  }
  return registry;
}

function parseStaticLoginMethods(source) {
  const block = source.match(/loginMethods\s*:\s*\[([\s\S]*?)\]/);
  if (block) {
    const out = [];
    const itemRe = /\{\s*id\s*:\s*['"]([a-z0-9_-]{1,24})['"]\s*,\s*label\s*:\s*['"]([^'"]{1,32})['"]\s*\}/g;
    let m;
    while ((m = itemRe.exec(block[1])) !== null) out.push({id: m[1], label: m[2]});
    if (out.length) return out;
  }
  if (/browserLogin\s*:\s*true/.test(source)) return [{id: 'qr', label: '扫码登录'}];
  return [];
}

function detectStaticAuthKind(source, loginMethods = []) {
  const explicit = extractStaticField(source, 'authKind', /^(?:none|session|cookie)$/);
  if (explicit) return explicit;
  if (/\banonymousBrowse\s*:\s*true\b/.test(source)
    && !(Array.isArray(loginMethods) && loginMethods.length)
    && !/\b(?:createAuth|verifyCookie)\b/.test(source)) {
    return 'none';
  }
  return 'cookie';
}

function installedPluginsInDir(dir) {
  let files = [];
  try { files = fs.readdirSync(dir, {withFileTypes: true}); } catch { return []; }
  const byId = new Map();
  for (const e of files) {
    if (!e.isFile() || e.name.startsWith('.') || !/\.js$/i.test(e.name)) continue;
    const full = path.join(dir, e.name);
    let stat, src;
    try {
      stat = fs.statSync(full);
      if (stat.size <= 0 || stat.size > MAX_PLUGIN_BYTES) continue;
      const bytes = fs.readFileSync(full);
      if (bytes.includes(0)) continue;
      src = bytes.toString('utf8');
    } catch { continue; }
    const id = extractStaticName(src, e.name);
    if (!id || !PLUGIN_NAME.test(id)) continue;
    let displayName = id;
    const m = src.match(/displayName\s*:\s*['"]([^'"]+)['"]/);
    if (m?.[1]) displayName = m[1].trim();
    const version = sanitizeVersion(extractStaticField(src, 'version', /^v?[0-9A-Za-z._-]{1,24}$/));
    const releaseDate = sanitizeReleaseDate(extractStaticField(src, 'releaseDate', PLUGIN_DATE));
    const loginMethods = parseStaticLoginMethods(src);
    const authKind = detectStaticAuthKind(src, loginMethods);
    const virtualHostDomains = extractStaticVirtualHosts(src);
    const virtualHostOnly = detectStaticVirtualHostOnly(src, virtualHostDomains);
    const exact = e.name === id + '.js';
    const candidate = {
      id, displayName, version, releaseDate, authKind, loginMethods, virtualHostDomains, virtualHostOnly, file: full, fileName: e.name,
      size: stat.size, updatedAt: new Date(stat.mtimeMs).toISOString(), mtimeMs: stat.mtimeMs, exact,
    };
    const prev = byId.get(id);
    if (!prev || (candidate.exact && !prev.exact) || (candidate.exact === prev.exact && candidate.mtimeMs > prev.mtimeMs)) {
      byId.set(id, candidate);
    }
  }
  return [...byId.values()]
    .map(({mtimeMs, exact, ...rest}) => rest)
    .sort((a, b) => a.id.localeCompare(b.id));
}

function installedPlugins(root) {
  return installedPluginsInDir(path.join(root, 'plugins'));
}

function resolvePluginFile(dir, providerId) {
  if (!dir || !PLUGIN_NAME.test(String(providerId || ''))) return null;
  const hit = installedPluginsInDir(dir).find((item) => item.id === providerId);
  if (hit) return hit.file;
  const direct = path.join(dir, providerId + '.js');
  try { if (fs.statSync(direct).isFile()) return direct; } catch {}
  return null;
}

function validatePlugin(pluginsDir, bytes) {
  fs.mkdirSync(pluginsDir, {recursive: true});
  const tmp = path.join(pluginsDir, '.validate-' + randomUUID() + '.js');
  try {
    fs.writeFileSync(tmp, bytes, {mode: 0o644});
    return loadPlugin(tmp, {fresh: true});
  } catch (error) {
    if (error.syscall || error.code === 'PLUGIN_INVALID') throw error;
    throw pluginError(error.code || 'PLUGIN_INVALID', '插件加载失败，请检查语法和依赖，确认插件可作为单个 .js 文件运行。');
  } finally {
    try { delete require.cache[require.resolve(tmp)]; } catch {}
    loadedStamps.delete(path.resolve(tmp));
    try { fs.rmSync(tmp, {force: true}); } catch {}
  }
}

async function replacePlugin(stage, target) {
  const waits = [50, 100, 200, 400, 800];
  for (let attempt = 0; ; attempt++) {
    try { return await fs.promises.rename(stage, target); }
    catch (error) {
      if (!busyCodes.has(error.code) || attempt === waits.length) throw error;
      await delay(waits[attempt]);
    }
  }
}

async function savePlugin(pluginsDir, validated, bytes) {
  const targetName = validated.name + '.js';
  const targetPath = path.join(pluginsDir, targetName);
  const existingSameId = [];
  for (const e of fs.readdirSync(pluginsDir, {withFileTypes: true})) {
    if (!e.isFile() || e.name.startsWith('.') || !/\.js$/i.test(e.name)) continue;
    const file = path.join(pluginsDir, e.name);
    try {
      const src = fs.readFileSync(file);
      if (extractStaticName(src.toString('utf8'), e.name) === validated.name) {
        existingSameId.push({file, fileName: e.name, identical: src.equals(bytes)});
      }
    } catch {}
  }

  const previous = existingSameId.find(p => p.fileName === targetName) || existingSameId[0];
  const result = {
    id: validated.name, displayName: validated.displayName,
    version: validated.version || null, releaseDate: validated.releaseDate || null,
    authKind: validated.authKind || 'cookie',
    virtualHostDomains: Array.isArray(validated.virtualHostDomains) ? [...validated.virtualHostDomains] : [],
    virtualHostOnly: Boolean(validated.virtualHostOnly),
    size: bytes.length, previousFileName: previous?.fileName || null,
  };
  if (previous?.identical && (previous.fileName === targetName || existingSameId.length === 1)) {
    return {...result, fileName: previous.fileName, file: previous.file, replaced: false, unchanged: true};
  }
  const stage = path.join(pluginsDir, '.stage-' + randomUUID() + '.tmp');
  try {
    fs.writeFileSync(stage, bytes, {mode: 0o644});
    await replacePlugin(stage, targetPath);
  } catch (error) {
    try { fs.rmSync(stage, {force: true}); } catch {}
    throw error;
  }
  try { delete require.cache[require.resolve(targetPath)]; } catch {}
  loadedStamps.delete(path.resolve(targetPath));

  for (const prev of existingSameId) {
    if (prev.fileName === targetName) continue;
    try { delete require.cache[require.resolve(prev.file)]; } catch {}
    loadedStamps.delete(path.resolve(prev.file));
    try {
      // A case-insensitive volume may still expose the new file under the old spelling.
      if (prev.fileName.toLowerCase() === targetName &&
          fs.statSync(prev.file, {bigint: true}).ino === fs.statSync(targetPath, {bigint: true}).ino) continue;
      fs.rmSync(prev.file, {force: true});
    } catch {}
  }
  return {...result, fileName: targetName, file: targetPath, replaced: Boolean(previous), unchanged: false};
}

async function installPluginBuffer(pluginsDir, {fileName = 'plugin.js', content} = {}) {
  if (typeof content !== 'string') throw pluginError('PLUGIN_INVALID', '缺少插件文件内容');
  const bytes = Buffer.from(content, 'utf8');
  assertPlaintext(path.win32.basename(String(fileName || 'plugin.js')), bytes);
  try {
    const validated = validatePlugin(pluginsDir, bytes);
    const target = path.resolve(pluginsDir, validated.name + '.js');
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    const save = () => savePlugin(pluginsDir, validated, bytes);
    const pending = pendingInstalls.get(key) || Promise.resolve();
    const run = pending.then(save, save);
    pendingInstalls.set(key, run);
    try { return await run; }
    finally { if (pendingInstalls.get(key) === run) pendingInstalls.delete(key); }
  } catch (error) {
    if (!error.syscall) throw error;
    const message = busyCodes.has(error.code)
      ? '插件文件被占用或没有写入权限，已有插件保持不变。请关闭占用文件的程序，检查插件目录的写入权限后重新拖入。'
      : '插件安装失败，请检查插件目录的写入权限和剩余磁盘空间后重试。';
    throw Object.assign(pluginError(error.code, message), {syscall: error.syscall});
  }
}

module.exports = {
  loadPlugin, loadPlugins, buildRegistry, installedPlugins, installedPluginsInDir,
  resolvePluginFile, installPluginBuffer, extractStaticName, extractStaticVirtualHosts,
  normalizeVirtualHosts, isValidVirtualHost, PLUGIN_FILE, MAX_PLUGIN_BYTES,
};
