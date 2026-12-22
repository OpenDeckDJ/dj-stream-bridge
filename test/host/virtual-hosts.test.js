'use strict';

const assert = require('node:assert/strict');
const {X509Certificate} = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {
  loadPlugin,
  buildRegistry,
  installedPluginsInDir,
  extractStaticVirtualHosts,
  installPluginBuffer,
} = require('../../src/host/plugins');
const {createEntryModuleRegistry} = require('../../src/host/entries');
const {createPlatformIntegration} = require('../../src/host/system/integration');
const {createRecoveryEngine} = require('../../src/host/system/recovery');
const {createBindingStore} = require('../../src/host/bindings');
const {createPluginLoader} = require('../../src/host/index');
const {slotHandler} = require('../../src/host/slots');
const {createPanelServer} = require('../../src/host/panel/server');
const {autoBindInstalledPlugin, auxSlotFor} = require('../../src/host/panel/controller');

const VHOST_PLUGIN = `'use strict';
module.exports = {
  name: 'virtual-demo',
  displayName: '虚拟接口示例',
  version: '1.0.0',
  releaseDate: '2026-12-23',
  virtualHosts: {
    // comment with fake.domain.test: () => {}
    'api.vendor.test': async (req, res) => {
      const nested = {'ignored.inner.test': 1};
      const body = JSON.stringify({answered: 'vendor', url: req.url, nested});
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(body);
    },
    "Status.Vendor.Test": async (req, res) => {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({ok: true}));
    },
  },
  createProvider() {
    return {searchTracks: () => ({items: [], total: 0})};
  },
};
`;

const CATALOG_PLUGIN = (name, displayName = name) => `'use strict';
module.exports = {
  name: ${JSON.stringify(name)},
  displayName: ${JSON.stringify(displayName)},
  createProvider() {
    return {
      searchTracks: () => ({items: [], total: 0}),
      resolvePlayback: async () => ({url: 'https://media.example.test/a.mp3'}),
    };
  },
};
`;

test('plugin virtualHosts validation, static extraction, and reserved host blocking', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-vhost-host-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const good = path.join(dir, 'virtual-demo.js');
  fs.writeFileSync(good, VHOST_PLUGIN);
  assert.deepEqual(extractStaticVirtualHosts(VHOST_PLUGIN), ['api.vendor.test', 'status.vendor.test']);

  const installed = installedPluginsInDir(dir);
  assert.equal(installed.length, 1);
  assert.deepEqual(installed[0].virtualHostDomains, ['api.vendor.test', 'status.vendor.test']);
  assert.equal(installed[0].virtualHostOnly, true);

  const loaded = loadPlugin(good);
  assert.deepEqual(loaded.virtualHostDomains, ['api.vendor.test', 'status.vendor.test']);
  assert.equal(loaded.virtualHostOnly, true);

  const reg = buildRegistry([loaded], {});
  assert.deepEqual(Object.keys(reg['virtual-demo'].virtualHosts).sort(), ['api.vendor.test', 'status.vendor.test']);
  assert.equal(reg['virtual-demo'].virtualHostOnly, true);

  // Pure virtualHosts plugin WITHOUT createProvider is accepted and gets a default stub provider.
  const noProv = path.join(dir, 'pure-vhost.js');
  fs.writeFileSync(noProv, `module.exports = {name: 'pure-vhost', virtualHosts: {'custom.any.test': (req, res) => res.end('ok')}};`);
  const pureLoaded = loadPlugin(noProv);
  assert.equal(pureLoaded.virtualHostOnly, true);
  assert.deepEqual(pureLoaded.virtualHostDomains, ['custom.any.test']);
  const pureReg = buildRegistry([pureLoaded], {});
  assert.deepEqual(pureReg['pure-vhost'].searchTracks('q', {}), {items: [], total: 0});
  assert.equal(pureReg['pure-vhost'].virtualHostOnly, true);

  const badCases = [
    ['empty-plugin', `module.exports = {name: 'empty-plugin'};`, /createProvider.*virtualHosts/],
    ['bad-host', `module.exports = {name: 'bad-host', virtualHosts: {'not a host': () => {}}, createProvider: () => ({})};`, /virtualHosts 主机名不合法/],
    ['bad-local', `module.exports = {name: 'bad-local', virtualHosts: {'printer.local': () => {}}, createProvider: () => ({})};`, /virtualHosts 主机名不合法/],
    ['bad-localhost', `module.exports = {name: 'bad-localhost', virtualHosts: {'sub.localhost': () => {}}, createProvider: () => ({})};`, /virtualHosts 主机名不合法/],
    ['bad-handler', `module.exports = {name: 'bad-handler', virtualHosts: {'api.vendor.test': 'nope'}, createProvider: () => ({})};`, /virtualHosts 处理函数缺失/],
    ['dup-case', `module.exports = {name: 'dup-case', virtualHosts: {'API.Vendor.Test': () => {}, 'api.vendor.test': () => {}}, createProvider: () => ({})};`, /virtualHosts 主机名重复/],
    ['bad-type', `module.exports = {name: 'bad-type', virtualHosts: ['api.vendor.test'], createProvider: () => ({})};`, /virtualHosts 必须是/],
  ];
  for (const [name, src, errRe] of badCases) {
    const file = path.join(dir, name + '.js');
    fs.writeFileSync(file, src);
    assert.throws(() => loadPlugin(file), errRe);
  }
});

