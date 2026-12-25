'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');

const {loadPlugin, installedPluginsInDir, installPluginBuffer} = require('../../src/host/plugins');
const {startPluginHost} = require('../../src/host/index');
const {createStandalonePluginsStore} = require('../../src/host/standalone-plugins');
const {createEntryModuleRegistry} = require('../../src/host/entries');
const {createPanelServer} = require('../../src/host/panel/server');
const {autoBindInstalledPlugin, auxSlotFor} = require('../../src/host/panel/controller');
const {assertBitrate, effectiveAllowLow} = require('../../src/host/catalog/audio-settings');
const bridgeServiceFile = path.resolve(__dirname, '../../src/bridge/service.js');
const bridgeServerFile = path.resolve(__dirname, '../../src/bridge/gateways/server.js');
const hasBridge = fs.existsSync(bridgeServiceFile) && fs.existsSync(bridgeServerFile);

const PURE_MITM_PLUGIN = `'use strict';
module.exports = {
  name: 'my-mitm',
  displayName: '我的自定义代理',
  version: '1.0.0',
  releaseDate: '2026-12-23',
  virtualHosts: {
    'custom.proxy.test': async (req, res) => {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({ok: true, host: 'custom.proxy.test', url: req.url}));
    },
  },
};
`;

const NO_AUTH_CATALOG_PLUGIN = `'use strict';
module.exports = {
  name: 'open-lib',
  displayName: '免登录开放曲库',
  version: '1.0.0',
  authKind: 'none',
  createProvider() {
    return {
      searchTracks: () => ({items: [{id: '1', title: 'Open Track', artists: ['Open'], durationMs: 120000}], total: 1}),
      getTrack: (id) => ({id, title: 'Open Track', artists: ['Open'], durationMs: 120000}),
      resolvePlayback: async () => ({url: 'https://open.example.test/1.flac', format: 'flac', bitrate: 900000}),
    };
  },
};
`;

const ANONYMOUS_INFERRED_PLUGIN = `'use strict';
module.exports = {
  name: 'anon-lib',
  displayName: '匿名公共库',
  anonymousBrowse: true,
  createProvider() {
    return {
      searchTracks: () => ({items: [], total: 0}),
      resolvePlayback: async () => ({url: 'https://anon.example.test/1.mp3', format: 'mp3', bitrate: 320000}),
    };
  },
};
`;

function request(port, {method = 'GET', path: reqPath, headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path: reqPath, headers}, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({status: res.statusCode, headers: res.headers, text, json});
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function sessionFor(panel) {
  const login = await request(panel.port, {path: '/?token=' + panel.token});
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const boot = await request(panel.port, {path: '/panel/v1/bootstrap', headers: {cookie}});
  return {cookie, csrf: boot.json.data.csrfToken};
}

function writeHeaders(panel, session) {
  return {
    cookie: session.cookie,
    'content-type': 'application/json',
    origin: 'http://127.0.0.1:' + panel.port,
    'sec-fetch-site': 'same-origin',
    'x-panel-csrf': session.csrf,
  };
}

test('音质 UI 与门限策略：删除跟随 DJ 软件设置、标注 320/128 kbps、低档隐藏拦截开关且默认放行 256k AAC', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '../../src/host/panel/public/app.js'), 'utf8');
  assert.equal(appSource.includes('优先使用 DJ 软件里的音质设置'), false);
  assert.equal(appSource.includes('负责对接已安装的曲库与自定义插件'), true);
  assert.equal(appSource.includes('同步流媒体曲库至DJ软件'), true);
  assert.equal(appSource.includes('从流媒体拉取最新歌单'), true);
  const {summarizeClientEntries} = require('../../src/host/system/integration');
  const named = summarizeClientEntries([
    {profile: 'serato', file: '/Applications/Serato DJ Lite.app/Contents/MacOS/Serato DJ Lite'},
    {profile: 'rekordbox', file: '/Applications/rekordbox 7/rekordbox.app/Contents/MacOS/rekordbox'},
    {profile: 'djay', file: '/Applications/djay Pro AI.app/Contents/MacOS/djay Pro AI'},
  ], {versions: {}, runningSet: new Set()});
  assert.equal(named.find((c) => c.clientId === 'serato').displayName, 'Serato DJ');
  assert.equal(named.find((c) => c.clientId === 'rekordbox').displayName, 'Rekordbox');
  assert.equal(named.find((c) => c.clientId === 'djay').displayName, 'djay Pro');

  const audioFn = /function audioOptions\(\)[\s\S]*?\n\}/.exec(appSource)?.[0] || '';
  assert.ok(audioFn.length > 0);
  assert.ok(audioFn.includes('无损优先（FLAC）'));
  assert.ok(audioFn.includes('极高（320 kbps）'));
  assert.ok(audioFn.includes('低（128 kbps）'));
  assert.ok(audioFn.includes('拦截低音质音源（防止演出误播）'));
  assert.equal(audioFn.includes('·'), false);
  assert.match(audioFn, /blockLowRow\.hidden\s*=\s*hide/);
  assert.match(audioFn, /blockLowHint\.hidden\s*=\s*hide/);
  assert.match(audioFn, /allowLowBitrate:\s*!blockLow\.checked/);
  assert.match(audioFn, /ignoreClientQuality:\s*true/);

  // 语义校验：无损 / 320k MP3 / 256k AAC(含VBR容差) 默认放行；192k AAC 与 256k/128k MP3 默认拦截
  assert.doesNotThrow(() => assertBitrate({lossless: true, bitrate: 1411000}, {allowLow: false}));
  assert.doesNotThrow(() => assertBitrate({format: 'mp3', codec: 'mp3', bitrate: 320000}, {allowLow: false}));
  assert.doesNotThrow(() => assertBitrate({format: 'm4a', codec: 'aac', bitrate: 256000}, {allowLow: false}));
  assert.doesNotThrow(() => assertBitrate({format: 'm4a', codec: 'aac', bitrate: 248000}, {allowLow: false}));
  assert.throws(() => assertBitrate({format: 'm4a', codec: 'aac', bitrate: 192000}, {allowLow: false}), {code: 'PLAYBACK_LOW_BITRATE'});
  assert.throws(() => assertBitrate({format: 'm4a', codec: 'aac', bitrate: 128000}, {allowLow: false}), {code: 'PLAYBACK_LOW_BITRATE'});
  assert.throws(() => assertBitrate({format: 'mp3', codec: 'mp3', bitrate: 256000}, {allowLow: false}), {code: 'PLAYBACK_LOW_BITRATE'});
  assert.throws(() => assertBitrate({format: 'mp3', codec: 'mp3', bitrate: 128000}, {allowLow: false}), {code: 'PLAYBACK_LOW_BITRATE'});
  assert.doesNotThrow(() => assertBitrate({format: 'mp3', codec: 'mp3', bitrate: 128000}, {allowLow: true}));
  assert.equal(effectiveAllowLow({quality: 'standard', allowLowBitrate: false}), true);
  assert.equal(effectiveAllowLow({quality: 'exhigh', allowLowBitrate: false}), false);
});

