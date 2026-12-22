'use strict';

const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {createServices} = require('../../src/bridge/service');
const {createEntryHandler} = require('../../src/bridge/gateways/server');
const {createEntryModuleRegistry} = require('../../src/host/entries');
const {createUpstreamFetcher} = require('../../src/bridge/gateways/upstream');

test('virtual host handler receives MITM ctx (host, resolveClient, log, passthrough, fetchUpstream)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-vhost-mitm-'));
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({from: 'real-upstream', path: req.url, host: req.headers.host}));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upFetcher = createUpstreamFetcher({upstream: 'http://127.0.0.1:' + upstream.address().port});

  const services = createServices('djay', {
    stateDir: path.join(dir, 'state'),
    providers: {
      mitm: {
        searchTracks: () => ({items: [], total: 0}),
        virtualHosts: {
          'api.tamper.test': async (req, res, ctx) => {
            const client = await ctx.resolveClient();
            const up = await upFetcher({targetHost: ctx.host, path: req.url, method: req.method});
            const data = up.json();
            ctx.log('tampered ' + req.url);
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({...data, tampered: true, client, ctxHost: ctx.host, hasPassthrough: typeof ctx.passthrough === 'function', hasFetchUpstream: typeof ctx.fetchUpstream === 'function'}));
          },
        },
      },
    },
  });
  const handler = createEntryHandler({
    services,
    resolveClient: async () => 'serato',
    audioDir: path.join(dir, 'audio'),
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    await new Promise((r) => { upstream.close(r); upstream.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const body = await new Promise((resolve, reject) => {
    http.get({hostname: '127.0.0.1', port: server.address().port, path: '/v1/check', headers: {Host: 'api.tamper.test'}}, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
    }).on('error', reject);
  });
  assert.deepEqual(body, {
    from: 'real-upstream',
    path: '/v1/check',
    host: 'api.tamper.test',
    tampered: true,
    client: 'serato',
    ctxHost: 'api.tamper.test',
    hasPassthrough: true,
    hasFetchUpstream: true,
  });
});

test('entry server answers plugin virtual hosts dynamically, supports hot-reload/unbind, and rejects unknown hosts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-vhost-entry-'));
  let bound = false;
  const bindingStore = {
    current: () => ({
      hasClient: (c) => c === 'djay',
      list: (c) => (c === 'djay' && bound ? [{slot: 'vhost-vendor', provider: 'vendor'}] : []),
      get: () => null,
    }),
  };
  const services = createServices('djay', {
    stateDir: path.join(dir, 'state'),
    providers: {
      vendor: {
        searchTracks: () => ({items: [], total: 0}),
        virtualHosts: {
          'api.vendor.test': async (req, res) => {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({answered: 'v1', url: req.url}));
          },
          'fail.vendor.test': async () => {
            throw new Error('boom');
          },
        },
      },
    },
  });
  const handler = createEntryHandler({
    services,
    bindingStore,
    resolveClient: () => 'djay',
    audioDir: path.join(dir, 'audio'),
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const req = (host, url = '/v1/ping') => new Promise((resolve, reject) => {
    http.get({hostname: '127.0.0.1', port: server.address().port, path: url, headers: {Host: host}}, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8'))}));
    }).on('error', reject);
  });

  // 1. Before plugin is bound, its virtual hosts are NOT active -> 421.
  assert.equal((await req('api.vendor.test', '/v1/ping')).status, 421);

  // 2. Bind plugin -> virtual host immediately answers (case-insensitive Host + port strip).
  bound = true;
  const v1 = await req('API.VENDOR.TEST:443', '/v1/ping');
  assert.equal(v1.status, 200);
  assert.deepEqual(v1.body, {answered: 'v1', url: '/v1/ping'});

  // 3. Handler error returns 502 cleanly.
  const errRes = await req('fail.vendor.test', '/boom');
  assert.equal(errRes.status, 502);

  // 4. Hot-reload provider -> new handler takes effect immediately without recreating entry handler.
  services.adoptProvider('vendor', {
    searchTracks: () => ({items: [], total: 0}),
    virtualHosts: {
      'api.vendor.test': async (req, res) => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({answered: 'v2', url: req.url}));
      },
    },
  });
  const v2 = await req('api.vendor.test', '/v2/check');
  assert.equal(v2.status, 200);
  assert.deepEqual(v2.body, {answered: 'v2', url: '/v2/check'});

  // 5. Unbind plugin -> virtual host immediately deactivates -> 421.
  bound = false;
  assert.equal((await req('api.vendor.test', '/v2/check')).status, 421);
  assert.equal((await req('unknown.example.com')).status, 421);
});

test('plugin virtual host domains join bridge adapter network plan cleanly', () => {
  const registry = createEntryModuleRegistry(require('../../src/bridge/gateways/adapters'));
  const bindings = [{client: 'djay', slots: {one: 'amber'}}];
  const withExtra = registry.networkPlan(bindings, {extraDomains: ['api.vendor.test']});
  assert.ok(withExtra.interceptDomains.includes('api.vendor.test'));
  assert.ok(withExtra.interceptDomains.includes('api.tidal.com'));
  assert.ok(registry.permittedDomains({clients: ['djay'], extraDomains: ['api.vendor.test']}).includes('api.vendor.test'));

  // Even without TIDAL/SoundCloud catalog slot, a virtual-host domain alone sets needsHosts & needsCert.
  const vhostOnly = registry.networkPlan([{client: 'djay', slots: {'vhost-vendor': 'vendor'}}], {extraDomains: ['api.vendor.test']});
  assert.deepEqual(vhostOnly.interceptDomains, ['api.vendor.test']);
  assert.equal(vhostOnly.needsHosts, true);
  assert.equal(vhostOnly.needsCert, true);
});

test('macOS hosts.sh accepts valid plugin virtual-host FQDNs and rejects invalid or reserved domains', {
  skip: process.platform !== 'darwin',
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-hosts-vhost-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const hostsScript = path.resolve(__dirname, '../../src/bridge/system/hosts.sh');
  const source = fs.readFileSync(hostsScript, 'utf8').replaceAll('/etc/hosts', '$PWD/hosts');
  fs.writeFileSync(path.join(dir, 'hosts.sh'), source);
  fs.writeFileSync(path.join(dir, 'hosts'), '');
  fs.writeFileSync(path.join(dir, 'sudo'), '#!/bin/sh\nexit 0\n', {mode: 0o700});
  const run = (domains) => execFileSync('/bin/bash', ['hosts.sh', '--locked', process.execPath, 'on'], {
    cwd: dir, env: {PATH: dir + ':/usr/bin:/bin', BRIDGE_HOSTS_DOMAINS: domains}, stdio: 'pipe',
  });

  run('api.tidal.com,API.Vendor.Test');
  const lines = fs.readFileSync(path.join(dir, 'hosts'), 'utf8').trim().split('\n');
  assert.deepEqual(lines.map((line) => line.split(' ')[1]), ['api.tidal.com', 'api.tidal.com', 'api.vendor.test', 'api.vendor.test']);

  assert.throws(() => run('localhost'));
  assert.throws(() => run('printer.local'));
  assert.throws(() => run('*.vendor.test'));
});
