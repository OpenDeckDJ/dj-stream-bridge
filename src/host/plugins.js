'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_PLUGIN_BYTES = 512 * 1024;
const PLUGIN_FILE = /^[a-z0-9][a-z0-9-]{1,31}\.js$/;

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

function loadPlugin(file, {slot = 1} = {}) {
  if (!file) return null;
  const resolved = path.resolve(file);
  let stat;
  try { stat = fs.statSync(resolved); }
  catch { throw pluginError('PLUGIN_MISSING', '找不到插件文件：' + resolved); }
  if (!stat.isFile()) throw pluginError('PLUGIN_INVALID', '插件必须是单个文件：' + resolved);
  if (stat.size > MAX_PLUGIN_BYTES) throw pluginError('PLUGIN_INVALID', '插件文件超出大小限制：' + resolved);
  const bytes = fs.readFileSync(resolved);
  assertPlaintext(resolved, bytes);
  const mod = require(resolved);
  if (!mod || typeof mod !== 'object') throw pluginError('PLUGIN_INVALID', '插件必须导出对象');
  const {name, createProvider} = mod;
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(name)) {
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

function installedPlugins(root) {
  const dir = path.join(root, 'plugins');
  let files = [];
  try { files = fs.readdirSync(dir, {withFileTypes: true}); } catch { return []; }
  const out = [];
  for (const e of files) {
    if (!e.isFile() || !PLUGIN_FILE.test(e.name)) continue;
    const id = e.name.slice(0, -3);
    let displayName = id;
    let loginMethods = [];
    try {
      const src = fs.readFileSync(path.join(dir, e.name), 'utf8');
      const m = src.match(/displayName\s*:\s*['"]([^'"]+)['"]/);
      if (m?.[1]) displayName = m[1].trim();
      loginMethods = parseStaticLoginMethods(src);
    } catch {}
    out.push({id, displayName, loginMethods, file: path.join(dir, e.name)});
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

module.exports = {loadPlugin, loadPlugins, buildRegistry, installedPlugins, PLUGIN_FILE};