test('零私有插件 + 零 DJ 软件：纯自定义 virtualHostOnly 插件可独立启用、持久化、自启并接管虚拟主机', {skip: !hasBridge}, async (t) => {
  const {createServices} = require(bridgeServiceFile);
  const {createEntryHandler} = require(bridgeServerFile);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-standalone-vhost-'));
  const cleanups = [];
  t.after(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { await fn(); } catch {}
    }
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  });
  const pluginsDir = path.join(root, 'plugins');
  const sharedDir = path.join(root, 'shared');
  fs.mkdirSync(pluginsDir, {recursive: true});

  const services = createServices('generic', {stateDir: path.join(root, '.state', 'host'), sharedDir});
  const host = await startPluginHost({root, services, port: 0, quiet: true, allowEmpty: true});
  cleanups.push(async () => { await host.close(); services.close(); });

  const reg = createEntryModuleRegistry([]);
  const activeProviders = () => new Set(services.standalonePlugins.list());
  const networkPlan = () => reg.networkPlan(host.bindings.current(), {
    clients: ['djay', 'rekordbox', 'serato', 'traktor', 'virtualdj'],
    extraDomains: services.virtualHostDomains(activeProviders()),
  });

  let gwStarted = false;
  const panel = await createPanelServer({
    port: 0,
    stateDir: path.join(root, '.state', 'panel'),
    pluginsDir,
    registry: reg,
    networkPlan,
    standalonePlugins: services.standalonePlugins,
    bindings: {
      snapshot: () => ({revision: host.bindings.current().revision, clients: []}),
      providers: () => installedPluginsInDir(pluginsDir).map(({id, displayName, authKind}) => ({id, displayName, authKind})),
      unloaded: () => [],
    },
    integration: {
      inspect: async () => ({clients: [], ports: {17650: 'listen'}, certificate: {systemTrusted: true, status: 'pass'}}),
      health: async () => ({checks: [{id: 'catalog', status: 'pass'}, {id: 'certificate', status: 'pass'}]}),
    },
    gateway: {
      status: async () => {
        const net = networkPlan();
        return {
          supported: true, running: gwStarted, managedByPanel: gwStarted, external: false, elevated: false,
          pid: gwStarted ? process.pid : null, port: 443, hostsManaged: gwStarted,
          domains: net.interceptDomains, activeDomains: gwStarted ? net.interceptDomains : [],
          needsRefresh: false, needsGateway: net.interceptDomains.length > 0, reason: null,
        };
      },
      start: async () => { gwStarted = true; return {status: 'pass', started: true}; },
      stop: async () => { gwStarted = false; return {status: 'pass', stopped: true}; },
    },
    onInstallPlugin: async (item, opts) => {
      const saved = await installPluginBuffer(pluginsDir, item);
      const res = await autoBindInstalledPlugin({
        bindings: host.bindings,
        plugin: saved,
        candidates: opts.clients || [],
        standalonePlugins: services.standalonePlugins,
      });
      if (res.bound.some((b) => b.client === null)) await host.ensurePlugin(saved.id, {fresh: true});
      return {...saved, autoBound: res.bound, alreadyBound: res.alreadyBound};
    },
    onSetPluginBinding: async ({providerId, enabled}) => {
      if (enabled) {
        services.standalonePlugins.enable(providerId);
        await host.ensurePlugin(providerId);
        return {providerId, enabled: true, changed: [{client: null, slot: auxSlotFor('vhost', providerId), kind: 'standalone-virtual-host'}]};
      }
      services.standalonePlugins.disable(providerId);
      return {providerId, enabled: false, changed: [{client: null, slot: auxSlotFor('vhost', providerId), bound: false}]};
    },
  });
  cleanups.push(() => panel.close());

  const session = await sessionFor(panel);
  const scanBefore = await request(panel.port, {
    method: 'POST', path: '/panel/v1/discovery/scan', headers: writeHeaders(panel, session), body: '{}',
  });
  assert.equal(scanBefore.status, 200);
  assert.equal(scanBefore.json.data.clients.length, 0);

  // Install ONLY custom virtualHostOnly plugin with 0 DJ apps
  const installed = await request(panel.port, {
    method: 'POST', path: '/panel/v1/plugins/install', headers: writeHeaders(panel, session),
    body: JSON.stringify({fileName: 'my-mitm.js', content: PURE_MITM_PLUGIN, autoBind: true}),
  });
  assert.equal(installed.status, 200);
  assert.equal(installed.json.data.installed[0].autoBound.length, 1);
  assert.equal(installed.json.data.installed[0].autoBound[0].client, null);
  assert.deepEqual(installed.json.data.bindings.virtualHostBindings.map((v) => ({
    client: v.client, providerId: v.providerId, standalone: v.standalone, domains: v.domains, status: v.status,
  })), [{
    client: null, providerId: 'my-mitm', standalone: true, domains: ['custom.proxy.test'], status: 'ready',
  }]);

  // Network plan and wizard plan progress cleanly without any DJ app
  const planRes = await request(panel.port, {path: '/panel/v1/integration/plan', headers: {cookie: session.cookie}});
  assert.deepEqual(planRes.json.data.networkPlan.interceptDomains, ['custom.proxy.test']);
  assert.equal(planRes.json.data.networkPlan.needsCert, true);
  assert.equal(planRes.json.data.nextStep, 'health');

  // Auto-start must not skip in standalone mode
  const startAsk = await request(panel.port, {
    method: 'POST', path: '/panel/v1/gateway/start', headers: writeHeaders(panel, session),
    body: JSON.stringify({automatic: true}),
  });
  assert.equal(startAsk.status, 200);
  assert.deepEqual(startAsk.json.data.confirmationDomains, ['custom.proxy.test']);

  const startConfirmed = await request(panel.port, {
    method: 'POST', path: '/panel/v1/gateway/start', headers: writeHeaders(panel, session),
    body: JSON.stringify({automatic: true, consent: ['custom.proxy.test']}),
  });
  assert.equal(startConfirmed.status, 200);
  assert.equal(startConfirmed.json.data.gateway.running, true);

  // Entry handler serves the standalone virtualHost even with an empty bindingStore!
  const entryHandler = createEntryHandler({services, bindingStore: host.bindings});
  const srv = http.createServer((req, res) => {
    req.headers.host = 'custom.proxy.test';
    return entryHandler(req, res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); }));
  const vhostRes = await request(srv.address().port, {path: '/ping'});
  assert.equal(vhostRes.status, 200);
  assert.deepEqual(vhostRes.json, {ok: true, host: 'custom.proxy.test', url: '/ping'});

  // Fresh host restart automatically loads standalone plugin from shared/standalone-plugins.json without bindings.json
  const services2 = createServices('generic', {stateDir: path.join(root, '.state', 'host2'), sharedDir});
  const host2 = await startPluginHost({root, services: services2, port: 0, quiet: true, allowEmpty: false});
  cleanups.push(async () => { await host2?.close?.(); services2.close(); });
  assert.ok(host2, 'host should start cleanly with only standalone plugin enabled');
  assert.deepEqual(services2.virtualHostDomains(new Set()), ['custom.proxy.test']);

  // Disabling standalone plugin removes its domain immediately
  const disabled = await request(panel.port, {
    method: 'POST', path: '/panel/v1/plugins/binding', headers: writeHeaders(panel, session),
    body: JSON.stringify({providerId: 'my-mitm', enabled: false}),
  });
  assert.equal(disabled.status, 200);
  assert.deepEqual(services.standalonePlugins.list(), []);
  assert.deepEqual(services.virtualHostDomains(new Set()), []);
});

