'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const MAX_PLUGIN_BYTES = 512 * 1024;
const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{1,31}$/;
const PLUGIN_FILE = /^[a-z0-9][a-z0-9-]{1,31}\.js$/;
const loadedStamps = new Map();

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
  catch { throw pluginError('PLUGIN_MISSING', '找不到插件文件：' + resolved); }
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
  const {name, createProvider} = mod;
  if (typeof name !== 'string' || !PLUGIN_NAME.test(name)) {
    throw pluginError('PLUGIN_INVALID', '插件需导出合法的 name');
  }
  if (typeof createProvider !== 'function') throw pluginError('PLUGIN_INVALID', '插件需导出 createProvider(api)');
  const authKind = mod.authKind === 'session' ? 'session' : 'cookie';
  const chartPlaylistId = typeof mod.chartPlaylistId === 'string' ? mod.chartPlaylistId : null;
  const curatedPlaylistIds = Array.isArray(mod.curatedPlaylistIds)
    ? [...new Set(mod.curatedPlaylistIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))].slice(0, 20)
    : [];
  const createAuth = typeof mod.createAuth === 'function' ? mod.createAuth : null;
  const verifyCookie = typeof mod.verifyCookie === 'function' ? mod.verifyCookie : null;
  const refreshCookie = typeof mod.refreshCookie === 'function' ? mod.refreshCookie : null;
  const displayName = typeof mod.displayName === 'string' && mod.displayName.trim() ? mod.displayName.trim() : name;
  const localApi = mod.localApi === true;
  return {name, displayName, slot, file: resolved, createProvider, authKind, chartPlaylistId, curatedPlaylistIds, createAuth, verifyCookie, refreshCookie, localApi};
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
    if (typeof plugin.createAuth === 'function') {
      Object.defineProperty(provider, 'createAuth', {value: plugin.createAuth, enumerable: false, configurable: true});
    }
    if (typeof plugin.verifyCookie === 'function') {
      Object.defineProperty(provider, 'verifyCookie', {value: plugin.verifyCookie, enumerable: false, configurable: true});
    }
    if (typeof plugin.refreshCookie === 'function') {
      Object.defineProperty(provider, 'refreshCookie', {value: plugin.refreshCookie, enumerable: false, configurable: true});
    }
    Object.defineProperties(provider, {
      authKind: {value: plugin.authKind || 'cookie', enumerable: false, configurable: true},
      chartPlaylistId: {value: plugin.chartPlaylistId ?? null, enumerable: false, configurable: true},
      curatedPlaylistIds: {value: plugin.curatedPlaylistIds || [], enumerable: false, configurable: true},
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
    const loginMethods = parseStaticLoginMethods(src);
    const exact = e.name === id + '.js';
    const candidate = {
      id, displayName, loginMethods, file: full, fileName: e.name,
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

function installPluginBuffer(pluginsDir, {fileName = 'plugin.js', content} = {}) {
  if (typeof content !== 'string') throw pluginError('PLUGIN_INVALID', '缺少插件文件内容');
  const bytes = Buffer.from(content, 'utf8');
  assertPlaintext(String(fileName || 'plugin.js'), bytes);
  fs.mkdirSync(pluginsDir, {recursive: true});
  const tmp = path.join(pluginsDir, '.validate-' + randomUUID() + '.js');
  let validated;
  try {
    fs.writeFileSync(tmp, bytes, {mode: 0o644});
    validated = loadPlugin(tmp, {fresh: true});
  } finally {
    try { delete require.cache[require.resolve(tmp)]; } catch {}
    loadedStamps.delete(path.resolve(tmp));
    try { fs.rmSync(tmp, {force: true}); } catch {}
  }

  const existingSameId = [];
  try {
    for (const e of fs.readdirSync(pluginsDir, {withFileTypes: true})) {
      if (!e.isFile() || e.name.startsWith('.') || !/\.js$/i.test(e.name)) continue;
      const full = path.join(pluginsDir, e.name);
      try {
        const src = fs.readFileSync(full, 'utf8');
        if (extractStaticName(src, e.name) === validated.name) existingSameId.push({file: full, fileName: e.name});
      } catch {}
    }
  } catch {}

  const targetName = validated.name + '.js';
  const targetPath = path.join(pluginsDir, targetName);
  const stage = path.join(pluginsDir, '.stage-' + randomUUID() + '.tmp');
  try {
    fs.writeFileSync(stage, bytes, {mode: 0o644});
    fs.renameSync(stage, targetPath);
  } finally {
    try { fs.rmSync(stage, {force: true}); } catch {}
  }
  try { delete require.cache[require.resolve(targetPath)]; } catch {}
  loadedStamps.delete(path.resolve(targetPath));

  let replaced = false;
  let previousFileName = null;
  for (const prev of existingSameId) {
    replaced = true;
    previousFileName ||= prev.fileName;
    if (path.resolve(prev.file) !== path.resolve(targetPath)) {
      try { delete require.cache[require.resolve(prev.file)]; } catch {}
      loadedStamps.delete(path.resolve(prev.file));
      try { fs.rmSync(prev.file, {force: true}); } catch {}
    }
  }
  return {
    id: validated.name,
    displayName: validated.displayName,
    fileName: targetName,
    file: targetPath,
    replaced,
    previousFileName,
    size: bytes.length,
  };
}

module.exports = {
  loadPlugin, loadPlugins, buildRegistry, installedPlugins, installedPluginsInDir,
  resolvePluginFile, installPluginBuffer, extractStaticName, PLUGIN_FILE, MAX_PLUGIN_BYTES,
};
