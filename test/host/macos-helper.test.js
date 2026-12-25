'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {
  HELPER_LABEL,
  HELPER_PROTOCOL,
  buildLaunchDaemonPlist,
  createMacHelperClient,
} = require('../../src/host/system/macos-helper');
const helperLocFile = path.resolve(__dirname, '../../native/helper/macos/location.js');
const gwCtrlFile = path.resolve(__dirname, '../../src/bridge/gateways/controller.js');
const macHelperBinary = fs.existsSync(helperLocFile) ? require(helperLocFile).macHelperBinary : () => null;
const {createPanelServer} = require('../../src/host/panel/server');
const {generateLocalCA, generateServerCert} = require('../../src/host/system/certificates');

test('non-darwin platform reports macOS helper unsupported cleanly', async () => {
  const helper = createMacHelperClient({platform: 'win32'});
  const st = await helper.status();
  assert.equal(st.supported, false);
  assert.equal(st.installed, false);
  assert.equal(st.ready, false);
  assert.equal(await helper.isReady(), false);
  await assert.rejects(() => helper.install(), (err) => err.code === 'HELPER_UNSUPPORTED');
  const un = await helper.uninstall();
  assert.equal(un.status, 'skipped');
});

test('packaged Windows runtime without native/helper/macos loads all server modules cleanly', () => {
  const {execFileSync} = require('node:child_process');
  const repoRoot = path.resolve(__dirname, '..', '..');
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-win-staged-check-'));
  try {
    fs.copyFileSync(path.join(repoRoot, 'cli.js'), path.join(staged, 'cli.js'));
    fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(staged, 'package.json'));
    fs.cpSync(path.join(repoRoot, 'src'), path.join(staged, 'src'), {recursive: true});
    const rpDir = path.join(staged, 'native', 'routepeer');
    fs.mkdirSync(rpDir, {recursive: true});
    fs.copyFileSync(path.join(repoRoot, 'native', 'routepeer', 'location.js'), path.join(rpDir, 'location.js'));
    assert.equal(fs.existsSync(path.join(staged, 'native', 'helper')), false);

    const out = execFileSync(process.execPath, ['-e', [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const root = process.cwd();',
      'function walk(dir) {',
      '  for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {',
      '    const full = path.join(dir, ent.name);',
      '    if (ent.isDirectory()) {',
      '      if (full.endsWith(path.join("panel", "public"))) continue;',
      '      walk(full);',
      '    } else if (ent.name.endsWith(".js")) {',
      '      require(full);',
      '    }',
      '  }',
      '}',
      'walk(path.join(root, "src"));',
      'const {createMacHelperClient} = require("./src/host/system/macos-helper");',
      'const client = createMacHelperClient({platform: "win32"});',
      'client.status().then((st) => {',
      '  if (st.supported !== false) process.exit(2);',
      '  console.log("STAGED_OK");',
      '});',
    ].join('\n')], {cwd: staged, encoding: 'utf8'});
    assert.match(out, /STAGED_OK/);
  } finally {
    fs.rmSync(staged, {recursive: true, force: true});
  }
});

