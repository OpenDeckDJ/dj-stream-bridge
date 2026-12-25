'use strict';

const assert = require('node:assert/strict');
const {execFile} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {promisify} = require('node:util');
const {peerBinary} = require('../../native/routepeer/location');
const {createPeerResolver, registerClients, listenCatalogRouter} = require('../../src/host/router');
const {createServices, catalogHandler} = require('../../src/bridge/service');

const execute = promisify(execFile);
const supported = ['darwin', 'win32'].includes(process.platform);
const curl = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'curl.exe') : '/usr/bin/curl';

const mockProvider = {
  searchTracks: (_q, {limit = 25, offset = 0} = {}) => ({items: [], total: 0, limit, offset}),
};

async function startInProcessRouter(t, pairs) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dj-catalog-router-'));
  const opened = [];
  const server = await listenCatalogRouter(
    registerClients(pairs),
    (profile) => {
      const svc = createServices(profile, {stateDir: path.join(dir, profile), providers: {demo: mockProvider}});
      opened.push(svc);
      return catalogHandler(svc);
    },
    {port: 0},
  );
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
    for (const svc of opened) svc.close?.();
    await fs.rm(dir, {recursive: true, force: true});
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function curlRequest(url, ...args) {
  return (await execute(curl, ['--silent', '--show-error', '--max-time', '10', '--noproxy', '*', ...args, url])).stdout;
}

test('登记的两个进程从同一入口读取各自的曲库格式，来源检查仍生效', {skip: !supported}, async (t) => {
  const base = await startInProcessRouter(t, ['djay', process.execPath, 'rekordbox', curl]);
  const target = base + '/v1/demo/search?types=tracks';
  const response = await fetch(target);
  assert.equal(response.status, 200);
  const djay = await response.json();
  assert.deepEqual(djay.tracks.items, []);
  const rekordbox = JSON.parse(await curlRequest(target, '--fail'));
  assert.deepEqual(rekordbox.items, []);
  assert.equal(rekordbox.tracks, undefined);
  const denied = await fetch(base + '/v1/providers', {headers: {Origin: 'https://example.org'}});
  assert.equal(denied.status, 403);
  const proxyStyle = await curlRequest(target, '--request-target', 'http://example.org/v1/providers',
    '-w', '%{http_code}', '-o', os.devNull);
  assert.equal(proxyStyle, '400');
});

test('未登记的进程被曲库入口拒绝，同进程访问原服务仍由原服务应答', {skip: !supported}, async (t) => {
  const base = await startInProcessRouter(t, ['serato', process.execPath]);
  const status = await curlRequest(base + '/v1/providers', '-A', 'Serato DJ Pro', '-w', '%{http_code}', '-o', os.devNull);
  assert.equal(status, '403');

  const original = http.createServer((_req, res) => res.end('original listener'));
  original.listen(0, '127.0.0.1');
  await once(original, 'listening');
  t.after(() => new Promise((resolve) => { original.close(resolve); original.closeAllConnections?.(); }));
  const destination = 'http://127.0.0.1:' + original.address().port;
  assert.equal(await (await fetch(destination)).text(), 'original listener');
  assert.equal(await curlRequest(destination), 'original listener');
});

test('同一客户端可直达本机曲库并继续使用既有 HTTP 代理', {skip: !supported}, async (t) => {
  const catalog = await startInProcessRouter(t, ['djay', curl]) + '/v1/providers';
  const upstream = 'http://music.example.invalid/library';
  const observed = [];
  const proxy = http.createServer((req, res) => {
    observed.push(req.url);
    res.end('existing proxy');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise((resolve) => { proxy.close(resolve); proxy.closeAllConnections?.(); }));
  const options = ['-q', '--fail', '--silent', '--show-error', '--max-time', '10',
    '--proxy', 'http://127.0.0.1:' + proxy.address().port];

  const {stdout} = await execute(curl, [...options, '--noproxy', '127.0.0.1',
    '--write-out', '\\n', catalog, upstream]);
  const [providers, external] = stdout.trimEnd().split(/\r?\n/);
  assert.deepEqual(JSON.parse(providers), ['demo']);
  assert.equal(external, 'existing proxy');
  assert.deepEqual(observed, [upstream]);

  const control = await execute(curl, [...options, '--noproxy', '', catalog]);
  assert.equal(control.stdout, 'existing proxy');
  assert.deepEqual(observed, [upstream, catalog]);
});

test('本机归属查询拒绝超出 TCP 范围的输入，常驻守护进程可识别 IPv4 与 IPv6 连接', {skip: !supported}, async (t) => {
  await assert.rejects(execute(peerBinary(), ['65536', '1']), {stderr: 'invalid TCP port\n'});
  const resolver = createPeerResolver(peerBinary());
  t.after(() => resolver.close());
  for (const host of process.platform === 'darwin' ? ['127.0.0.1', '::1'] : ['127.0.0.1']) {
    let seen = null;
    const srv = http.createServer(async (req, res) => {
      seen = await resolver.lookup(req.socket.remotePort, req.socket.localPort);
      res.end('ok');
    });
    await new Promise((r) => srv.listen(0, host, r));
    t.after(() => new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); }));
    await new Promise((resolve, reject) => {
      http.get({host, port: srv.address().port, path: '/', agent: false}, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
    });
    const expected = process.platform === 'win32' ? process.execPath.toLowerCase() : process.execPath;
    assert.equal(seen, expected);
  }
});

test('安装清单可独立读取', {skip: !supported}, async () => {
  const {stdout} = await execute(process.execPath, ['cli.js', 'route', '--list-apps'],
    {cwd: path.join(__dirname, '../..')});
  const entries = JSON.parse(stdout);
  assert.ok(Array.isArray(entries));
  for (const {profile, file} of entries) {
    assert.ok(['djay', 'serato', 'rekordbox', 'virtualdj', 'crossdj'].includes(profile));
    assert.ok(path.isAbsolute(file));
    assert.ok((await fs.stat(file)).isFile());
  }
});
