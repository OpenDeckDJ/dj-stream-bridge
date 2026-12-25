'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {listenCatalogRouter, profiles} = require('./router');
const {createBindingStore, readBindings, resolveBindingPaths} = require('./bindings');
const {loadPlugin, buildRegistry, installedPluginsInDir, resolvePluginFile} = require('./plugins');
const {createTransport} = require('./transport');
const {slotHandler} = require('./slots');
const {createPlaybackTable} = require('./catalog/playback');
const {createLoginFlowCoordinator} = require('./accounts/login-flows');
const {createCatalogCache} = require('./catalog/cache');
const {createCatalogWriter} = require('./catalog/write');
const {createAudioSettingsStore} = require('./catalog/audio-settings');
const {createStandalonePluginsStore} = require('./standalone-plugins');
const {createSectionRoutesStore} = require('./section-routes');

const closeServer = (server) => (typeof server?.close === 'function' ? new Promise((r) => { server.close(r); server.closeAllConnections?.(); }) : Promise.resolve());

function installedNames(dir) {
  return new Set(installedPluginsInDir(dir).map((item) => item.id));
}

async function ensureCatalogApi(base) {
  let target;
  try { target = new URL(base); } catch { throw new Error('曲库 API 地址无效：' + base); }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('曲库 API 地址无效：' + base);
  try { await fetch(target, {signal: AbortSignal.timeout(2000), redirect: 'manual'}); }
  catch (e) { throw new Error('曲库 API 不可达：' + base + '（' + (e.cause?.code || e.name || '连接失败') + '）。已中止启动，未开始监听。'); }
}