test('install and uninstall generate safe atomic LaunchDaemon scripts without touching certificates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-helper-scripts-'));
  try {
    const fakeSrc = path.join(dir, 'src-helper');
    const fakeBin = path.join(dir, 'dst-helper');
    const fakeCfg = path.join(dir, 'dst-helper.json');
    const fakePlist = path.join(dir, 'dst-helper.plist');
    const fakeSock = path.join(dir, 'dst.sock');
    fs.writeFileSync(fakeSrc, 'binary-v1');

    const scripts = [];
    const helper = createMacHelperClient({
      platform: 'darwin',
      sourceBinPath: fakeSrc,
      binPath: fakeBin,
      configPath: fakeCfg,
      plistPath: fakePlist,
      socketPath: fakeSock,
      stateDir: dir,
      version: '1.2.3',
      installReadyTimeoutMs: 50,
      runAdmin: async (script) => {
        scripts.push(script);
        if (script.includes('bootstrap system')) {
          fs.copyFileSync(fakeSrc, fakeBin);
          fs.writeFileSync(fakePlist, buildLaunchDaemonPlist({binPath: fakeBin}));
        } else if (script.includes('rm -f')) {
          fs.rmSync(fakeBin, {force: true});
          fs.rmSync(fakePlist, {force: true});
        }
      },
    });

    const plistXml = buildLaunchDaemonPlist();
    assert.match(plistXml, new RegExp(HELPER_LABEL));
    assert.match(plistXml, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plistXml, /<key>KeepAlive<\/key>\s*<true\/>/);

    // Install writes atomic temp files, strips quarantine, cleans up legacy gateway PID, never touches certs.
    const fakePidFile = path.join(dir, 'entry-gateway.pid');
    const inst = await helper.install({legacyPid: 42424, legacyPidFile: fakePidFile});
    assert.equal(inst.helper.installed, true);
    assert.equal(scripts.length, 1);
    assert.match(scripts[0], /kill -TERM 42424/);
    assert.match(scripts[0], /rm -f '.*entry-gateway\.pid'/);
    assert.match(scripts[0], /xattr -d com\.apple\.quarantine/);
    assert.match(scripts[0], /chown root:wheel/);
    assert.match(scripts[0], /mv -f/);
    assert.match(scripts[0], /launchctl bootstrap system/);
    assert.doesNotMatch(scripts[0], /security|add-trusted-cert|System\.keychain/);

    // Uninstall unloads LaunchDaemon and deletes helper artifacts only.
    const un = await helper.uninstall();
    assert.equal(un.status, 'pass');
    assert.equal(un.uninstalled, true);
    assert.equal(un.helper.installed, false);
    assert.equal(scripts.length, 2);
    assert.match(scripts[1], /launchctl bootout system\//);
    assert.match(scripts[1], /rm -f/);
    assert.doesNotMatch(scripts[1], /security|remove-trusted-cert/);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('real compiled macOS helper tunnels HTTPS to in-process gateway, refreshes domains, hot-reloads, and restores hosts', {
  skip: process.platform !== 'darwin' || !fs.existsSync(gwCtrlFile) || !fs.existsSync(macHelperBinary('darwin') || ''),
}, async () => {
  const {createGatewayController} = require(gwCtrlFile);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-helper-e2e-'));
  const sockDir = fs.mkdtempSync(path.join('/tmp', 'djb-e2e-'));
  const sockPath = path.join(sockDir, 'h.sock');
  const hostsFile = path.join(dir, 'hosts');
  const receiptFile = path.join(dir, 'hosts.session');
  const backupFile = path.join(dir, 'hosts.bak');
  const lockFile = path.join(dir, 'hosts.lock');
  const originalHosts = Buffer.from('127.0.0.1 localhost\n# keep me');
  fs.writeFileSync(hostsFile, originalHosts);

  const ca = generateLocalCA();
  const srvCert = generateServerCert({
    caCertPem: ca.certPem, caKeyPem: ca.keyPem,
    dnsNames: ['localhost', 'api.slot-one.test', 'api.slot-two.test'],
    ipAddrs: ['127.0.0.1', '::1'],
  });
  const certFile = path.join(dir, 'server.pem');
  const keyFile = path.join(dir, 'server.key');
  fs.writeFileSync(certFile, srvCert.certPem);
  fs.writeFileSync(keyFile, srvCert.keyPem);

  const proc = spawn(macHelperBinary('darwin'), [
    '--socket', sockPath,
    '--hosts-file', hostsFile,
    '--receipt-file', receiptFile,
    '--backup-file', backupFile,
    '--lock-file', lockFile,
    '--owner-uid', String(process.getuid()),
    '--no-dns-flush',
    '--allow-non443',
    '--version', 'e2e-1',
  ], {stdio: ['ignore', 'pipe', 'pipe']});

  const helper = createMacHelperClient({
    platform: 'darwin',
    socketPath: sockPath,
    plistPath: path.join(dir, 'fake.plist'),
    binPath: macHelperBinary('darwin'),
    sourceBinPath: macHelperBinary('darwin'),
    stateDir: dir,
  });
  helper.forceInTests = true;

  let controller = null;
  try {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !(await helper.isReady())) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const st = await helper.status();
    assert.equal(st.ready, true);
    assert.equal(st.protocol, HELPER_PROTOCOL);
    assert.equal(st.version, 'e2e-1');

    let activeDomains = ['api.slot-one.test'];
    const bindingState = {
      hasClient: (c) => c === 'rekordbox',
      get: (c, s) => (c === 'rekordbox' && s === 'one' ? {provider: 'mock'} : null),
    };
    const fakeHost = {bindings: {current: () => bindingState}};
    const fakeServices = {
      providerNames: ['mock'],
      servicesFor: () => ({provider: {name: 'mock'}}),
      accountFor: async () => ({authenticated: false}),
    };
    const fakeIntegration = {
      paths: {serverCert: certFile, serverKey: keyFile, hostsScript: path.join(dir, 'missing-hosts.sh')},
      ensureMaterials: async () => ({status: 'pass', certUpdated: false}),
      verifyCert: async () => ({systemTrusted: true}),
      isPortListening: async (port) => {
        const p = await helper.ping();
        return Boolean(p?.running && p.port === port);
      },
      readHosts: async () => {
        const p = await helper.ping();
        return {managed: Boolean(p?.hostsManaged), session: p?.session || null};
      },
      readManagedDomains: async () => (await helper.ping())?.domains || [],
      startManagedHosts: async () => { throw new Error('should not call fallback hosts when helper ready'); },
      stopManagedHosts: async () => { throw new Error('should not call fallback hosts stop when helper ready'); },
    };

    controller = createGatewayController({
      root: dir,
      stateDir: dir,
      sharedDir: dir,
      cliPath: path.join(dir, 'cli.js'),
      host: fakeHost,
      services: fakeServices,
      integration: fakeIntegration,
      networkPlan: () => ({interceptDomains: activeDomains}),
      macHelper: helper,
      entryPort: 0,
    });

    // 1. Start gateway via helper (zero admin prompt, in-process TLS server).
    const started = await controller.start({requireTrusted: true});
    assert.equal(started.status, 'pass');
    assert.equal(started.gateway.running, true);
    assert.equal(started.gateway.helperMode, true);
    assert.equal(started.gateway.hostsManaged, true);
    assert.ok(started.gateway.port > 0);
    assert.match(fs.readFileSync(hostsFile, 'utf8'), /127\.0\.0\.1 api\.slot-one\.test # dj-music-bridge /);

    // 2. Real HTTPS request through the Go helper tunnel to Node's in-process entry server.
    const httpsRes = await new Promise((resolve, reject) => {
      const req = https.request({
        host: '127.0.0.1',
        port: started.gateway.port,
        path: '/v1/sessions',
        method: 'GET',
        headers: {Host: 'localhost', 'User-Agent': 'rekordbox/7.3.0'},
        ca: ca.certPem,
        servername: 'localhost',
        agent: false,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({status: res.statusCode, body: Buffer.concat(chunks).toString('utf8')}));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(httpsRes.status, 200);
    assert.match(httpsRes.body, /sessionId/);

    // 3. Live domain refresh via helper without changing port or dropping tunnel.
    const boundPort = started.gateway.port;
    activeDomains = ['api.slot-one.test', 'api.slot-two.test'];
    const refreshed = await controller.start({requireTrusted: true});
    assert.equal(refreshed.gateway.port, boundPort);
    assert.deepEqual(refreshed.gateway.activeDomains, ['api.slot-one.test', 'api.slot-two.test']);
    assert.match(fs.readFileSync(hostsFile, 'utf8'), /127\.0\.0\.1 api\.slot-two\.test # dj-music-bridge /);

    // 4. Hot-reload in-process entry server (plugin update) while keeping helper tunnel port.
    assert.equal(await controller.reloadInProcess(), true);
    const afterReload = await new Promise((resolve, reject) => {
      const req = https.request({
        host: '127.0.0.1',
        port: boundPort,
        path: '/v1/sessions',
        method: 'GET',
        headers: {Host: 'localhost', 'User-Agent': 'rekordbox/7.3.0'},
        ca: ca.certPem,
        servername: 'localhost',
        agent: false,
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(afterReload, 200);

    // 5. Stop via helper restores hosts byte-for-byte (including missing trailing newline).
    const stopped = await controller.stop();
    assert.equal(stopped.gateway.running, false);
    assert.equal(stopped.gateway.hostsManaged, false);
    assert.deepEqual(fs.readFileSync(hostsFile), originalHosts);
    assert.equal(fs.existsSync(receiptFile), false);
  } finally {
    await controller?.stop().catch(() => {});
    proc.kill('SIGTERM');
    await new Promise((r) => proc.once('exit', r));
    fs.rmSync(dir, {recursive: true, force: true});
    fs.rmSync(sockDir, {recursive: true, force: true});
  }
});

test('panel API exposes helper status, install migrates running legacy gateway, and emits gateway state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-helper-panel-'));
  let installed = false;
  let uninstallCalls = 0;
  let gwRunning = true;
  let gwHelperMode = false;
  let legacyPidPassed = null;
  const gwStates = [];
  const mockHelper = {
    status: async () => ({
      supported: true, available: true, installed, running: installed, ready: installed, needsUpdate: false,
    }),
    install: async (opts = {}) => {
      legacyPidPassed = opts.legacyPid || null;
      installed = true;
      return {status: 'pass', helper: await mockHelper.status(), message: 'installed'};
    },
    uninstall: async () => {
      uninstallCalls += 1;
      installed = false;
      return {status: 'pass', uninstalled: true, helper: await mockHelper.status(), message: 'uninstalled'};
    },
  };
  const panel = await createPanelServer({
    port: 0,
    stateDir: dir,
    macHelper: mockHelper,
    onGatewayState: (s) => gwStates.push(s),
    recovery: {
      receipts: () => [],
      restore: async () => ({restored: [], failed: [], conflicts: []}),
      uninstall: async () => ({ok: true, report: {restored: [], failed: [], conflicts: []}}),
    },
    integration: {
      inspect: async () => ({clients: []}),
      verifyCert: async () => ({systemTrusted: true}),
      readHosts: async () => ({managed: gwRunning}),
      health: async () => ({checks: []}),
    },
    gateway: {
      legacyPidInfo: () => (gwRunning && !gwHelperMode ? {pid: 55555, pidFile: path.join(dir, 'entry-gateway.pid')} : null),
      status: async () => ({
        supported: true, running: gwRunning, managedByPanel: gwRunning, hostsManaged: gwRunning,
        helperMode: gwHelperMode, domains: ['api.slot-one.test'], needsGateway: true,
      }),
      start: async () => {
        gwRunning = true;
        gwHelperMode = installed;
        return {
          status: 'pass',
          gateway: {supported: true, running: true, managedByPanel: true, hostsManaged: true, helperMode: gwHelperMode, domains: ['api.slot-one.test'], needsGateway: true},
        };
      },
      stop: async () => {
        gwRunning = false;
        gwHelperMode = false;
        return {status: 'pass', gateway: {supported: true, running: false, managedByPanel: false, hostsManaged: false, helperMode: false, domains: ['api.slot-one.test'], needsGateway: true}};
      },
    },
  });
  try {
    const authRes = await fetch(panel.url, {redirect: 'manual'});
    const cookie = authRes.headers.get('set-cookie').split(';')[0];
    const base = 'http://127.0.0.1:' + panel.port;
    const boot = await (await fetch(base + '/panel/v1/bootstrap', {headers: {cookie}})).json();
    const csrf = boot.data.csrfToken;
    const post = (p, body = {}) => fetch(base + p, {
      method: 'POST',
      headers: {cookie, origin: base, 'sec-fetch-site': 'same-origin', 'x-panel-csrf': csrf, 'content-type': 'application/json'},
      body: JSON.stringify(body),
    }).then((r) => r.json());

    const st0 = await (await fetch(base + '/panel/v1/helper', {headers: {cookie}})).json();
    assert.equal(st0.ok, true);
    assert.equal(st0.data.supported, true);
    assert.equal(st0.data.installed, false);

    // Installing helper while legacy elevated gateway is running passes legacyPid & migrates gateway to helperMode=true.
    const inst = await post('/panel/v1/helper/install');
    assert.equal(inst.ok, true);
    assert.equal(legacyPidPassed, 55555);
    assert.equal(inst.data.helper.ready, true);
    assert.equal(inst.data.migrated, true);
    assert.equal(inst.data.gateway.helperMode, true);
    assert.ok(gwStates.includes('starting'));
    assert.ok(gwStates.includes('running'));

    // Stopping via panel.stopBridge emits stopping -> stopped.
    await panel.stopBridge();
    assert.equal(gwStates.at(-2), 'stopping');
    assert.equal(gwStates.at(-1), 'stopped');

    const un = await post('/panel/v1/helper/uninstall');
    assert.equal(un.ok, true);
    assert.equal(un.data.helper.installed, false);
    assert.equal(uninstallCalls, 1);

    // Reinstall, then verify maintenance/uninstall also uninstalls the helper automatically.
    await post('/panel/v1/helper/install');
    const maint = await post('/panel/v1/maintenance/uninstall', {removeUserData: false});
    assert.equal(maint.ok, true);
    assert.equal(uninstallCalls, 2);
    assert.equal(installed, false);
  } finally {
    await panel.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('已启用旧版免密助手时：status 暴露 bundledVersion 与 needsUpdate，更新助手无缝重启旧 helper 网关，第一屏强制弹窗资产完整', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-helper-force-upd-'));
  const srcBin = path.join(dir, 'bundled-helper');
  const dstBin = path.join(dir, 'installed-helper');
  const plistPath = path.join(dir, 'helper.plist');
  fs.writeFileSync(srcBin, 'new-helper-binary-v1.0.4');
  fs.writeFileSync(dstBin, 'old-helper-binary-v1.0.1');
  fs.writeFileSync(plistPath, '<plist/>');

  const client = createMacHelperClient({
    platform: 'darwin',
    socketPath: path.join(dir, 'missing.sock'),
    plistPath,
    binPath: dstBin,
    sourceBinPath: srcBin,
    version: '1.0.4',
  });
  const st = await client.status();
  assert.equal(st.supported, true);
  assert.equal(st.installed, true);
  assert.equal(st.available, true);
  assert.equal(st.needsUpdate, true);
  assert.equal(st.bundledVersion, '1.0.4');

  // Verify panel POST /panel/v1/helper/install cleanly stops and restarts an active old-helper gateway.
  let gwRunning = true;
  let gwHelperMode = true;
  let stopCalls = 0;
  let startCalls = 0;
  let needsUpdate = true;
  const panel = await createPanelServer({
    port: 0,
    stateDir: dir,
    macHelper: {
      status: async () => ({
        supported: true, available: true, installed: true, running: true, ready: true,
        needsUpdate, version: needsUpdate ? '1.0.1' : '1.0.4', bundledVersion: '1.0.4',
      }),
      install: async () => {
        assert.equal(stopCalls, 1, 'upgrading helper must release stale helper tunnel before replacing daemon');
        needsUpdate = false;
        return {
          status: 'pass',
          helper: {
            supported: true, available: true, installed: true, running: true, ready: true,
            needsUpdate: false, version: '1.0.4', bundledVersion: '1.0.4',
          },
          message: 'updated',
        };
      },
      uninstall: async () => ({status: 'pass', helper: {supported: true, available: true, installed: false, running: false, ready: false, needsUpdate: false}}),
    },
    recovery: {
      receipts: () => [],
      restore: async () => ({restored: [], failed: [], conflicts: []}),
      uninstall: async () => ({ok: true, report: {restored: [], failed: [], conflicts: []}}),
    },
    integration: {
      inspect: async () => ({clients: []}),
      verifyCert: async () => ({systemTrusted: true}),
      readHosts: async () => ({managed: gwRunning}),
      health: async () => ({checks: []}),
    },
    gateway: {
      status: async () => ({
        supported: true, running: gwRunning, managedByPanel: gwRunning, hostsManaged: gwRunning,
        helperMode: gwHelperMode, domains: ['api.slot-one.test'], needsGateway: true,
      }),
      start: async () => {
        startCalls += 1;
        gwRunning = true;
        gwHelperMode = true;
        return {
          status: 'pass',
          gateway: {supported: true, running: true, managedByPanel: true, hostsManaged: true, helperMode: true, domains: ['api.slot-one.test'], needsGateway: true},
        };
      },
      stop: async () => {
        stopCalls += 1;
        gwRunning = false;
        gwHelperMode = false;
        return {status: 'pass', gateway: {supported: true, running: false, managedByPanel: false, hostsManaged: false, helperMode: false, domains: ['api.slot-one.test'], needsGateway: true}};
      },
    },
  });
  try {
    const authRes = await fetch(panel.url, {redirect: 'manual'});
    const cookie = authRes.headers.get('set-cookie').split(';')[0];
    const base = 'http://127.0.0.1:' + panel.port;
    const boot = await (await fetch(base + '/panel/v1/bootstrap', {headers: {cookie}})).json();
    const csrf = boot.data.csrfToken;

    const html = await (await fetch(base + '/', {headers: {cookie}})).text();
    const js = await (await fetch(base + '/app.js', {headers: {cookie}})).text();
    assert.match(html, /id="helper-update-modal"/);
    assert.match(html, /id="helper-update-ok"/);
    assert.match(html, /id="helper-update-uninstall"/);
    assert.match(js, /function helperNeedsMandatoryUpdate/);
    assert.match(js, /if \(helperNeedsMandatoryUpdate\(\)\) return;/);
    assert.match(js, /dialog\.addEventListener\('cancel', \(event\) => event\.preventDefault\(\)\)/);

    const inst = await (await fetch(base + '/panel/v1/helper/install', {
      method: 'POST',
      headers: {cookie, origin: base, 'sec-fetch-site': 'same-origin', 'x-panel-csrf': csrf, 'content-type': 'application/json'},
      body: '{}',
    })).json();
    assert.equal(inst.ok, true);
    assert.equal(inst.data.migrated, true);
    assert.equal(inst.data.helper.needsUpdate, false);
    assert.equal(stopCalls, 1);
    assert.equal(startCalls, 1);
  } finally {
    await panel.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