test('dynamic extraDomains join networkPlan, permittedDomains, and runtime cert generation', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-vhost-plan-'));
  t.after(() => fs.rmSync(rootDir, {recursive: true, force: true}));

  const modules = [{id: 'first', slot: 'one', domains: () => ({intercept: ['a.catalog.test'], passthrough: []})}];
  const reg = createEntryModuleRegistry(modules);
  const bindings = [{client: 'djay', slots: {one: 'amber'}}];

  let extra = [];
  const networkPlan = () => reg.networkPlan(bindings, {clients: ['djay'], extraDomains: extra});
  const allowedDomains = () => reg.permittedDomains({clients: ['djay'], extraDomains: extra});

  assert.deepEqual(networkPlan().interceptDomains, ['a.catalog.test']);
  const stateDir = path.join(rootDir, 'state');
  const recovery = createRecoveryEngine({stateDir, mode: 'managed'});
  const integration = createPlatformIntegration({
    rootDir, stateDir, recovery, networkPlan,
    certDomains: allowedDomains, hostsDomains: allowedDomains,
  });

  await integration.ensureMaterials();
  let cert = new X509Certificate(fs.readFileSync(path.join(rootDir, 'certs', 'server.pem')));
  assert.equal(cert.checkHost('a.catalog.test'), 'a.catalog.test');
  assert.equal(cert.checkHost('api.vendor.test'), undefined);

  // Dynamically add a plugin virtual host AFTER createPlatformIntegration was constructed.
  extra = ['api.vendor.test'];
  assert.deepEqual(networkPlan().interceptDomains, ['a.catalog.test', 'api.vendor.test']);
  const updated = await integration.ensureMaterials();
  assert.equal(updated.status, 'pass');
  assert.equal(updated.certUpdated, true);
  cert = new X509Certificate(fs.readFileSync(path.join(rootDir, 'certs', 'server.pem')));
  assert.equal(cert.checkHost('api.vendor.test'), 'api.vendor.test');
});