function createPluginLoader({dir, catalogBase, transport, pluginOptions, services, plugins = {current: new Map()}, allowEmpty = false, hasStandalone = null} = {}) {
  const adopted = new Set(), managed = new Map();
  let anonymous = null;
  const apiFor = (name) => (typeof transport === 'function' ? transport(name) : transport || (anonymous ||= createTransport({base: catalogBase})));
  const optionsFor = (name) => (typeof pluginOptions === 'function' ? (pluginOptions(name) || {}) : (pluginOptions || {}));

  function openPlugin(name, track, {fresh = false} = {}) {
    const pluginFile = resolvePluginFile(dir, name);
    if (!pluginFile) throw Object.assign(new Error('找不到插件文件：' + name), {code: 'PLUGIN_MISSING'});
    const loaded = loadPlugin(pluginFile, {fresh});
    if (loaded.name !== name) throw Object.assign(new Error('插件声明的 name 与目标标识不一致'), {code: 'PLUGIN_INVALID'});
    let provider, resource;
    try {
      provider = buildRegistry([loaded], apiFor(name), optionsFor(name))[loaded.name];
      let closed = false;
      resource = {async close() { if (!closed) { closed = true; await provider?.close?.(); } }};
      track?.(resource);
      if (typeof provider.searchTracks !== 'function' && !(typeof provider.listFeeds === 'function' && typeof provider.readFeed === 'function')) {
        throw Object.assign(new Error('缺少 searchTracks 或 listFeeds/readFeed'), {code: 'PLUGIN_INVALID'});
      }
    } catch (e) { if (resource) e.resource = resource; throw e; }
    return {entry: {name, provider, chartId: loaded.chartPlaylistId, localApi: loaded.localApi === true}, resource};
  }

  function ensureLoadedSync(name) {
    if (!name || plugins.current.has(name)) {
      const entry = plugins.current.get(name);
      if (entry && typeof services?.adoptProvider === 'function' && !adopted.has(name)) {
        services.adoptProvider(name, entry.provider);
        adopted.add(name);
      }
      return Boolean(entry);
    }
    if (!installedNames(dir).has(name)) return false;
    const p = openPlugin(name, null, {fresh: false});
    const next = new Map(plugins.current);
    next.set(name, p.entry);
    plugins.current = next;
    managed.set(name, p.resource);
    if (typeof services?.adoptProvider === 'function') {
      services.adoptProvider(name, p.entry.provider);
      adopted.add(name);
    }
    return true;
  }

  async function ensureLoaded(name, {fresh = false} = {}) {
    if (!fresh && plugins.current.has(name)) {
      const entry = plugins.current.get(name);
      if (typeof services?.adoptProvider === 'function' && !adopted.has(name)) {
        services.adoptProvider(name, entry.provider);
        adopted.add(name);
      }
      return true;
    }
    const p = openPlugin(name, null, {fresh});
    const prevResource = managed.get(name);
    const next = new Map(plugins.current);
    next.set(name, p.entry);
    plugins.current = next;
    managed.set(name, p.resource);
    if (typeof services?.adoptProvider === 'function') {
      services.adoptProvider(name, p.entry.provider);
      adopted.add(name);
    }
    if (fresh) services?.catalogCache?.invalidateProvider?.(name, {reason: 'plugin_updated'});
    try { await prevResource?.close?.(); } catch {}
    return true;
  }

  async function reloadPlugin(name) {
    if (!plugins.current.has(name)) return false;
    return ensureLoaded(name, {fresh: true});
  }

  async function prepare({rows, paths, phase, track}) {
    const next = new Map(plugins.current), accepted = [], opened = [], installed = installedNames(dir);
    let probe = false;
    for (const row of rows) {
      const slots = {};
      let requested = 0, bound = 0;
      for (const [slot, name] of Object.entries(row.slots)) {
        if (name === null) { slots[slot] = null; continue; }
        requested += 1;
        if (!installed.has(name)) {
          const err = Object.assign(new Error(row.client + '/' + slot + ' 未安装插件 ' + name), {code: 'PLUGIN_MISSING', client: row.client, slot, plugin: name});
          if (phase === 'reload') throw err;
          console.error(err.message); continue;
        }
        if (!next.has(name)) {
          try {
            const p = openPlugin(name, track);
            if (p.entry.localApi) probe = true;
            next.set(name, p.entry);
            opened.push([name, p.resource]);
          } catch (e) {
            const code = e.code || 'PLUGIN_INVALID';
            console.error(row.client + '/' + slot + ' 插件 ' + name + ' 启动失败 [' + code + ']：' + e.message);
            if (phase === 'reload') throw Object.assign(e, {code, client: row.client, slot, plugin: name});
            await e.resource?.close?.(); continue;
          }
        }
        slots[slot] = name; bound += 1;
      }
      if (phase === 'start' && requested > 0 && bound === 0) continue;
      accepted.push(row.executable !== undefined ? {client: row.client, executable: row.executable, slots} : {client: row.client, slots});
    }
    if (phase === 'start' && !allowEmpty && !accepted.some((r) => Object.values(r.slots).some((n) => n !== null))
      && !(typeof hasStandalone === 'function' && hasStandalone(installed))) {
      throw new Error('没有可用的绑定，曲库路由未启动');
    }
    if (probe) await ensureCatalogApi(catalogBase);
    const clients = new Set(accepted.map((r) => r.client));
    const filtered = new Map([...paths].filter(([, c]) => clients.has(c)));
    return {
      rows: accepted, paths: filtered,
      commit() {
        const previous = plugins.current, added = [];
        plugins.current = next;
        try {
          for (const [name, resource] of opened) { managed.set(name, resource); added.push(name); }
          if (typeof services?.adoptProvider === 'function') {
            for (const [name, entry] of next) {
              if (!adopted.has(name)) { services.adoptProvider(name, entry.provider); adopted.add(name); }
            }
          }
        } catch (e) {
          plugins.current = previous;
          for (const name of added) managed.delete(name);
          throw e;
        }
      },
    };
  }

  async function closePlugins() {
    const list = [...managed.values()].reverse();
    managed.clear();
    for (const r of list) { try { await r?.close?.(); } catch {} }
  }

  async function materialize(snapshot) {
    if (typeof snapshot?.list !== 'function' || typeof snapshot?.hasClient !== 'function') return;
    const rows = [...profiles].filter((c) => snapshot.hasClient(c)).map((client) => ({
      client, slots: Object.fromEntries(snapshot.list(client).map((i) => [i.slot, i.provider])),
    }));
    if (!rows.length) return;
    const created = [];
    try {
      (await prepare({rows, paths: new Map(), phase: snapshot.revision === 0 ? 'start' : 'reload', track: (r) => created.push(r)}))?.commit?.();
    } catch (e) {
      for (const r of created.reverse()) { try { await r?.close?.(); } catch {} }
      throw e;
    }
  }

  return {plugins, prepare, closePlugins, materialize, reloadPlugin, ensureLoaded, ensureLoadedSync};
}

