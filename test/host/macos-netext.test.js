'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {buildNetExtPolicy, bundlePrefixOf, createMacNetExtClient} = require('../../src/host/system/macos-netext');
const {createEntryModuleRegistry} = require('../../src/host/entries');
const {createPanelServer} = require('../../src/host/panel/server');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'djb-netext-host-'));
}

test('buildNetExtPolicy isolates domains per bound DJ client and skips native-only VirtualDJ', () => {
  const registry = createEntryModuleRegistry([
    {
      id: 'alpha',
      slot: 'one',
      supportsClient: (c) => c !== 'crossdj',
      domains: ({clients}) => ({
        intercept: clients.some((c) => c !== 'virtualdj') ? ['api.slot-one.example', 'login.slot-one.example'] : [],
        passthrough: [],
        oauthBrowser: clients.some((c) => c !== 'virtualdj') ? ['login.slot-one.example'] : [],
      }),
    },
    {
      id: 'beta',
      slot: 'two',
      domains: ({clients}) => ({
        intercept: clients.some((c) => c !== 'virtualdj') ? ['api.slot-two.example', 'auth.slot-two.example'] : [],
        passthrough: [],
        oauthBrowser: clients.some((c) => c !== 'virtualdj') ? ['auth.slot-two.example'] : [],
      }),
    },
  ]);

  const map = {
    serato: [{slot: 'one', provider: 'amber'}],
    crossdj: [{slot: 'two', provider: 'cobalt'}],
    virtualdj: [{slot: 'one', provider: 'amber'}],
  };
  const bindings = {
    hasClient: (c) => Boolean(map[c]),
    list: (c) => map[c] || [],
    get: (c, slot) => (map[c] || []).find((s) => s.slot === slot) || null,
  };

  const discovered = [
    {profile: 'serato', file: '/Applications/Serato DJ Pro.app/Contents/MacOS/Serato DJ Pro'},
    {profile: 'serato', file: '/Applications/Serato DJ Pro.app/Contents/qt/Helpers/QtWebEngineProcess.app/Contents/MacOS/QtWebEngineProcess'},
    {profile: 'crossdj', file: '/Applications/CrossDJ.app/Contents/MacOS/CrossDJ'},
    {profile: 'virtualdj', file: '/Applications/VirtualDJ.app/Contents/MacOS/VirtualDJ'},
  ];

  assert.equal(bundlePrefixOf(discovered[0].file), '/Applications/Serato DJ Pro.app/');

  const {policy, domains} = buildNetExtPolicy({
    bindings,
    registry,
    discoveredEntries: discovered,
    entryPort: 18443,
    handshakeToken: 'tok_1234567890abcdef12345678',
    revision: 3,
  });

  assert.equal(policy.enabled, true);
  assert.equal(policy.entryPort, 18443);
  assert.equal(policy.revision, 3);
  assert.deepEqual(domains, [
    'api.slot-one.example',
    'api.slot-two.example',
    'auth.slot-two.example',
    'login.slot-one.example',
  ]);
  assert.deepEqual(policy.oauthBrowserDomains, ['auth.slot-two.example', 'login.slot-one.example']);

  const clientsById = new Map(policy.clients.map((c) => [c.client, c]));
  assert.equal(clientsById.has('virtualdj'), false);
  assert.deepEqual(clientsById.get('serato').interceptDomains, ['api.slot-one.example', 'login.slot-one.example']);
  assert.ok(clientsById.get('serato').executablePaths.includes('/Applications/Serato DJ Pro.app/'));
  assert.deepEqual(clientsById.get('crossdj').interceptDomains, ['api.slot-two.example', 'auth.slot-two.example']);
});

test('non-darwin platform reports macOS netext unsupported cleanly', async () => {
  const client = createMacNetExtClient({platform: 'win32'});
  const st = await client.status();
  assert.equal(st.supported, false);
  assert.equal(st.available, false);
  assert.equal(st.running, false);
  assert.equal(await client.shouldUse(), false);
  await assert.rejects(() => client.enable(), (err) => err.code === 'NETEXT_UNSUPPORTED');
});