test('autoBindInstalledPlugin binds catalog and virtual-host plugins cleanly without clobbering existing slots', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-autobind-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const pluginsDir = path.join(root, 'plugins');
  const bindingsFile = path.join(root, 'bindings.json');
  fs.mkdirSync(pluginsDir, {recursive: true});

  const loader = createPluginLoader({dir: pluginsDir, allowEmpty: true});
  const store = createBindingStore({
    file: bindingsFile,
    prepare: loader.prepare,
    resolvePaths: async (rows) => new Map(rows.map((r) => ['/fake/' + r.client, r.client])),
  });
  t.after(async () => { store.close(); await loader.closePlugins(); });
  await store.reload();

  // 1. First catalog plugin auto-binds to slot "one" across installed clients.
  const first = await installPluginBuffer(pluginsDir, {fileName: 'alpha.js', content: CATALOG_PLUGIN('alpha', 'Alpha')});
  const r1 = await autoBindInstalledPlugin({bindings: store, plugin: first, candidates: ['djay', 'serato']});
  assert.equal(r1.alreadyBound, false);
  assert.deepEqual(r1.bound.map((b) => [b.client, b.slot]), [['djay', 'one'], ['serato', 'one']]);
  assert.equal(store.current().get('djay', 'one')?.provider, 'alpha');
  assert.equal(store.current().get('serato', 'one')?.provider, 'alpha');

  // 2. Second catalog plugin auto-binds to slot "two" without overwriting slot "one".
  const second = await installPluginBuffer(pluginsDir, {fileName: 'beta.js', content: CATALOG_PLUGIN('beta', 'Beta')});
  const r2 = await autoBindInstalledPlugin({bindings: store, plugin: second, candidates: ['djay', 'serato']});
  assert.deepEqual(r2.bound.map((b) => [b.client, b.slot]), [['djay', 'two'], ['serato', 'two']]);
  assert.equal(store.current().get('djay', 'one')?.provider, 'alpha');
  assert.equal(store.current().get('djay', 'two')?.provider, 'beta');

  // 3. Pure virtual-host plugin auto-binds to vhost-<id> without touching one/two.
  const vhost = await installPluginBuffer(pluginsDir, {fileName: 'virtual-demo.js', content: VHOST_PLUGIN});
  assert.equal(vhost.virtualHostOnly, true);
  assert.deepEqual(vhost.virtualHostDomains, ['api.vendor.test', 'status.vendor.test']);
  const r3 = await autoBindInstalledPlugin({bindings: store, plugin: vhost, candidates: ['djay', 'serato'], focusClient: 'serato'});
  const expectedSlot = auxSlotFor('vhost', 'virtual-demo');
  assert.deepEqual(r3.bound, [{client: 'serato', slot: expectedSlot, kind: 'virtual-host'}]);
  assert.equal(store.current().get('serato', expectedSlot)?.provider, 'virtual-demo');
  assert.equal(store.current().get('serato', 'one')?.provider, 'alpha');
  assert.equal(store.current().get('serato', 'two')?.provider, 'beta');

  // 4. Third catalog plugin when one & two are full binds to ext-<id> without clobbering.
  const third = await installPluginBuffer(pluginsDir, {fileName: 'gamma.js', content: CATALOG_PLUGIN('gamma', 'Gamma')});
  const r4 = await autoBindInstalledPlugin({bindings: store, plugin: third, candidates: ['djay', 'serato']});
  assert.equal(r4.bound.length, 1);
  assert.equal(r4.bound[0].slot, auxSlotFor('ext', 'gamma'));
  assert.equal(store.current().get('djay', 'one')?.provider, 'alpha');
  assert.equal(store.current().get('djay', 'two')?.provider, 'beta');

  // 5. Re-installing an already-bound plugin does not duplicate slots.
  const r5 = await autoBindInstalledPlugin({bindings: store, plugin: vhost, candidates: ['djay', 'serato']});
  assert.equal(r5.alreadyBound, true);
  assert.deepEqual(r5.bound, []);

  // 6. GET /v1/slots omits pure virtual-host auxiliary slots so OnlineSource stays clean.
  const srv = http.createServer(slotHandler('serato', null, loader.plugins, path.join(root, 'idmap.json'), {bindings: store}));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); }));
  const slotsRes = await fetch('http://127.0.0.1:' + srv.address().port + '/v1/slots');
  const slotsJson = await slotsRes.json();
  assert.equal(slotsJson.one, 'alpha');
  assert.equal(slotsJson.two, 'beta');
  assert.equal(Object.hasOwn(slotsJson, expectedSlot), false);
});