test('零私有插件：免登录自定义曲库插件（authKind: none / anonymousBrowse）自动就绪无需扫码或 Cookie', {skip: !hasBridge}, async (t) => {
  const {createServices} = require(bridgeServiceFile);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-noauth-plugin-'));
  const cleanups = [];
  t.after(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { await fn(); } catch {}
    }
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  });
  const pluginsDir = path.join(root, 'plugins');
  fs.mkdirSync(pluginsDir, {recursive: true});

  const savedOpen = await installPluginBuffer(pluginsDir, {fileName: 'open-lib.js', content: NO_AUTH_CATALOG_PLUGIN});
  const savedAnon = await installPluginBuffer(pluginsDir, {fileName: 'anon-lib.js', content: ANONYMOUS_INFERRED_PLUGIN});
  assert.equal(savedOpen.authKind, 'none');
  assert.equal(savedAnon.authKind, 'none');

  const meta = installedPluginsInDir(pluginsDir);
  assert.equal(meta.find((p) => p.id === 'open-lib')?.authKind, 'none');
  assert.equal(meta.find((p) => p.id === 'anon-lib')?.authKind, 'none');
  assert.equal(loadPlugin(savedOpen.file).authKind, 'none');
  assert.equal(loadPlugin(savedAnon.file).authKind, 'none');

  // Services treat authKind === 'none' as authenticated without any saved cookie
  const services = createServices('generic', {
    stateDir: path.join(root, 'state'),
    plugins: [savedOpen.file, savedAnon.file],
  });
  cleanups.push(() => services.close());
  const acc = await services.accountFor('open-lib', {required: true});
  assert.equal(acc.authenticated, true);
  assert.equal(acc.account.uid, 'local');
  assert.equal(services.accountRevisionOf('open-lib'), 'none');
  assert.equal(services.logoutAvailable('open-lib'), false);

  // Panel marks slot bound to authKind='none' plugin as 'ready' (never 'login')
  const panel = await createPanelServer({
    port: 0,
    stateDir: path.join(root, 'panel-state'),
    pluginsDir,
    bindings: {
      snapshot: () => ({revision: 1, clients: [{client: 'rekordbox', slots: [{slot: 'one', providerId: 'open-lib'}]}]}),
      providers: () => installedPluginsInDir(pluginsDir).map(({id, displayName, authKind}) => ({id, displayName, authKind})),
      unloaded: () => [],
    },
    accounts: {list: () => []},
    integration: {
      inspect: async () => ({clients: [{clientId: 'rekordbox'}], ports: {17650: 'listen'}, certificate: {systemTrusted: true, status: 'pass'}}),
      health: async () => ({checks: [{id: 'catalog', status: 'pass'}, {id: 'certificate', status: 'pass'}]}),
    },
  });
  cleanups.push(() => panel.close());
  const session = await sessionFor(panel);
  await request(panel.port, {
    method: 'POST', path: '/panel/v1/discovery/scan', headers: writeHeaders(panel, session),
    body: JSON.stringify({select: ['rekordbox']}),
  });
  const bindingsRes = await request(panel.port, {path: '/panel/v1/bindings', headers: {cookie: session.cookie}});
  const rb = bindingsRes.json.data.clients.find((c) => c.client === 'rekordbox');
  assert.equal(rb.slots.find((s) => s.slot === 'one').status, 'ready');
  assert.equal(bindingsRes.json.data.providerOptions.find((p) => p.id === 'open-lib').authKind, 'none');

  const planRes = await request(panel.port, {path: '/panel/v1/integration/plan', headers: {cookie: session.cookie}});
  assert.equal(planRes.json.data.steps.find((s) => s.id === 'login').status, 'pass');
});

test('standalone-plugins store 原子持久化、跨实例热感知与非法标识拦截', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-standalone-store-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'standalone-plugins.json');
  const s1 = createStandalonePluginsStore(file);
  const s2 = createStandalonePluginsStore(file);
  assert.deepEqual(s1.list(), []);
  assert.equal(s1.enable('my-mitm').changed, true);
  assert.equal(s1.enable('my-mitm').changed, false);
  assert.deepEqual(s2.list(), ['my-mitm']);
  assert.equal(s2.has('my-mitm'), true);
  assert.throws(() => s1.enable('../bad'), {code: 'BAD_PROVIDER'});
  assert.equal(s2.disable('my-mitm').changed, true);
  assert.deepEqual(s1.list(), []);
});
