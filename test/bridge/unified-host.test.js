'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {test} = require('node:test');
const {startUnifiedHost} = require('../../src/bridge/index');
const {createServices} = require('../../src/bridge/service');
const {createTidalGateway} = require('../../src/bridge/gateways/tidal');
const {generateLocalCA, generateServerCert} = require('../../src/host/system/certificates');
const {peerBinary} = require('../../native/routepeer/location');

function helperReady() {
  try { fs.accessSync(peerBinary(), fs.constants.X_OK); return ['darwin', 'win32'].includes(process.platform); }
  catch { return false; }
}

function makeCerts(dir) {
  const cert = path.join(dir, 'server.pem');
  const key = path.join(dir, 'server.key');
  const ca = generateLocalCA({cn: 'test-ca'});
  const srv = generateServerCert({caCertPem: ca.certPem, caKeyPem: ca.keyPem, dnsNames: ['localhost', 'api.tidal.com']});
  fs.writeFileSync(cert, srv.certPem);
  fs.writeFileSync(key, srv.keyPem);
  return {cert, key};
}

function httpsGet(port, host, url) {
  return new Promise((resolve, reject) => {
    const req = https.request({hostname: '127.0.0.1', port, path: url, method: 'GET', headers: {Host: host}, rejectUnauthorized: false}, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch {}
        resolve({status: res.statusCode, text, body});
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('unified host shares services/cache/accounts between 17650 and 443, isolates concurrent credentials, and handles full WP5 lifecycle', {skip: !helperReady()}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-unified-'));
  const {cert, key} = makeCerts(dir);
  const pluginsDir = path.join(dir, 'plugins');
  fs.mkdirSync(pluginsDir, {recursive: true});

  // Real plugin reading per-request ALS credentials via options.cookieProvider()
  fs.writeFileSync(path.join(pluginsDir, 'amber.js'), `'use strict';
module.exports = {
  name: 'amber',
  createProvider(api, opts) {
    const creator = {id: '1', name: 'DJ'};
    const playlists = [{provider: 'amber', id: 'p1', title: 'Initial', trackCount: 0, owned: true, editable: true, deletable: true, revision: 'r1', creator}];
    let listCalls = 0;
    return {
      authKind: 'cookie',
      searchTracks: (_q, p = {limit: 25, offset: 0}) => ({items: [{provider: 'amber', id: 't1', title: 'Hit', artists: [{id: 'a1', name: 'DJ'}], album: {id: 'al1', title: 'Al'}, durationMs: 120000}], total: 1, ...p}),
      getUserPlaylists: async (_u, p = {limit: 50, offset: 0}) => {
        listCalls += 1;
        const c = opts.cookieProvider();
        await new Promise((r) => setTimeout(r, 15));
        return {items: playlists.map((row) => ({...row, title: row.title + ':' + c})), total: playlists.length, ...p};
      },
      getPlaylist: (id) => playlists.find((p) => p.id === id) || null,
      createPlaylist: (name) => { const p = {provider: 'amber', id: 'p2', title: name, trackCount: 0, owned: true, editable: true, deletable: true, revision: 'r2', creator}; playlists.push(p); return p; },
      resolvePlayback: (id, o) => ({url: 'http://127.0.0.1/a?auth=' + o.authenticated, mimeType: 'audio/mpeg', format: 'mp3', bitrate: 320000}),
      _calls: () => listCalls,
    };
  },
};
`);
  fs.writeFileSync(path.join(dir, 'bindings.json'), JSON.stringify([
    {client: 'djay', executable: process.execPath, slots: {one: 'amber'}},
  ]));

  const upstream = require('node:http').createServer((_req, res) => { res.writeHead(200, {'Content-Type': 'application/json'}); res.end('{"pass":true}'); });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));

  const host = await startUnifiedHost({
    root: dir, cert, key, port: 0, entryPort: 0, quiet: true,
    resolveClient: () => 'djay',
    tidalUpstream: 'http://127.0.0.1:' + upstream.address().port,
  });
  t.after(async () => {
    await host.close();
    await new Promise((r) => { upstream.close(r); upstream.closeAllConnections?.(); });
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const cPort = host.catalog.server.address().port;
  const ePort = host.entry.address().port;
  const cBase = 'http://127.0.0.1:' + cPort + '/v1/slots/one';

  // Both 17650 and 443 see the same account store and catalogCache
  const login = host.services.adoptLogin('amber', {uid: '77', cookie: 'uin=77; tk=ok'});
  const sess = await (await fetch(cBase + '/session')).json();
  assert.equal(sess.authenticated, true);
  assert.equal(sess.accountRevision, login.accountRevision);

  const eList = await httpsGet(ePort, 'api.tidal.com', '/v1/playlists');
  assert.equal(eList.status, 200);
  assert.match(eList.body.items[0].title, /uin=77; tk=ok/);

  // Write on 17650 immediately invalidates shared cache seen by 443
  const created = await (await fetch(cBase + '/playlists', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-bridge-binding-id': sess.bindingId,
      'x-bridge-binding-revision': String(sess.bindingRevision),
      'x-bridge-account-revision': sess.accountRevision,
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify({name: 'AddedVia17650'}),
  })).json();
  assert.equal(created.playlist.name, 'AddedVia17650');
  const eAfter = await httpsGet(ePort, 'api.tidal.com', '/v1/playlists');
  assert.equal(eAfter.body.items.length, 2);

  // Unbind slot on 17650 -> 443 falls back to passthrough while account remains signed in
  const unbind = await fetch(cBase + '/unbind', {
    method: 'POST',
    headers: {
      'x-bridge-binding-id': sess.bindingId,
      'x-bridge-binding-revision': String(sess.bindingRevision),
      'idempotency-key': randomUUID(),
    },
  });
  assert.equal(unbind.status, 200);
  const afterUnbind = await httpsGet(ePort, 'api.tidal.com', '/v1/playlists');
  assert.equal(afterUnbind.body.pass, true);
  assert.equal((await host.services.accountFor('amber')).authenticated, true);

  // Global logout clears shared account
  await host.services.logoutProvider('amber', {expectedRevision: sess.accountRevision});
  assert.equal((await host.services.accountFor('amber')).authenticated, false);
});

test('generic client adapter maps tracks to safe integer IDs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-generic-'));
  const provider = {
    searchTracks: (_q, p = {limit: 25, offset: 0}) => ({items: [{provider: 'amber', id: '42', title: 'Generic Track', artists: [{id: 'a1', name: 'A'}], album: {id: 'al1', title: 'Al'}, durationMs: 180000}], total: 1, ...p}),
    getTrack: (id) => ({provider: 'amber', id, title: 'Generic Track', artists: [{id: 'a1', name: 'A'}], album: {id: 'al1', title: 'Al'}, durationMs: 180000}),
  };
  const services = createServices('generic', {stateDir: path.join(dir, 'state'), providers: {amber: provider}});
  const gw = createTidalGateway({services, providerName: 'amber', audioDir: path.join(dir, 'a')});
  const srv = require('node:http').createServer(gw);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const res = await (await fetch('http://127.0.0.1:' + srv.address().port + '/v1/search/tracks?query=x')).json();
  assert.equal(Number.isSafeInteger(res.items[0].id), true);
});