test('panel UI shows unknown-source plugin warning and exposes plugin auto-bind & virtualHost metadata', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-vhost-panel-'));
  const pluginsDir = path.join(dir, 'plugins');
  fs.mkdirSync(pluginsDir, {recursive: true});

  let boundAux = false;
  let capturedAutoBind = null;
  const panel = await createPanelServer({
    port: 0,
    stateDir: path.join(dir, 'state'),
    pluginsDir,
    bindings: {
      providers: () => (boundAux ? [{id: 'virtual-demo', displayName: '虚拟接口示例'}] : []),
      snapshot: () => ({
        revision: 1,
        clients: boundAux ? [{client: 'djay', slots: [{slot: 'vhost-virtual-demo', providerId: 'virtual-demo', bindingRevision: 1}]}] : [],
      }),
    },
    onInstallPlugin: async (item, opts) => {
      capturedAutoBind = opts?.autoBind;
      const saved = await installPluginBuffer(pluginsDir, item);
      if (opts?.autoBind !== false) boundAux = true;
      return {...saved, autoBound: boundAux ? [{client: 'djay', slot: 'vhost-virtual-demo', kind: 'virtual-host'}] : []};
    },
    onSetPluginBinding: async ({providerId, enabled}) => {
      boundAux = Boolean(enabled);
      return {providerId, enabled: boundAux, changed: []};
    },
  });
  t.after(async () => {
    await panel.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  // Static HTML & JS contain the mandatory warning and confirmation modal.
  const html = await (await fetch('http://127.0.0.1:' + panel.port + '/')).text();
  const appJs = await (await fetch('http://127.0.0.1:' + panel.port + '/app.js')).text();
  assert.match(html, /id="plugin-confirm"/);
  assert.match(html, /请不要随意加载未知来源的插件/);
  assert.match(appJs, /请不要随意加载未知来源的插件/);
  assert.match(appJs, /confirmPluginLoad/);

  const authRes = await fetch(panel.url, {redirect: 'manual'});
  const cookie = authRes.headers.get('set-cookie').split(';')[0];
  const base = 'http://127.0.0.1:' + panel.port;
  const boot = await (await fetch(base + '/panel/v1/bootstrap', {headers: {cookie}})).json();
  const headers = {cookie, origin: base, 'sec-fetch-site': 'same-origin', 'x-panel-csrf': boot.data.csrfToken, 'content-type': 'application/json'};

  const inst = await (await fetch(base + '/panel/v1/plugins/install', {
    method: 'POST', headers,
    body: JSON.stringify({files: [{fileName: 'virtual-demo.js', content: VHOST_PLUGIN}], autoBind: true}),
  })).json();
  assert.equal(inst.ok, true);
  assert.equal(capturedAutoBind, true);
  assert.deepEqual(inst.data.installed[0].virtualHostDomains, ['api.vendor.test', 'status.vendor.test']);
  assert.equal(inst.data.installed[0].autoBound.length, 1);

  // Auxiliary vhost slot is separated from catalog one/two slots and marked ready.
  const bView = inst.data.bindings;
  assert.equal(bView.virtualHostBindings.length, 1);
  assert.equal(bView.virtualHostBindings[0].status, 'ready');
  assert.deepEqual(bView.virtualHostBindings[0].domains, ['api.vendor.test', 'status.vendor.test']);
  const djayRow = bView.clients.find((c) => c.client === 'djay');
  assert.deepEqual(djayRow.slots.map((s) => s.slot), ['one', 'two']);

  // Disable auxiliary binding via /panel/v1/plugins/binding.
  const toggled = await (await fetch(base + '/panel/v1/plugins/binding', {
    method: 'POST', headers,
    body: JSON.stringify({providerId: 'virtual-demo', enabled: false}),
  })).json();
  assert.equal(toggled.ok, true);
  assert.equal(toggled.data.bindings.virtualHostBindings.length, 0);
});
