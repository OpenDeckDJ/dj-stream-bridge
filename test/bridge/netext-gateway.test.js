'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const test = require('node:test');

const {createNetExtTlsMux} = require('../../src/bridge/gateways/netext-mux');
const {createGatewayController} = require('../../src/bridge/gateways/controller');
const {createServices} = require('../../src/bridge/service');
const {generateLocalCA, generateServerCert} = require('../../src/host/system/certificates');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'djb-netext-bridge-'));
}

function sendPrefacedHttps({port, preface, servername, path: reqPath, caCertPem}) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(port, '127.0.0.1', () => {
      raw.write(preface);
      const clientTls = tls.connect({
        socket: raw,
        servername,
        ca: caCertPem,
      }, () => {
        clientTls.write(
          `GET ${reqPath} HTTP/1.1\r\nHost: ${servername}\r\nAuthorization: Bearer bridge-session-token\r\nUser-Agent: CustomNeutralAgent/1.0\r\nConnection: close\r\n\r\n`,
        );
      });
      let out = '';
      let settled = false;
      const done = (fn, val) => { if (!settled) { settled = true; fn(val); } };
      clientTls.setEncoding('utf8');
      clientTls.on('data', (d) => { out += d; });
      clientTls.on('end', () => (out ? done(resolve, out) : done(reject, new Error('socket closed without TLS response'))));
      clientTls.on('close', () => (out ? done(resolve, out) : done(reject, new Error('socket destroyed before TLS handshake'))));
      clientTls.on('error', (err) => done(reject, err));
    });
    raw.on('error', reject);
  });
}