async function startPluginHost({
  root, sharedDir, services, bindings, plugins: pluginsOption, transport, pluginOptions, port,
  catalogBase = process.env.BRIDGE_CATALOG_API || 'http://127.0.0.1:3000', quiet = false, allowEmpty = false,
} = {}) {
  const stateRoot = path.resolve(root || process.env.BRIDGE_STATE_DIR || path.join(__dirname, '..'));
  const resolvedSharedDir = sharedDir || path.join(stateRoot, 'shared');
  const dir = path.join(stateRoot, 'plugins'), file = path.join(stateRoot, 'bindings.json');
  const standalone = services?.standalonePlugins
    || createStandalonePluginsStore(path.join(resolvedSharedDir, 'standalone-plugins.json'));
  const loader = createPluginLoader({
    dir, catalogBase, transport, pluginOptions, services,
    plugins: pluginsOption || {current: new Map()}, allowEmpty,
    hasStandalone: (installed) => standalone.list().some((n) => installed.has(n)),
  });

  if (!bindings && !allowEmpty) {
    const names = installedNames(dir);
    if (!names.size) { console.log('未安装插件。请将可信的本地插件放入 ' + dir); return; }
    const rows = fs.existsSync(file) ? readBindings(file) : [];
    if (!rows.some((r) => Object.values(r.slots).some((n) => n !== null))
      && !standalone.list().some((n) => names.has(n))) {
      console.log('已安装 ' + [...names].join('、') + '，尚未绑定插槽。请配置 bindings.json。');
      return;
    }
  }

  const ownsStore = !bindings;
  const store = bindings || createBindingStore({
    file, prepare: loader.prepare, watch: false,
    resolvePaths: (rows) => resolveBindingPaths(rows, {sharedDir: resolvedSharedDir}),
  });
  const playback = createPlaybackTable();
  const catalogCache = services?.catalogCache || createCatalogCache();
  const loginFlows = createLoginFlowCoordinator({onAccountReplaced: (name) => catalogCache.invalidateProvider(name, {reason: 'account'})});
  const writer = createCatalogWriter();
  const audioSettings = services?.audioSettings || createAudioSettingsStore(path.join(stateRoot, 'shared', 'audio-settings.json'));
  let bindingProviders = new Map();

  function noteBindings(snapshot) {
    loginFlows.onSnapshot(snapshot);
    if (typeof snapshot?.list !== 'function' || typeof snapshot?.hasClient !== 'function') return;
    const next = new Map();
    for (const client of profiles) {
      if (!snapshot.hasClient(client)) continue;
      for (const item of snapshot.list(client)) {
        const key = client + '\0' + item.slot, prev = bindingProviders.get(key);
        next.set(key, item.provider);
        if (prev && prev !== item.provider) {
          catalogCache.invalidateProvider(prev, {reason: 'rebind'});
          catalogCache.invalidateProvider(item.provider, {reason: 'rebind'});
        }
      }
    }
    for (const [k, name] of bindingProviders) if (!next.has(k)) catalogCache.invalidateProvider(name, {reason: 'rebind'});
    bindingProviders = next;
  }

  const unsubscribe = store.subscribe?.(noteBindings) || (() => {});
  const createdHandlers = [];
  let server, stopped = false;
  async function close() {
    if (stopped) return;
    stopped = true;
    unsubscribe(); loginFlows.close(); catalogCache.clear();
    if (ownsStore) store.close();
    playback.close();
    await closeServer(server);
    for (const h of createdHandlers) { try { h.close?.(); } catch {} }
    createdHandlers.length = 0;
    await loader.closePlugins();
  }
  try {
    if (ownsStore || store.current().revision === 0) await store.reload();
    if (!ownsStore) await loader.materialize(store.current());
    for (const name of standalone.list()) {
      try { await loader.ensureLoaded(name); }
      catch (e) { console.error('独立插件 ' + name + ' 启动失败 [' + (e.code || 'PLUGIN_INVALID') + ']：' + e.message); }
    }
    const sectionRoutes = services?.sectionRoutes
      || createSectionRoutesStore(path.join(resolvedSharedDir, 'section-routes.json'));
    const installedSet = installedNames(dir);
    services?.setProviderLoader?.(loader.ensureLoadedSync);
    for (const name of sectionRoutes.referencedProviders()) {
      if (!installedSet.has(name)) continue;
      try { await loader.ensureLoaded(name); }
      catch (e) { console.error('板块编排插件 ' + name + ' 启动失败 [' + (e.code || 'PLUGIN_INVALID') + ']：' + e.message); }
    }
    server = await listenCatalogRouter(new Map(), (client) => {
      const h = slotHandler(
        client, null, loader.plugins, path.join(stateRoot, '.state', client, 'idmap.json'),
        {services, bindings: store, withAccount: services?.withAccount, playback, loginFlows, catalogCache, writer, audioSettings},
      );
      createdHandlers.push(h);
      return h;
    }, {bindings: store, port, crlFile: path.join(stateRoot, 'certs', 'ca.crl')});
    store.watch();
  } catch (e) { await close(); throw e; }
  if (!quiet) console.log('曲库路由 http://127.0.0.1:' + server.address().port + '/v1/slots');
  return {server, services, bindings: store, close, reloadPlugin: loader.reloadPlugin, ensurePlugin: loader.ensureLoaded};
}

module.exports = {startPluginHost, createPluginLoader};