test('createMacNetExtClient & panel /panel/v1/netext endpoints manage approval, seamless migration, and health', {
  skip: process.platform === 'win32',
}, async (t) => {
  const stateDir = makeTempDir();
  const sockPath = path.join(stateDir, 'netext-test.sock');
  let hostState = {
    available: true,
    inApplications: true,
    needsApproval: true,
    configured: false,
    enabled: false,
    running: false,
    tunnelStatus: 'disconnected',
    lastPolicy: null,
    openedSettings: 0,
  };

  const unixServer = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      let reply = {ok: true, ...hostState};
      if (req.action === 'activate') {
        if (hostState.needsApproval) {
          reply = {ok: true, ...hostState, message: '请先在系统设置批准'};
        } else {
          hostState.configured = true;
          hostState.systemExtensionState = 'activated';
          reply = {ok: true, ...hostState};
        }
      } else if (req.action === 'start') {
        hostState.configured = true;
        hostState.enabled = true;
        hostState.running = true;
        hostState.tunnelStatus = 'connected';
        hostState.lastPolicy = req.policy;
        reply = {ok: true, ...hostState};
      } else if (req.action === 'stop') {
        hostState.enabled = false;
        hostState.running = false;
        hostState.tunnelStatus = 'disconnected';
        reply = {ok: true, ...hostState};
      } else if (req.action === 'openSettings') {
        hostState.openedSettings += 1;
        reply = {ok: true, opened: true};
      }
      conn.end(JSON.stringify(reply) + '\n');
    });
  });
  await new Promise((r) => unixServer.listen(sockPath, r));

  const macNetExt = createMacNetExtClient({
    platform: 'darwin',
    stateDir,
    socketPath: sockPath,
  });

  let gwRunning = true;
  let gwNetextMode = false;
  const gateway = {
    async status() {
      return {
        supported: true,
        running: gwRunning,
        managedByPanel: gwRunning,
        netextMode: gwNetextMode,
        hostsManaged: gwRunning && !gwNetextMode,
        port: gwNetextMode ? 19443 : 443,
        domains: ['api.slot-one.example'],
        activeDomains: gwRunning ? ['api.slot-one.example'] : [],
        needsGateway: true,
        needsRefresh: false,
      };
    },
    async start() {
      const useNe = await macNetExt.shouldUse();
      gwRunning = true;
      gwNetextMode = useNe;
      if (useNe) {
        await macNetExt.start({policy: {schemaVersion: 2, enabled: true, entryPort: 19443}});
      }
      return {status: 'pass', started: true, gateway: await this.status()};
    },
    async stop() {
      if (gwNetextMode) await macNetExt.stop();
      gwRunning = false;
      gwNetextMode = false;
      return {status: 'pass', stopped: true, gateway: await this.status()};
    },
  };

  const panel = await createPanelServer({
    port: 0,
    stateDir,
    macNetExt,
    gateway,
    networkPlan: () => ({interceptDomains: ['api.slot-one.example'], needsCert: true, needsHosts: true}),
    bindings: {
      providers: () => [{id: 'amber', displayName: 'Amber'}],
      unloaded: () => [],
      snapshot: () => ({revision: 1, clients: [{client: 'djay', slots: [{slot: 'one', providerId: 'amber'}]}]}),
    },
    accounts: {list: () => [{providerId: 'amber', displayName: 'Amber', signedIn: true, profiles: [{id: 'p1', signedIn: true}]}]},
    integration: {
      inspect: async () => ({
        clients: [{clientId: 'djay', displayName: 'djay Pro', availableModes: ['managed']}],
        ports: {17650: 'listen', 443: 'closed', 3000: 'closed'},
        externalProxy: {port: 7890, listening: true, mutated: false},
        certificate: {status: 'pass', filesPresent: true, systemTrusted: true, fingerprint: 'AA'},
        plugin: {state: 'not_installed'},
      }),
      verifyCert: async () => ({status: 'pass', filesPresent: true, systemTrusted: true, fingerprint: 'AA'}),
      health: async (opts) => ({
        checks: [
          {id: 'catalog', status: 'pass'},
          {id: 'entry', status: (opts.gateway?.running && opts.gateway?.netextMode) ? 'pass' : 'pending'},
          {id: 'certificate', status: 'pass'},
          {id: 'proxy', status: 'pass', listening: true, mutated: false},
        ],
      }),
    },
  });

  t.after(async () => {
    await panel.close();
    await new Promise((r) => unixServer.close(r));
    fs.rmSync(stateDir, {recursive: true, force: true});
  });

  const http = require('node:http');
  const reqPanel = (method, route, headers = {}, body) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: panel.port,
      method,
      path: route,
      headers: {connection: 'close', ...headers},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null});
      });
    });
    req.on('error', reject);
    if (body) req.end(body); else req.end();
  });

  const openRes = await reqPanel('GET', '/?token=' + encodeURIComponent(panel.token));
  const cookie = String(openRes.headers['set-cookie']).split(';')[0];
  const boot = (await reqPanel('GET', '/panel/v1/bootstrap', {cookie})).json;
  const csrf = boot.data.csrfToken;
  const postJson = async (p, body = {}) => (await reqPanel('POST', p, {
    cookie,
    host: `127.0.0.1:${panel.port}`,
    origin: `http://127.0.0.1:${panel.port}`,
    'sec-fetch-site': 'same-origin',
    'x-panel-csrf': csrf,
    'content-type': 'application/json',
  }, JSON.stringify(body))).json;

  await postJson('/panel/v1/discovery/scan');

  // 1. First enable returns pending_approval when user hasn't flipped System Settings switch yet, without prematurely flipping preferred.
  const firstEnable = await postJson('/panel/v1/netext/enable');
  assert.equal(firstEnable.ok, true);
  assert.equal(firstEnable.data.needsApproval, true);
  assert.equal(firstEnable.data.migrated, false);
  assert.equal(firstEnable.data.netext.preferred, false);
  assert.deepEqual(firstEnable.data.netext.steps, {
    appReady: true,
    extensionApproved: false,
    proxyConfigured: false,
    tunnelRunning: false,
  });

  await postJson('/panel/v1/netext/open-settings');
  assert.equal(hostState.openedSettings, 1);

  // 2. Simulate user approving the System Extension in macOS System Settings -> second enable migrates cleanly to netextMode!
  hostState.needsApproval = false;
  hostState.extensionApproved = true;
  const secondEnable = await postJson('/panel/v1/netext/enable');
  assert.equal(secondEnable.ok, true);
  assert.equal(secondEnable.data.needsApproval, false);
  assert.equal(secondEnable.data.migrated, true);
  assert.equal(secondEnable.data.netext.preferred, true);
  assert.equal(secondEnable.data.gateway.netextMode, true);
  assert.equal(secondEnable.data.gateway.hostsManaged, false);
  assert.equal(hostState.running, true);

  const liveNetext = (await reqPanel('GET', '/panel/v1/netext', {cookie})).json.data;
  assert.deepEqual(liveNetext.steps, {
    appReady: true,
    extensionApproved: true,
    proxyConfigured: true,
    tunnelRunning: true,
  });
  const bootAfter = (await reqPanel('GET', '/panel/v1/bootstrap', {cookie})).json.data;
  assert.equal(bootAfter.netextPreferred, true);

  // 3. Health check passes entry without port 443 listening while Clash 7890 is listening.
  const health = await postJson('/panel/v1/health/run');
  assert.equal(health.ok, true);
  assert.equal(health.data.checks.find((c) => c.id === 'entry').status, 'pass');

  // 4. Mode switcher disable with {reconnect: true} seamlessly hot-swaps back to standard 443 mode.
  const switchedToStd = await postJson('/panel/v1/netext/disable', {reconnect: true});
  assert.equal(switchedToStd.ok, true);
  assert.equal(switchedToStd.data.netext.preferred, false);
  assert.equal(switchedToStd.data.migrated, true);
  assert.equal(switchedToStd.data.gateway.running, true);
  assert.equal(switchedToStd.data.gateway.netextMode, false);
  assert.equal(switchedToStd.data.gateway.hostsManaged, true);
  assert.equal(hostState.running, false);

  // 5. Switch back to netextMode in one click, then plain disable {} stops tunnel cleanly.
  const reEnabled = await postJson('/panel/v1/netext/enable');
  assert.equal(reEnabled.ok, true);
  assert.equal(reEnabled.data.gateway.netextMode, true);
  const disabled = await postJson('/panel/v1/netext/disable');
  assert.equal(disabled.ok, true);
  assert.equal(disabled.data.netext.preferred, false);
  assert.equal(hostState.running, false);
});

test('panel frontend ships interactive NetExt onboarding wizard modal and segmented mode switcher', () => {
  const pubDir = path.join(__dirname, '..', '..', 'src', 'host', 'panel', 'public');
  const html = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(pubDir, 'style.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');

  assert.match(html, /id="netext-guide-modal"/);
  assert.match(html, /id="netext-guide-steps"/);
  assert.match(css, /\.mode-switch\b/);
  assert.match(css, /\.netext-step\b/);
  assert.match(appJs, /function openNetExtGuideModal\(/);
  assert.match(appJs, /async function switchTrafficMode\(/);
  assert.match(appJs, /function renderTrafficModeBar\(/);
  assert.match(appJs, /function renderTrafficModeCards\(/);
});