test('netext gateway routes multiple DJ processes on the same domain without /etc/hosts or port 443 and rejects bad tokens', async (t) => {
  const dir = makeTempDir();
  const certDir = path.join(dir, 'certs');
  fs.mkdirSync(certDir, {recursive: true});

  const ca = generateLocalCA();
  const srv = generateServerCert({
    caCertPem: ca.certPem,
    caKeyPem: ca.keyPem,
    dnsNames: ['localhost', 'api.tidal.com', 'auth.tidal.com', 'login.tidal.com', 'resources.tidal.com', 'listen.tidal.com', 'offer.tidal.com'],
    ipAddrs: ['127.0.0.1', '::1'],
  });
  const caCert = path.join(certDir, 'ca.crt');
  const serverCert = path.join(certDir, 'server.crt');
  const serverKey = path.join(certDir, 'server.key');
  fs.writeFileSync(caCert, ca.certPem);
  fs.writeFileSync(serverCert, srv.certPem);
  fs.writeFileSync(serverKey, srv.keyPem);

  const makeMockProvider = (id, tag) => ({
    authKind: 'session',
    getUserPlaylists: async (_u, p = {limit: 50, offset: 0}) => ({
      items: [{provider: id, id: `${tag}-pl`, title: `Playlist from ${tag}`, trackCount: 1, owned: true, creator: {id: '1', name: tag}}],
      total: 1,
      ...p,
    }),
  });

  const services = createServices('generic', {
    stateDir: path.join(dir, 'state'),
    sharedDir: path.join(dir, 'shared'),
    providers: {
      alpha: makeMockProvider('alpha', 'ALPHA'),
      beta: makeMockProvider('beta', 'BETA'),
    },
  });
  services.accounts.save({provider: 'alpha', uid: '101', nick: 'AlphaUser', cookie: 'a=1'});
  services.accounts.save({provider: 'beta', uid: '202', nick: 'BetaUser', cookie: 'b=2'});

  let activeBindings = {
    djay: [{slot: 'one', provider: 'alpha'}],
    serato: [{slot: 'one', provider: 'beta'}],
  };
  const bindingStore = {
    current: () => ({
      revision: 1,
      hasClient: (c) => Boolean(activeBindings[c]),
      list: (c) => activeBindings[c] || [],
      get: (c, s) => (activeBindings[c] || []).find((x) => x.slot === s) || null,
    }),
  };

  let hostsTouched = 0;
  let capturedPolicy = null;
  let extRunning = false;

  const macNetExt = {
    shouldUse: async () => true,
    status: async () => ({supported: true, available: true, preferred: true, ready: true, running: extRunning}),
    start: async ({policy}) => {
      capturedPolicy = policy;
      extRunning = true;
      return {ok: true, running: true};
    },
    stop: async () => {
      extRunning = false;
      return {ok: true, running: false};
    },
  };

  const integration = {
    paths: {caCert, serverCert, serverKey, hostsScript: '/nonexistent'},
    ensureMaterials: async () => ({status: 'pass', certUpdated: false}),
    verifyCert: async () => ({status: 'pass', systemTrusted: true}),
    installCert: async () => ({status: 'pass', systemTrusted: true}),
    readHosts: async () => ({managed: false, session: null}),
    startManagedHosts: async () => { hostsTouched += 1; throw new Error('must not touch /etc/hosts in netext mode'); },
    stopManagedHosts: async () => ({status: 'pass'}),
    isPortListening: async (port) => {
      if (!port) return false;
      return new Promise((resolve) => {
        const s = net.connect(port, '127.0.0.1');
        s.once('connect', () => { s.destroy(); resolve(true); });
        s.once('error', () => resolve(false));
      });
    },
  };

  const gw = createGatewayController({
    root: dir,
    stateDir: dir,
    sharedDir: path.join(dir, 'shared'),
    cliPath: path.join(__dirname, '../../cli.js'),
    host: {bindings: bindingStore},
    services,
    integration,
    macNetExt,
    discoverClients: () => [
      {profile: 'djay', file: '/Applications/djay Pro.app/Contents/MacOS/djay Pro'},
      {profile: 'serato', file: '/Applications/Serato DJ Pro.app/Contents/MacOS/Serato DJ Pro'},
    ],
    networkPlan: () => ({
      interceptDomains: ['api.tidal.com', 'auth.tidal.com', 'listen.tidal.com', 'login.tidal.com', 'offer.tidal.com', 'resources.tidal.com'],
      oauthBrowserDomains: ['login.tidal.com'],
      needsCert: true,
      needsHosts: true,
    }),
  });

  t.after(async () => {
    await gw.stop().catch(() => {});
    services.close?.();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const started = await gw.start();
  assert.equal(started.status, 'pass');
  assert.equal(started.gateway.running, true);
  assert.equal(started.gateway.netextMode, true);
  assert.equal(started.gateway.hostsManaged, false);
  assert.equal(hostsTouched, 0);
  assert.ok(started.gateway.port > 1024, 'uses unprivileged loopback port instead of 443');
  assert.ok(capturedPolicy && capturedPolicy.handshakeToken.length >= 24);

  const muxPort = started.gateway.port;
  const tok = capturedPolicy.handshakeToken;

  // 1. Same domain api.tidal.com, process = djay -> routes to provider ALPHA
  const djayRaw = await sendPrefacedHttps({
    port: muxPort,
    preface: `DJB1 ${tok} djay com.algoriddim.djay-iphone-free api.tidal.com\r\n`,
    servername: 'api.tidal.com',
    path: '/v1/users/101/playlists?countryCode=US',
    caCertPem: ca.certPem,
  });
  assert.match(djayRaw, /X-DJ-Music-Bridge:\s*alpha/i);
  assert.match(djayRaw, /Playlist from ALPHA/);

  // 2. Same domain api.tidal.com, process = serato (even with neutral User-Agent!) -> routes to provider BETA
  const seratoRaw = await sendPrefacedHttps({
    port: muxPort,
    preface: `DJB1 ${tok} serato org.qt-project.Qt.QtWebEngineProcess api.tidal.com\r\n`,
    servername: 'api.tidal.com',
    path: '/v1/users/202/playlists?countryCode=US',
    caCertPem: ca.certPem,
  });
  assert.match(seratoRaw, /X-DJ-Music-Bridge:\s*beta/i);
  assert.match(seratoRaw, /Playlist from BETA/);

  // 3. Forged / wrong token is immediately destroyed before TLS handshake
  await assert.rejects(
    sendPrefacedHttps({
      port: muxPort,
      preface: 'DJB1 wrong_token_0000000000000000 djay com.algoriddim.djay-iphone-free api.tidal.com\r\n',
      servername: 'api.tidal.com',
      path: '/v1/search/tracks?query=test&countryCode=US',
      caCertPem: ca.certPem,
    }),
  );

  const stopped = await gw.stop();
  assert.equal(stopped.gateway.running, false);
  assert.equal(stopped.gateway.netextMode, false);
  assert.equal(extRunning, false);
});
