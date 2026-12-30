'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const zlib = require('node:zlib');
const {test} = require('node:test');

function readZipEntries(buf) {
  const out = {};
  let pos = 0;
  while (pos + 30 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
    const method = buf.readUInt16LE(pos + 8);
    const compSize = buf.readUInt32LE(pos + 18);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const name = buf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
    const dataStart = pos + 30 + nameLen + extraLen;
    const slice = buf.subarray(dataStart, dataStart + compSize);
    out[name] = (method === 8 ? zlib.inflateRawSync(slice) : slice).toString('utf8');
    pos = dataStart + compSize;
  }
  return out;
}
const {createPanelServer} = require('../../src/host/panel/server');
const {recordDiagnostic, readDiagnostics} = require('../../src/host/diagnostics');
const {createPlatformIntegration} = require('../../src/host/system/integration');
const {createRecoveryEngine} = require('../../src/host/system/recovery');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dj-panel-'));
}

function request(port, {method = 'GET', path: route = '/', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: route,
      headers,
      setHost: !headers.host,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({status: res.statusCode, headers: res.headers, text, json});
      });
    });
    req.on('error', reject);
    if (body) req.end(body);
    else req.end();
  });
}

function listen(port, onRequest) {
  const server = http.createServer(onRequest);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function openPanel(options) {
  const panel = await createPanelServer(options);
  return panel;
}

async function sessionFor(panel) {
  const opened = await request(panel.port, {path: '/?token=' + encodeURIComponent(panel.token)});
  assert.equal(opened.status, 302);
  assert.equal(opened.headers.location, '/');
  assert.match(String(opened.headers['set-cookie']), /HttpOnly/i);
  assert.match(String(opened.headers['set-cookie']), /SameSite=Strict/i);
  const cookie = String(opened.headers['set-cookie']).split(';')[0];
  const boot = await request(panel.port, {path: '/panel/v1/bootstrap', headers: {cookie}});
  assert.equal(boot.status, 200);
  return {cookie, csrf: boot.json.data.csrfToken};
}

function writeHeaders(panel, session, extra) {
  return {
    cookie: session.cookie,
    host: '127.0.0.1:' + panel.port,
    origin: 'http://127.0.0.1:' + panel.port,
    'sec-fetch-site': 'same-origin',
    'x-panel-csrf': session.csrf,
    'content-type': 'application/json',
    ...extra,
  };
}

test('控制面只监听本机，且不与曲库端口共用路由', async (t) => {
  let catalog;
  try {
    catalog = await listen(17650, (req, res) => {
      const route = String(req.url || '');
      res.writeHead(route.startsWith('/v1/') ? 200 : 404);
      res.end(route.startsWith('/v1/') ? 'catalog' : 'absent');
    });
  } catch {
    catalog = await listen(0, (req, res) => {
      res.writeHead(404);
      res.end('catalog');
    });
  }
  t.after(() => new Promise((resolve) => catalog.close(resolve)));
  const panel = await openPanel();
  t.after(() => panel.close());
  assert.equal(panel.server.address().address, '127.0.0.1');
  assert.notEqual(panel.port, catalog.address().port);
  const slots = await request(panel.port, {path: '/v1/slots'});
  assert.equal(slots.status, 404);
  const leaked = await request(catalog.address().port, {path: '/panel/v1/bootstrap'});
  assert.equal(leaked.status, 404);
  const closed = await request(panel.port, {path: '/panel/v1/bootstrap'});
  assert.equal(closed.status, 401);
  assert.match(String(closed.headers['content-security-policy']), /frame-ancestors 'none'/);
  assert.match(String(closed.headers['cache-control']), /no-store/);
  assert.equal(closed.headers['x-content-type-options'], 'nosniff');
});

test('一次性启动地址换成 Cookie 后，错误来源和缺少校验都会被拒绝', async (t) => {
  const panel = await openPanel();
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const replay = await request(panel.port, {path: '/?token=' + encodeURIComponent(panel.token)});
  assert.equal(replay.status, 401);
  const wrongHost = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/discovery/scan',
    headers: writeHeaders(panel, session, {host: 'localhost:' + panel.port}),
    body: '{}',
  });
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.json.error.code, 'BAD_HOST');
  const wrongOrigin = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/discovery/scan',
    headers: writeHeaders(panel, session, {origin: 'http://localhost:' + panel.port}),
    body: '{}',
  });
  assert.equal(wrongOrigin.status, 403);
  assert.equal(wrongOrigin.json.error.code, 'BAD_ORIGIN');
  const crossSite = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/discovery/scan',
    headers: writeHeaders(panel, session, {'sec-fetch-site': 'cross-site'}),
    body: '{}',
  });
  assert.equal(crossSite.status, 403);
  const missing = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/discovery/scan',
    headers: writeHeaders(panel, session, {'x-panel-csrf': ''}),
    body: '{}',
  });
  assert.equal(missing.status, 403);
  assert.equal(missing.json.error.code, 'BAD_CSRF');
});

test('向导可以扫描软件、对纯 VirtualDJ Pro 跳过信任，并返回自检', async (t) => {
  const panel = await openPanel({
    integration: {
      async inspect() {
        return {clients: [
          {clientId: 'rekordbox', displayName: 'rekordbox', edition: 'unknown', version: '7'},
          {clientId: 'virtualdj', displayName: 'VirtualDJ', edition: 'pro', version: '2025'},
        ]};
      },
      async health() {
        return {checks: [
          {id: 'catalog', status: 'pass'},
          {id: 'certificate', status: 'skipped', reason: 'native'},
          {id: 'plugin', status: 'pass'},
        ]};
      },
    },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const scanned = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/discovery/scan',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({select: ['virtualdj']}),
  });
  assert.equal(scanned.status, 200);
  assert.equal(scanned.json.data.clients.length, 2);
  const plan = await request(panel.port, {path: '/panel/v1/integration/plan', headers: {cookie: session.cookie}});
  assert.equal(plan.json.data.certificate, 'skipped');
  assert.match(plan.json.data.reason, /VirtualDJ Pro/);
  const health = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/health/run',
    headers: writeHeaders(panel, session),
    body: '{}',
  });
  assert.equal(health.json.data.checks.find((item) => item.id === 'certificate').status, 'skipped');
});

test('槽位热切写入新目标，旧版本号返回 409 且不覆盖', async (t) => {
  const state = {revision: 7, providerId: 'blue'};
  const panel = await openPanel({
    bindings: {
      snapshot() {
        return {revision: state.revision, clients: [{client: 'rekordbox', slots: [{slot: 'one', providerId: state.providerId}]}]};
      },
      async write(client, slot, providerId, expectedRevision) {
        assert.equal(client, 'rekordbox');
        assert.equal(slot, 'one');
        if (expectedRevision !== state.revision) {
          throw Object.assign(new Error('设置已更新，请刷新后重试'), {status: 409, code: 'REVISION_MISMATCH'});
        }
        state.providerId = providerId;
        state.revision += 1;
        return {revision: state.revision, providerId};
      },
    },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const moved = await request(panel.port, {
    method: 'PUT',
    path: '/panel/v1/clients/rekordbox/slots/one',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({providerId: 'amber', expectedRevision: 7}),
  });
  assert.equal(moved.status, 200);
  assert.equal(state.providerId, 'amber');
  const stale = await request(panel.port, {
    method: 'PUT',
    path: '/panel/v1/clients/rekordbox/slots/one',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({providerId: 'blue', expectedRevision: 7}),
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, 'REVISION_MISMATCH');
  assert.equal(state.providerId, 'amber');
});

test('断开一个软件保留共享账号，退出共享账号则保留其余绑定', async (t) => {
  const state = {
    revision: 3,
    signedIn: true,
    slots: {rekordbox: 'blue', djay: 'blue'},
  };
  function snapshot() {
    return {
      revision: state.revision,
      clients: Object.entries(state.slots).map(([client, providerId]) => ({
        client,
        slots: [{slot: 'one', providerId}],
      })),
    };
  }
  const panel = await openPanel({
    bindings: {
      snapshot,
      async write(client, slot, providerId, expectedRevision) {
        if (expectedRevision !== state.revision) {
          throw Object.assign(new Error('设置已更新，请刷新后重试'), {status: 409, code: 'REVISION_MISMATCH'});
        }
        assert.equal(slot, 'one');
        state.slots[client] = providerId;
        state.revision += 1;
        return {revision: state.revision, providerId};
      },
    },
    accounts: {
      list() {
        return [{providerId: 'blue', displayName: '蓝色曲库', signedIn: state.signedIn, clients: ['rekordbox', 'djay']}];
      },
      async logout() {
        const affected = state.signedIn ? ['rekordbox', 'djay'] : [];
        state.signedIn = false;
        return {affected};
      },
    },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const unbound = await request(panel.port, {
    method: 'PUT',
    path: '/panel/v1/clients/rekordbox/slots/one',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({providerId: null, expectedRevision: 3}),
  });
  assert.equal(unbound.status, 200);
  assert.equal(state.slots.rekordbox, null);
  assert.equal(state.signedIn, true);
  const loggedOut = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/accounts/blue/logout',
    headers: writeHeaders(panel, session),
    body: '{}',
  });
  assert.equal(loggedOut.status, 200);
  assert.equal(state.signedIn, false);
  assert.deepEqual(loggedOut.json.data.affected, ['rekordbox', 'djay']);
  assert.equal(state.slots.djay, 'blue');
  assert.equal(loggedOut.json.data.bindings.clients.find((item) => item.client === 'djay').slots[0].providerId, 'blue');
});

test('诊断包去掉登录机密、私钥和带参数的媒体地址', async (t) => {
  const cookieValue = 'LEAK_COOKIE_9f3a';
  const tokenValue = 'LEAK_TOKEN_9f3a';
  const keyMaterial = [
    '-----BEGIN ',
    'PRIVATE KEY-----\nABC\n-----END ',
    'PRIVATE KEY-----',
  ].join('');
  const panel = await openPanel({
    diagnostics() {
      return {
        cookie: cookieValue,
        authorization: tokenValue,
        note: keyMaterial,
        mediaUrl: 'https://cdn.example/audio/1?token=' + tokenValue,
        home: '/Users/someone/Library/secret',
        status: 200,
      };
    },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const exported = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/diagnostics/export',
    headers: writeHeaders(panel, session),
    body: '{}',
  });
  assert.equal(exported.status, 200);
  assert.equal(exported.json.data.extra.status, 200);
  assert.equal(exported.json.data.extra.note, '[redacted]');
  assert.equal(exported.json.data.extra.mediaUrl, '[redacted-url]');
  assert.equal(exported.json.data.extra.home, '[path]');
  assert.equal(exported.text.includes(cookieValue), false);
  assert.equal(exported.text.includes(tokenValue), false);
  assert.equal(exported.text.includes('PRIVATE KEY'), false);
});

test('桌面日志使用写权限、固定目录和唯一文件名，只导出安全快照和单份事件', async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  t.mock.method(os, 'platform', () => 'darwin');
  t.mock.method(os, 'homedir', () => root);
  const desktop = path.join(root, 'Desktop');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(desktop);
  const privateText = 'PRIVATE_MARKER';
  const panel = await openPanel({
    stateDir,
    integration: {
      inspect: async () => ({
        clients: [
          {clientId: 'djay', displayName: privateText, version: '5.2.1', running: true},
          {clientId: 'traktor', version: privateText, pluginState: privateText},
          {clientId: privateText},
        ],
        certificate: {status: 'pass', fingerprint: privateText},
        plugin: {state: 'missing', path: privateText},
      }),
      health: async () => ({checks: [
        {id: 'catalog', status: 'fail', reason: privateText},
        {id: privateText, status: 'pass'}, {id: 'entry', status: privateText},
      ]}),
    },
    async onInstallPlugin(item) {
      if (item.content === 'same') return {id: privateText, unchanged: true};
      if (item.content === 'new') return {id: privateText, replaced: true, hostReloaded: true};
      throw Object.assign(new Error('rename /Users/' + privateText + '/plugin.js'), {code: 'EPERM', syscall: 'rename'});
    },
    accounts: {
      list: () => [],
      async addProfile() {
        throw Object.assign(new Error('Cookie: ' + privateText), {code: privateText, syscall: privateText});
      },
    },
    diagnostics: () => { throw new Error('桌面日志不应读取扩展诊断包'); },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const headers = writeHeaders(panel, session);
  const post = (route, body = {}, method = 'POST') => request(panel.port, {
    method, path: '/panel/v1/' + route, headers, body: JSON.stringify(body),
  });
  const route = 'diagnostics/desktop';
  const denied = await request(panel.port, {method: 'POST', path: '/panel/v1/' + route, headers: {...headers, 'x-panel-csrf': ''}});
  assert.equal(denied.json.error.code, 'BAD_CSRF');
  assert.equal((await post(route, {path: root, fileName: 'forced.txt'})).status, 422);
  assert.equal((await post(route + '?fileName=forced.txt')).status, 422);
  assert.deepEqual(fs.readdirSync(desktop), []);

  await post('discovery/scan', {select: ['djay']});
  await post('health/run');
  await post('audio', {quality: 'exhigh', allowLowBitrate: true}, 'PUT');
  assert.equal((await post('audio', {quality: privateText}, 'PUT')).status, 422);
  const profile = await post('accounts/private-provider/profiles', {profileId: privateText, cookie: privateText});
  assert.equal(profile.status, 500);
  const saved = await post('plugins/install', {files: [{content: 'new'}, {content: 'same'}]});
  assert.equal(saved.json.data.installed[1].unchanged, true);
  const failure = await post('plugins/install', {fileName: privateText, content: 'https://example.invalid/?token=' + privateText});
  assert.equal(failure.status, 422);
  recordDiagnostic(stateDir, {kind: 'playback', action: 'transcode', status: 'failed', format: 'mp3', code: 'EPERM', syscall: 'spawn', durationMs: 24});

  const first = await post(route);
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.json.data).sort(), ['fileCount', 'fileName']);
  const {fileName} = first.json.data;
  assert.match(fileName, /^DJ-Streaming-Bridge-[\w.-]+\.zip$/);
  const zipBuf = fs.readFileSync(path.join(desktop, fileName));
  const archive = readZipEntries(zipBuf);
  assert.ok(archive['summary.txt']);
  assert.ok(archive['manifest.json']);
  const log = archive['summary.txt'];
  assert.ok(log.includes(require('../../package.json').version));
  assert.ok(log.includes(process.platform));
  assert.match(log, /导出时间.*\d{4}-\d\d-\d\dT/);
  assert.match(log, /djay .*version=5\.2\.1 .*running=true .*selected=true/);
  assert.match(log, /catalog +fail/);
  assert.match(log, /quality=exhigh .*allowLowBitrate=true/);
  const events = log.split(/\r?\n/);
  const installs = events.filter((line) => line.includes('action=plugin_install'));
  assert.equal(installs.length, 3);
  assert.match(installs[0], /status=pass/);
  assert.match(installs[0], /hostReloaded=true/);
  assert.match(installs[1], /status=skipped/);
  assert.match(installs[1], /unchanged=true/);
  assert.match(installs[2], /status=fail/);
  assert.match(installs[2], /code=EPERM/);
  assert.match(installs[2], /syscall=rename/);
  assert.ok(events.some((line) => line.includes('action=audio') && line.includes('status=fail')));
  assert.ok(events.some((line) => line.includes('action=profile_update') && line.includes('status=fail')));
  const playback = events.filter((line) => line.includes('action=transcode'));
  assert.equal(playback.length, 1);
  assert.match(playback[0], /durationMs=24/);
  assert.doesNotMatch(log, /PRIVATE_MARKER|private-provider|https?:|\/Users\/|token=|cookie|forced\.txt/i);
  assert.ok(!log.includes(root));
  assert.ok(!JSON.stringify(archive).includes(root));
  const second = await post(route);
  assert.notEqual(second.json.data.fileName, fileName);
  assert.equal(fs.readdirSync(desktop).length, 2);
  const history = await readDiagnostics(stateDir);
  assert.equal(history.filter((e) => e.action === 'desktop' && e.status === 'pass').length, 2);
});

test('Windows 桌面日志跟随系统重定向和中文目录，失败提示不包含路径', async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  t.mock.method(os, 'platform', () => 'win32');
  const redirected = path.join(root, '云端空间', '重定向的桌面');
  fs.mkdirSync(redirected, {recursive: true});
  let desktop = redirected;
  const lookup = t.mock.method(require('node:child_process'), 'execFile', (exe, args, options, done) => done(null, desktop));
  const panel = await openPanel();
  t.after(() => panel.close());
  const headers = writeHeaders(panel, await sessionFor(panel));
  const save = () => request(panel.port, {method: 'POST', path: '/panel/v1/diagnostics/desktop', headers});
  const saved = await save();
  assert.equal(saved.status, 200);
  const [exe, args, options] = lookup.mock.calls[0].arguments;
  assert.match(exe, /powershell\.exe$/i);
  assert.match(args.at(-1), /DesktopDirectory/);
  assert.match(args.at(-1), /UTF8Encoding/);
  assert.equal(options.encoding, 'utf8');
  assert.deepEqual(fs.readdirSync(redirected), [saved.json.data.fileName]);
  desktop = path.join(root, '失效的私人目录');
  const missing = await save();
  assert.equal(missing.status, 500);
  assert.match(missing.json.error.message, /桌面/);
  assert.doesNotMatch(missing.text, /失效的私人目录|dj-panel-/);
  desktop = '';
  assert.equal((await save()).status, 500);
});

test('清理缓存保留正在播放的文件，恢复和二次卸载都不动用户笔记', async (t) => {
  const root = tempDir();
  const audio = path.join(root, 'cache', 'audio');
  fs.mkdirSync(audio, {recursive: true});
  fs.writeFileSync(path.join(audio, 'playing.bin'), 'live');
  fs.writeFileSync(path.join(audio, 'old.bin'), 'stale');
  const files = path.join(root, 'files');
  fs.mkdirSync(files);
  const handlers = {
    service: {
      async read(resource) {
        const file = path.join(files, resource.resourceId);
        if (!fs.existsSync(file)) return {exists: false};
        return {exists: true, body: fs.readFileSync(file, 'utf8')};
      },
      async restore(resource) {
        const file = path.join(files, resource.resourceId);
        if (!resource.before || resource.before.exists === false) fs.rmSync(file, {force: true});
        else fs.writeFileSync(file, resource.before.body);
      },
    },
  };
  handlers.plugin = handlers.service;
  const recovery = createRecoveryEngine({stateDir: path.join(root, 'state'), handlers, mode: 'managed'});
  await recovery.apply({
    kind: 'service', scope: 'session', ownership: 'created', resourceId: 'sess',
    before: {exists: false}, expected: {exists: true, body: 'S'},
  }, async () => fs.writeFileSync(path.join(files, 'sess'), 'S'));
  await recovery.apply({
    kind: 'plugin', scope: 'installation', ownership: 'created', resourceId: 'inst',
    before: {exists: false}, expected: {exists: true, body: 'I'},
  }, async () => fs.writeFileSync(path.join(files, 'inst'), 'I'));
  fs.writeFileSync(path.join(root, 'state', 'user-note.txt'), 'keep');
  let shutdown = '';
  const panel = await openPanel({
    cacheRoot: path.join(root, 'cache'),
    activeFiles: () => [path.join(audio, 'playing.bin')],
    recovery,
    onShutdown(reason) { shutdown = reason; },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const cleared = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/cache/clear',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({scope: 'audio'}),
  });
  assert.equal(cleared.json.data.removedEntries, 1);
  assert.equal(cleared.json.data.skippedActive, 1);
  assert.equal(fs.existsSync(path.join(audio, 'old.bin')), false);
  assert.equal(fs.readFileSync(path.join(audio, 'playing.bin'), 'utf8'), 'live');
  const restored = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/recovery/restore',
    headers: writeHeaders(panel, session),
    body: '{}',
  });
  assert.equal(restored.status, 200);
  assert.equal(fs.existsSync(path.join(files, 'sess')), false);
  assert.equal(fs.existsSync(path.join(files, 'inst')), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdown, 'restore');
  const removed = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/maintenance/uninstall',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({removeUserData: false}),
  });
  assert.equal(removed.json.data.ok, true);
  assert.equal(fs.existsSync(path.join(files, 'inst')), false);
  const again = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/maintenance/uninstall',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({removeUserData: false}),
  });
  assert.equal(again.json.data.ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'state', 'user-note.txt'), 'utf8'), 'keep');
});

test('向导按所选软件检查曲库、插件和账号，已有其他配置时仍可选择新软件', async (t) => {
  let slots = [], installed = true, signedIn = false;
  const panel = await openPanel({
    bindings: {
      snapshot: () => ({revision: 1, clients: [
        {client: 'djay', slots: [{slot: 'one', providerId: 'amber'}]},
        {client: 'virtualdj', slots},
      ]}),
      providers: () => installed ? ['amber', 'blue'] : ['amber'],
    },
    integration: {
      inspect: async () => ({
        clients: [{clientId: 'djay'}, {clientId: 'virtualdj', running: true}, {clientId: 'rekordbox'}],
        ports: {17650: 'listen'}, plugin: {state: 'installed'},
      }),
      health: async () => ({checks: [{id: 'catalog', status: 'pass'}]}),
    },
    accounts: {list: () => [
      {providerId: 'amber', signedIn: true},
      {providerId: 'blue', signedIn, profiles: [{id: 'guest', signedIn: false}]},
    ]},
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const write = async (path, body, method = 'POST') => (await request(panel.port, {
    path: '/panel/v1/' + path, method, body: JSON.stringify(body), headers: writeHeaders(panel, session),
  })).json.data;
  const read = async (path) => (await request(panel.port, {
    path: '/panel/v1/' + path, headers: {cookie: session.cookie},
  })).json.data;
  const status = async () => (await read('bindings')).clients.find((c) => c.client === 'virtualdj').slots[1].status;
  const scan = await write('discovery/scan', {select: ['virtualdj']});
  assert.equal(scan.catalogRunning, true);
  assert.equal(scan.wizard.nextStep, 'library');
  assert.equal(scan.wizard.plugin, 'pass');
  assert.equal((await read('bindings')).clients.find((c) => c.client === 'rekordbox').slots.length, 2);
  slots = [{slot: 'one', providerId: 'amber'}, {slot: 'two', providerId: 'blue'}];
  assert.equal((await write('health/run', {})).wizard.nextStep, 'login');
  assert.equal(await status(), 'login');
  signedIn = true;
  assert.equal((await read('integration/plan')).nextStep, 'done');
  assert.equal(await status(), 'ready');
  installed = false;
  assert.equal(await status(), 'missing');
  assert.equal((await read('integration/plan')).nextStep, 'library');
  installed = true;
  await write('clients/virtualdj/slot-accounts', {slots: {two: {libraryProfileIds: ['guest']}}}, 'PUT');
  assert.equal(await status(), 'profile');
  assert.equal((await read('integration/plan')).nextStep, 'login');
});

test('已安装的根证书和已登录账号会自动推进向导步骤，自检有失败项时不误报完成', async (t) => {
  let healthOk = false;
  const panel = await openPanel({
    bindings: {
      snapshot: () => ({revision: 1, clients: [{client: 'rekordbox', slots: [{slot: 'one', providerId: 'blue'}]}]}),
      providers: () => ['blue'],
    },
    integration: {
      async inspect() {
        return {
          clients: [{clientId: 'rekordbox', displayName: 'rekordbox', version: '7.3', availableModes: ['managed']}],
          certificate: {status: 'pass', filesPresent: true, chainTrusted: true, systemTrusted: true, fingerprint: 'AA:BB'},
          plugin: {state: 'missing'},
        };
      },
      async verifyCert() {
        return {status: 'pass', filesPresent: true, chainTrusted: true, systemTrusted: true, fingerprint: 'AA:BB'};
      },
      async health() {
        return {checks: [
          {id: 'catalog', status: healthOk ? 'pass' : 'fail'},
          {id: 'certificate', status: 'pass'},
        ]};
      },
    },
    accounts: {
      list() {
        return [{providerId: 'blue', displayName: '蓝色曲库', signedIn: true, clients: ['rekordbox']}];
      },
    },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const scan = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/discovery/scan',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({select: ['rekordbox']}),
  });
  assert.equal(scan.status, 200);
  const w1 = scan.json.data.wizard;
  assert.equal(w1.certificate, 'pass');
  assert.equal(w1.steps.find((s) => s.id === 'discover').status, 'pass');
  assert.equal(w1.steps.find((s) => s.id === 'certificate').status, 'pass');
  assert.equal(w1.steps.find((s) => s.id === 'login').status, 'pass');
  assert.equal(w1.nextStep, 'health');

  const failedHealth = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/health/run',
    headers: writeHeaders(panel, session),
    body: '{}',
  });
  assert.equal(failedHealth.status, 200);
  assert.equal(failedHealth.json.data.wizard.steps.find((s) => s.id === 'health').status, 'fail');
  assert.equal(failedHealth.json.data.wizard.nextStep, 'health');

  healthOk = true;
  const health = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/health/run',
    headers: writeHeaders(panel, session),
    body: '{}',
  });
  assert.equal(health.status, 200);
  assert.equal(health.json.data.wizard.steps.find((s) => s.id === 'health').status, 'pass');
  assert.equal(health.json.data.wizard.nextStep, 'done');

  const slots = await request(panel.port, {path: '/panel/v1/bindings', headers: {cookie: session.cookie}});
  assert.equal(slots.status, 200);
  assert.equal(slots.json.data.clients.some((item) => item.client === 'rekordbox'), true);
  assert.deepEqual(slots.json.data.providers, ['blue']);
});

test('纯 Node 自签 CA 与服务器证书可直接完成真实 TLS 握手', async () => {
  const root = tempDir();
  const recovery = createRecoveryEngine({stateDir: path.join(root, 'state'), mode: 'managed'});
  const certDir = path.join(root, 'certs');
  const integration = createPlatformIntegration({
    stateDir: path.join(root, 'state'),
    rootDir: root,
    recovery,
    certDir,
    certDomains: ['local.example'],
  });
  await integration.ensureMaterials();
  const caPem = fs.readFileSync(path.join(certDir, 'ca.pem'));
  const certPem = fs.readFileSync(path.join(certDir, 'server.pem'));
  const keyPem = fs.readFileSync(path.join(certDir, 'server.key'));
  const crlDer = fs.readFileSync(path.join(certDir, 'ca.crl'));
  const caX = new crypto.X509Certificate(caPem);
  const srvX = new crypto.X509Certificate(certPem);
  assert.equal(caX.ca, true);
  assert.equal(srvX.verify(caX.publicKey), true);
  assert.equal(srvX.checkHost('localhost'), 'localhost');
  assert.equal(srvX.checkHost('local.example'), 'local.example');
  assert.equal(srvX.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(srvX.checkIP('::1'), '::1');
  assert.ok(crlDer.length > 200);
  assert.ok(srvX.raw.includes(Buffer.from('http://127.0.0.1:17650/ca.crl', 'ascii')));

  // Legacy server.pem without CRL Distribution Points is automatically upgraded while keeping the same CA
  const {generateServerCert} = require('../../src/host/system/certificates');
  const legacy = generateServerCert({
    caCertPem: caPem.toString('utf8'), caKeyPem: fs.readFileSync(path.join(certDir, 'ca.key'), 'utf8'),
    dnsNames: ['local.example', 'localhost'], ipAddrs: ['127.0.0.1', '::1'],
  });
  fs.writeFileSync(path.join(certDir, 'server.pem'), legacy.certPem);
  fs.writeFileSync(path.join(certDir, 'server.key'), legacy.keyPem);
  const upgraded = await integration.ensureMaterials();
  assert.equal(upgraded.certUpdated, true);
  const upgradedX = new crypto.X509Certificate(fs.readFileSync(path.join(certDir, 'server.pem')));
  assert.ok(upgradedX.raw.includes(Buffer.from('http://127.0.0.1:17650/ca.crl', 'ascii')));

  // Local 17650 router serves /ca.crl to loopback revocation checks without exposing /v1/* to unregistered clients
  const {catalogRouter} = require('../../src/host/router');
  const crlSrv = catalogRouter(new Map(), () => () => {}, null, null, {crlFile: path.join(certDir, 'ca.crl')});
  await new Promise((resolve) => crlSrv.listen(0, '127.0.0.1', resolve));
  try {
    const port = crlSrv.address().port;
    const got = await fetch(`http://127.0.0.1:${port}/ca.crl`);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('content-type'), 'application/pkix-crl');
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), crlDer);
    const denied = await fetch(`http://127.0.0.1:${port}/v1/slots`);
    assert.equal(denied.status, 403);
  } finally {
    await new Promise((resolve) => { crlSrv.close(resolve); crlSrv.closeAllConnections?.(); });
  }
  const authorized = await new Promise((resolve, reject) => {
    const srv = tls.createServer({cert: certPem, key: keyPem}, (s) => s.end());
    srv.listen(0, '127.0.0.1', () => {
      const sock = tls.connect({
        host: '127.0.0.1',
        port: srv.address().port,
        servername: 'localhost',
        ca: caPem,
        rejectUnauthorized: true,
      }, () => {
        const ok = sock.authorized;
        sock.end();
        srv.close(() => resolve(ok));
      });
      sock.once('error', (err) => srv.close(() => reject(err)));
    });
  });
  assert.equal(authorized, true);
});

test('面板全局音质接口校验参数并持久化保存', async (t) => {
  const stateDir = tempDir();
  const panel = await createPanelServer({stateDir});
  t.after(() => panel.close());
  const session = await sessionFor(panel);

  const initial = await request(panel.port, {path: '/panel/v1/audio', headers: {cookie: session.cookie}});
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.json.data, {quality: 'lossless', allowLowBitrate: false, ignoreClientQuality: true});

  const bad = await request(panel.port, {
    method: 'PUT', path: '/panel/v1/audio',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({quality: 'invalid'}),
  });
  assert.equal(bad.status, 422);

  const saved = await request(panel.port, {
    method: 'PUT', path: '/panel/v1/audio',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({quality: 'exhigh', allowLowBitrate: true, ignoreClientQuality: true}),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.data, {quality: 'exhigh', allowLowBitrate: true, ignoreClientQuality: true});

  const reread = await request(panel.port, {path: '/panel/v1/audio', headers: {cookie: session.cookie}});
  assert.deepEqual(reread.json.data, {quality: 'exhigh', allowLowBitrate: true, ignoreClientQuality: true});
});

test('面板一键启停 443 替换网关，并在还原系统设置时先关闭网关', async (t) => {
  const root = tempDir();
  const recovery = createRecoveryEngine({stateDir: path.join(root, 'state'), mode: 'managed'});
  let running = false;
  let stopCalls = 0;
  const gwState = () => ({
    supported: true, running, managedByPanel: running, external: false, elevated: false,
    pid: running ? process.pid : null, port: 443, hostsManaged: running,
    domains: ['api.example'], needsGateway: true, reason: null,
  });
  const panel = await createPanelServer({
    stateDir: path.join(root, 'state'),
    recovery,
    gateway: {
      status: async () => gwState(),
      start: async () => { running = true; return {status: 'pass', started: true, gateway: gwState()}; },
      stop: async () => { stopCalls += 1; running = false; return {status: 'pass', stopped: true, gateway: gwState()}; },
    },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);

  const before = await request(panel.port, {path: '/panel/v1/gateway', headers: {cookie: session.cookie}});
  assert.equal(before.status, 200);
  assert.equal(before.json.data.running, false);

  const started = await request(panel.port, {method: 'POST', path: '/panel/v1/gateway/start', headers: writeHeaders(panel, session), body: '{}'});
  assert.equal(started.status, 200);
  assert.equal(started.json.data.gateway.running, true);
  assert.equal(started.json.data.gateway.hostsManaged, true);

  const stopped = await request(panel.port, {method: 'POST', path: '/panel/v1/gateway/stop', headers: writeHeaders(panel, session), body: '{}'});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.json.data.gateway.running, false);
  assert.equal(stopCalls, 1);

  await request(panel.port, {method: 'POST', path: '/panel/v1/gateway/start', headers: writeHeaders(panel, session), body: '{}'});
  assert.equal(running, true);
  const restored = await request(panel.port, {method: 'POST', path: '/panel/v1/recovery/restore', headers: writeHeaders(panel, session), body: '{}'});
  assert.equal(restored.status, 200);
  assert.equal(running, false);
  assert.equal(stopCalls, 2);
});

test('面板槽位支持保存 B2B 多账号合并与 VIP 播放借权配置，且旧版本号 409 不污染配置', async (t) => {
  const stateDir = tempDir();
  const state = {revision: 2, slots: {one: null, two: null}};
  const panel = await createPanelServer({
    stateDir,
    bindings: {
      snapshot: () => ({
        revision: state.revision,
        clients: [{client: 'djay', slots: [{slot: 'one', providerId: state.slots.one}, {slot: 'two', providerId: state.slots.two}]}],
      }),
      async writeClient(client, slots, expectedRevision) {
        if (expectedRevision !== state.revision) throw Object.assign(new Error('conflict'), {status: 409, code: 'REVISION_MISMATCH'});
        state.slots = {...state.slots, ...slots};
        state.revision += 1;
        return {revision: state.revision, client, slots: state.slots};
      },
    },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);

  const saved = await request(panel.port, {
    method: 'PUT', path: '/panel/v1/clients/djay/slots',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({
      expectedRevision: 2,
      slots: {one: 'blue', two: 'blue'},
      slotAccounts: {
        one: {libraryProfileIds: ['acc-friend'], playbackProfileId: 'acc-vip', mergeLabel: true},
        two: {libraryProfileIds: ['acc-vip', 'acc-friend'], playbackProfileId: 'acc-vip', mergeLabel: true},
      },
    }),
  });
  assert.equal(saved.status, 200);

  const bindingsRes = await request(panel.port, {path: '/panel/v1/bindings', headers: {cookie: session.cookie}});
  const djay = bindingsRes.json.data.clients.find((c) => c.client === 'djay');
  assert.deepEqual(djay.slots.find((s) => s.slot === 'one').accountConfig, {
    libraryProfileIds: ['acc-friend'], playbackProfileId: 'acc-vip', mergeLabel: true,
  });
  assert.deepEqual(djay.slots.find((s) => s.slot === 'two').accountConfig, {
    libraryProfileIds: ['acc-vip', 'acc-friend'], playbackProfileId: 'acc-vip', mergeLabel: true,
  });

  // Stale revision must not overwrite slotAccounts
  const stale = await request(panel.port, {
    method: 'PUT', path: '/panel/v1/clients/djay/slots',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({
      expectedRevision: 2,
      slots: {one: 'blue'},
      slotAccounts: {one: {libraryProfileIds: [], playbackProfileId: null}},
    }),
  });
  assert.equal(stale.status, 409);
  const all = await request(panel.port, {path: '/panel/v1/slot-accounts', headers: {cookie: session.cookie}});
  assert.equal(all.json.data['djay:one'].playbackProfileId, 'acc-vip');
});

test('面板账号扫码登录接口支持发起、轮询完成与取消，且 CSP 允许 data: 二维码图', async (t) => {
  const stateDir = tempDir();
  const sessions = new Map();
  let cancelled = false;
  const panel = await createPanelServer({
    stateDir,
    accounts: {
      list: () => [{providerId: 'blue', displayName: 'Blue', loginMethods: [{id: 'm1', label: '扫码方式一'}], signedIn: false, profiles: [], clients: []}],
      startLogin(providerId, {method}) {
        const sessionId = 'qr-sess-12345678';
        sessions.set(sessionId, {sessionId, providerId, method: method || 'm1', status: 'waiting', qrimg: 'data:image/png;base64,AA==', message: '等待扫码'});
        return sessions.get(sessionId);
      },
      pollLogin(_p, sid) {
        const s = sessions.get(sid);
        if (!s) throw Object.assign(new Error('not found'), {status: 404});
        return {...s, status: 'authorized', profile: {id: 'acc-1', label: 'DJ'}};
      },
      cancelLogin(_p, sid) {
        cancelled = sessions.delete(sid);
        return {cancelled: true};
      },
      logout: async () => ({affected: []}),
    },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);

  const page = await request(panel.port, {path: '/', headers: {cookie: session.cookie}});
  assert.match(page.headers['content-security-policy'], /img-src 'self' data:/);

  const started = await request(panel.port, {
    method: 'POST', path: '/panel/v1/accounts/blue/login',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({method: 'm1', label: '主号'}),
  });
  assert.equal(started.status, 200);
  assert.equal(started.json.data.qrimg, 'data:image/png;base64,AA==');

  const polled = await request(panel.port, {
    path: '/panel/v1/accounts/blue/login/' + started.json.data.sessionId,
    headers: {cookie: session.cookie},
  });
  assert.equal(polled.status, 200);
  assert.equal(polled.json.data.status, 'authorized');
  assert.equal(polled.json.data.profile.label, 'DJ');

  const del = await request(panel.port, {
    method: 'DELETE', path: '/panel/v1/accounts/blue/login/' + started.json.data.sessionId,
    headers: writeHeaders(panel, session),
  });
  assert.equal(del.status, 200);
  assert.equal(cancelled, true);
});

test('改名后的插件可按导出 name 正常识别加载，面板拖拽上传可安装、覆盖替换并拒绝坏文件', async (t) => {
  const {installedPluginsInDir, resolvePluginFile} = require('../../src/host/plugins');
  const {createPluginLoader} = require('../../src/host');
  const root = tempDir();
  const pluginsDir = path.join(root, 'plugins');
  fs.mkdirSync(pluginsDir, {recursive: true});

  const makePlugin = (version, id = 'amber', display = '琥珀曲库') => [
    "'use strict';",
    `const NAME = ${JSON.stringify(id)};`,
    'module.exports = {',
    '  name: NAME,',
    `  displayName: ${JSON.stringify(display)},`,
    `  createProvider() { return {version: ${JSON.stringify(version)}, searchTracks: () => ({items: [], total: 0})}; },`,
    '};',
    '',
  ].join('\n');

  // 1. Renamed file in pluginsDir is discovered statically by exported name and loaded by createPluginLoader
  const renamedFile = path.join(pluginsDir, '我的曲库插件_v1.js');
  fs.writeFileSync(renamedFile, makePlugin('v1'));
  const found = installedPluginsInDir(pluginsDir);
  assert.equal(found.length, 1);
  assert.equal(found[0].id, 'amber');
  assert.equal(found[0].fileName, '我的曲库插件_v1.js');
  assert.equal(resolvePluginFile(pluginsDir, 'amber'), renamedFile);

  const loader = createPluginLoader({dir: pluginsDir});
  const prep = await loader.prepare({rows: [{client: 'djay', slots: {one: 'amber'}}], paths: new Map(), phase: 'start'});
  prep.commit();
  assert.equal(loader.plugins.current.get('amber').provider.version, 'v1');

  // 2. Drag-and-drop install replaces the renamed duplicate cleanly and reloads live plugin
  const panel = await createPanelServer({
    stateDir: path.join(root, 'state'),
    pluginsDir,
    onInstallPlugin: async (item) => {
      const {installPluginBuffer} = require('../../src/host/plugins');
      const saved = await installPluginBuffer(pluginsDir, item);
      const hostReloaded = await loader.reloadPlugin(saved.id);
      return {...saved, hostReloaded};
    },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);

  const up = await request(panel.port, {
    method: 'POST', path: '/panel/v1/plugins/install',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({files: [{fileName: '随便改的名(最新版).js', content: makePlugin('v2')}]}),
  });
  assert.equal(up.status, 200);
  assert.equal(up.json.data.installed[0].id, 'amber');
  assert.equal(up.json.data.installed[0].fileName, 'amber.js');
  assert.equal(up.json.data.installed[0].replaced, true);
  assert.equal(up.json.data.installed[0].hostReloaded, true);
  assert.equal(fs.existsSync(renamedFile), false);
  assert.equal(fs.existsSync(path.join(pluginsDir, 'amber.js')), true);
  assert.equal(loader.plugins.current.get('amber').provider.version, 'v2');

  // 3. Invalid JS is rejected with 422 and leaves existing plugin intact
  const bad = await request(panel.port, {
    method: 'POST', path: '/panel/v1/plugins/install',
    headers: writeHeaders(panel, session),
    body: JSON.stringify({files: [{fileName: 'broken.js', content: 'module.exports = {name: "amber"};'}]}),
  });
  assert.equal(bad.status, 422);
  assert.equal(loader.plugins.current.get('amber').provider.version, 'v2');
});

test('代理提示默认开启，确认后保存在本机，重新打开面板时沿用', async (t) => {
  const stateDir = tempDir();
  let panel = await openPanel({stateDir});
  t.after(async () => {
    await panel.close();
    fs.rmSync(stateDir, {recursive: true, force: true});
  });
  let session = await sessionFor(panel);
  const page = await request(panel.port);
  assert.match(page.text, /建议先关闭其他代理软件/);
  assert.match(page.text, /请务必先启动串流桥，再启动 DJ 软件。/);
  assert.match(page.text, /<button[^>]*id="welcome-accept"[^>]*disabled[^>]*>确定（3 秒）<\/button>/);
  assert.match(page.text, /id="welcome-choice" hidden>.*下次不再提示/);
  const showNotice = async () => (await request(panel.port, {
    path: '/panel/v1/bootstrap', headers: {cookie: session.cookie},
  })).json.data.showProxyNotice;
  assert.equal(await showNotice(), true);
  const dismiss = {method: 'POST', path: '/panel/v1/proxy-notice/dismiss'};
  assert.equal((await request(panel.port, {...dismiss, headers: {cookie: session.cookie}})).status, 403);
  assert.equal((await request(panel.port, {...dismiss, headers: writeHeaders(panel, session)})).status, 200);
  await panel.close();
  panel = await openPanel({stateDir});
  session = await sessionFor(panel);
  assert.equal(await showNotice(), false);
});

test('自动启动只使用就绪的已保存配置，按域名授权，失败等重试，手动停止后保持停止', async (t) => {
  const stateDir = tempDir();
  let running = false, starts = 0, external = false, signedIn = false, healthy = false, installed = true;
  let domains = ['library.example'];
  const status = () => ({
    supported: true, needsGateway: true, managedByPanel: running, hostsManaged: running, running, external, port: 443,
  });
  const options = {
    stateDir,
    networkPlan: () => ({needsHosts: true, needsCert: true, interceptDomains: domains}),
    bindings: {
      snapshot: () => ({revision: 1, clients: [{client: 'djay', slots: [{slot: 'one', providerId: 'blue'}]}]}),
      providers: () => installed ? [{id: 'blue'}] : [],
    },
    accounts: {list: () => [{providerId: 'red', signedIn: true}, {providerId: 'blue', signedIn}]},
    integration: {
      inspect: async () => ({clients: [{clientId: 'djay'}, {clientId: 'virtualdj'}], certificate: {systemTrusted: true}}),
      health: async () => ({checks: [{id: 'catalog', status: 'pass'}, {id: 'certificate', status: healthy ? 'pass' : 'fail'}]}),
    },
    gateway: {
      status,
      async start({requireTrusted}) {
        assert.equal(requireTrusted, true);
        starts++;
        if (starts === 1) throw Object.assign(new Error('busy'), {code: 'GATEWAY_START_FAILED'});
        await new Promise((resolve) => setImmediate(resolve));
        running = true;
        return {status: 'pass', gateway: status()};
      },
      async stop() { running = false; return {status: 'pass', gateway: status()}; },
    },
  };
  let panel = await openPanel(options);
  t.after(async () => {
    await panel.close();
    await readDiagnostics(stateDir);
    fs.rmSync(stateDir, {recursive: true, force: true});
  });
  let session = await sessionFor(panel);
  const post = async (route, body = {}) => (await request(panel.port, {
    method: 'POST', path: '/panel/v1/' + route, headers: writeHeaders(panel, session), body: JSON.stringify(body),
  })).json;
  const auto = (body) => post('gateway/start', {automatic: true, ...body});
  assert.deepEqual((await post('discovery/scan')).data.selected, ['djay']);
  assert.equal((await auto()).data.status, 'skipped');
  signedIn = true;
  assert.equal((await auto()).data.status, 'skipped');
  healthy = true;
  installed = false;
  assert.equal((await auto()).data.status, 'skipped');
  installed = true;
  await post('discovery/scan', {select: ['virtualdj']});
  assert.equal((await auto()).data.status, 'skipped');
  await post('discovery/scan', {select: ['djay']});
  assert.deepEqual((await auto()).data.confirmationDomains, domains);
  assert.equal(starts, 0);
  assert.equal((await auto({consent: domains})).error.code, 'GATEWAY_START_FAILED');
  assert.equal((await auto()).error.code, 'GATEWAY_START_FAILED');
  assert.equal(starts, 1);
  const results = await Promise.all([auto({retry: true}), auto({retry: true})]);
  assert.ok(results.every((r) => r.data.gateway.running));
  assert.equal(starts, 2);
  await post('gateway/stop');
  assert.equal((await auto()).data.status, 'skipped');
  await panel.close();
  panel = await openPanel(options);
  session = await sessionFor(panel);
  await post('discovery/scan');
  external = true;
  assert.equal((await auto()).error.code, 'PORT_IN_USE');
  external = false;
  assert.equal((await auto({retry: true})).data.gateway.running, true);
  assert.equal(starts, 3);
  running = false;
  domains = ['other.example'];
  assert.deepEqual((await auto()).data.confirmationDomains, domains);
  assert.equal(starts, 3);
  const events = await readDiagnostics(stateDir);
  assert.ok(events.some((e) => e.action === 'gateway_auto_start' && e.code === 'PORT_IN_USE'));
  assert.doesNotMatch(JSON.stringify(events), /library\.example|other\.example/);
});

test('运行中新增曲库域名时自动启动会重新确认并刷新网关，且更新自检状态与桌面日志', async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  t.mock.method(os, 'platform', () => 'darwin');
  t.mock.method(os, 'homedir', () => root);
  const desktop = path.join(root, 'Desktop');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(desktop);

  let running = false, starts = 0;
  let plannedDomains = ['api-partners.slot-two.test', 'api.slot-two.test', 'secure.slot-two.test'];
  let activeDomains = [];
  const gwStatus = () => ({
    supported: true,
    needsGateway: plannedDomains.length > 0,
    managedByPanel: running,
    hostsManaged: running,
    running,
    external: false,
    port: 443,
    domains: [...plannedDomains],
    activeDomains: [...activeDomains],
    needsRefresh: running && activeDomains.join(',') !== plannedDomains.join(','),
  });
  const panel = await openPanel({
    stateDir,
    networkPlan: () => ({needsHosts: true, needsCert: true, interceptDomains: [...plannedDomains]}),
    bindings: {
      snapshot: () => ({revision: 1, clients: [{client: 'serato', slots: [{slot: 'one', providerId: 'blue'}, {slot: 'two', providerId: 'blue'}]}]}),
      providers: () => [{id: 'blue'}],
    },
    accounts: {list: () => [{providerId: 'blue', signedIn: true}]},
    integration: {
      inspect: async () => ({
        clients: [{clientId: 'serato', displayName: 'Serato DJ Pro', version: '4,0,10,213', installCount: 1, running: true}],
        certificate: {status: 'pass', systemTrusted: true},
      }),
      health: async () => ({
        checks: [
          {id: 'catalog', status: 'pass'},
          {id: 'entry', status: running ? 'pass' : 'pending'},
          {id: 'certificate', status: 'pass'},
        ],
      }),
    },
    gateway: {
      status: async () => gwStatus(),
      async start({requireTrusted} = {}) {
        assert.equal(requireTrusted, true);
        starts++;
        running = true;
        activeDomains = [...plannedDomains];
        return {status: 'pass', started: true, gateway: gwStatus()};
      },
      async stop() {
        running = false;
        activeDomains = [];
        return {status: 'pass', stopped: true, gateway: gwStatus()};
      },
    },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const post = async (route, body = {}) => (await request(panel.port, {
    method: 'POST', path: '/panel/v1/' + route, headers: writeHeaders(panel, session), body: JSON.stringify(body),
  })).json;

  await post('discovery/scan', {select: ['serato']});
  const ask1 = await post('gateway/start', {automatic: true});
  assert.deepEqual(ask1.data.confirmationDomains, plannedDomains);
  const started1 = await post('gateway/start', {automatic: true, consent: plannedDomains});
  assert.equal(started1.data.gateway.running, true);
  assert.equal(starts, 1);

  // Add slot-one domains while gateway is already running: must NOT short-circuit as already=true
  plannedDomains = ['api-partners.slot-two.test', 'api.slot-two.test', 'api.slot-one.test', 'auth.slot-one.test', 'login.slot-one.test', 'secure.slot-two.test'];
  const ask2 = await post('gateway/start', {automatic: true});
  assert.equal(ask2.data.status, 'skipped');
  assert.deepEqual(ask2.data.confirmationDomains, plannedDomains);
  assert.equal(starts, 1);

  const started2 = await post('gateway/start', {automatic: true, consent: plannedDomains});
  assert.equal(started2.data.gateway.running, true);
  assert.equal(started2.data.gateway.needsRefresh, false);
  assert.deepEqual(started2.data.gateway.activeDomains, plannedDomains);
  assert.equal(starts, 2);

  // Desktop log reflects updated entry=pass, normalized Serato version, and gateway state without leaking domain names
  const exported = await post('diagnostics/desktop');
  assert.equal(exported.ok, true);
  const log = readZipEntries(fs.readFileSync(path.join(desktop, exported.data.fileName)))['summary.txt'];
  assert.match(log, /serato\s+version=4\.0\.10\.213\s+installCount=1\s+running=true/);
  assert.match(log, /检查时间（UTC）\s+\d{4}-\d\d-\d\dT/);
  assert.match(log, /entry\s+pass/);
  assert.match(log, /【当前网关状态】[\s\S]*running=true\s+hostsManaged=true\s+needsRefresh=false\s+activeDomains=6\s+plannedDomains=6/);
  assert.doesNotMatch(log, /slot-one\.test|slot-two\.test/i);
});

test('Windows Serato 安装过滤、Pro/Lite 优先选择与逗号版本号规范化', () => {
  const {isInstallerExecutable, collectWindowsRegistryCandidates} = require('../../src/host/system/installed-clients');
  const {normalizeAppVersion, summarizeClientEntries, extractManagedDomains} = require('../../src/host/system/integration');

  const proExe = 'C:\\Program Files\\Serato\\Serato DJ Pro\\Serato DJ Pro.exe';
  const proQt = 'C:\\Program Files\\Serato\\Serato DJ Pro\\QtWebEngineProcess.exe';
  const liteExe = 'C:\\Program Files\\Serato\\Serato DJ Lite\\Serato DJ Lite.exe';
  const pkgCache = 'C:\\ProgramData\\Package Cache\\{e0b68c96-aaf0-47a6-91fa-e67205e0196b}\\Serato DJ Pro.exe';

  assert.equal(isInstallerExecutable(pkgCache), true);
  assert.equal(isInstallerExecutable('C:\\Custom\\Serato DJ Pro.exe', {bundleCache: 'C:\\Custom\\Serato DJ Pro.exe'}), true);
  assert.equal(isInstallerExecutable('C:\\Custom\\Serato DJ Pro.exe', {uninstall: '"C:\\Custom\\Serato DJ Pro.exe" /uninstall'}), true);
  assert.equal(isInstallerExecutable(proExe), false);

  const regCandidates = collectWindowsRegistryCandidates([
    {name: 'Serato DJ Pro', dir: '', icon: pkgCache, uninstall: `"${pkgCache}" /uninstall`, bundleCache: pkgCache},
    {name: 'Serato DJ Lite Drivers', dir: 'C:\\Program Files\\Serato\\Drivers', icon: ''},
    {name: 'Serato DJ Lite Models', dir: 'C:\\Program Files\\Serato\\Models', icon: ''},
    {name: 'Serato DJ Pro', dir: 'D:\\DJ\\Serato DJ Pro', icon: ''},
  ], ['serato']);
  assert.equal(regCandidates.some(([, file]) => file.includes('Package Cache')), false);
  assert.equal(regCandidates.some(([, file]) => file.includes('Drivers') || file.includes('Models')), false);
  assert.equal(regCandidates.some(([, file]) => file === 'D:\\DJ\\Serato DJ Pro\\Serato DJ Pro.exe'), true);

  assert.equal(normalizeAppVersion('4,0,10,213'), '4.0.10.213');
  assert.equal(normalizeAppVersion('5, 2, 0, 646'), '5.2.0.646');
  assert.equal(normalizeAppVersion('7.2.14.0323'), '7.2.14.0323');

  const versions = {
    [proExe]: '4,0,10,213',
    [liteExe]: '5,2,0,646',
    [pkgCache]: '4.0.10.213',
  };

  // Pro only + Package Cache + QtWebEngineProcess -> installCount=1, unified displayName=Serato DJ
  const proOnly = summarizeClientEntries(
    [{profile: 'serato', file: proExe}, {profile: 'serato', file: proQt}, {profile: 'serato', file: pkgCache}],
    {versions, runningSet: new Set()},
  )[0];
  assert.equal(proOnly.installCount, 1);
  assert.equal(proOnly.installationId, proExe);
  assert.equal(proOnly.displayName, 'Serato DJ');
  assert.equal(proOnly.edition, 'pro');
  assert.equal(proOnly.version, '4.0.10.213');

  // Lite only -> unified displayName=Serato DJ (edition still tracked as lite)
  const liteOnly = summarizeClientEntries(
    [{profile: 'serato', file: liteExe}],
    {versions, runningSet: new Set()},
  )[0];
  assert.equal(liteOnly.installCount, 1);
  assert.equal(liteOnly.displayName, 'Serato DJ');
  assert.equal(liteOnly.edition, 'lite');
  assert.equal(liteOnly.version, '5.2.0.646');

  // Both installed, Pro running -> picks Pro (even though Lite has higher version number 5.2 > 4.0)
  const bothProRunning = summarizeClientEntries(
    [{profile: 'serato', file: proExe}, {profile: 'serato', file: liteExe}],
    {versions, runningSet: new Set([proExe.toLowerCase()])},
  )[0];
  assert.equal(bothProRunning.installCount, 2);
  assert.equal(bothProRunning.installationId, proExe);
  assert.equal(bothProRunning.displayName, 'Serato DJ');
  assert.equal(bothProRunning.edition, 'pro');
  assert.equal(bothProRunning.version, '4.0.10.213');
  assert.equal(bothProRunning.running, true);

  // Both installed, Lite running -> picks Lite while keeping unified displayName=Serato DJ
  const bothLiteRunning = summarizeClientEntries(
    [{profile: 'serato', file: proExe}, {profile: 'serato', file: liteExe}],
    {versions, runningSet: new Set([liteExe.toLowerCase()])},
  )[0];
  assert.equal(bothLiteRunning.installCount, 2);
  assert.equal(bothLiteRunning.installationId, liteExe);
  assert.equal(bothLiteRunning.displayName, 'Serato DJ');
  assert.equal(bothLiteRunning.edition, 'lite');
  assert.equal(bothLiteRunning.version, '5.2.0.646');
  assert.equal(bothLiteRunning.running, true);

  // Both installed, neither running -> deterministic preference for Pro over Lite
  const bothIdle = summarizeClientEntries(
    [{profile: 'serato', file: liteExe}, {profile: 'serato', file: proExe}],
    {versions, runningSet: new Set()},
  )[0];
  assert.equal(bothIdle.installationId, proExe);
  assert.equal(bothIdle.edition, 'pro');
  assert.equal(bothIdle.running, false);

  // Managed domain extraction parses IPv4-only and dual-stack entries cleanly
  const sid = '56df6351-0a9a-4c66-9395-121a74cbb085';
  const marker = [
    sid,
    `127.0.0.1 api.slot-one.test # dj-music-bridge ${sid}`,
    `::1 api.slot-one.test # dj-music-bridge ${sid}`,
    `127.0.0.1 secure.slot-two.test # dj-music-bridge ${sid}`,
  ].join('\n');
  assert.deepEqual(extractManagedDomains(marker, sid), ['api.slot-one.test', 'secure.slot-two.test']);
});

const rollbackHostsFile = path.resolve(__dirname, '../../src/bridge/system/rollback-hosts.js');

test('Windows hosts 写入支持在 IPv6 不可用时仅写 IPv4，并可精确回滚', {
  skip: !fs.existsSync(rollbackHostsFile),
}, async (t) => {
  const {applyWindowsHosts, extractManagedDomains} = require('../../src/host/system/integration');
  const {rollbackContents} = require(rollbackHostsFile);
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const hostsFile = path.join(dir, 'hosts');
  const markerFile = path.join(dir, 'hosts-session.txt');
  const original = '127.0.0.1 localhost\r\n';
  fs.writeFileSync(hostsFile, original);

  const session = await applyWindowsHosts(hostsFile, markerFile, ['api.slot-one.test', 'secure.slot-two.test'], {includeIpv6: false});
  const written = fs.readFileSync(hostsFile, 'utf8');
  assert.ok(written.includes(`127.0.0.1 api.slot-one.test # dj-music-bridge ${session}`));
  assert.equal(written.includes('::1 api.slot-one.test'), false);
  assert.deepEqual(extractManagedDomains(fs.readFileSync(markerFile, 'utf8'), session), ['api.slot-one.test', 'secure.slot-two.test']);

  const rolled = rollbackContents(fs.readFileSync(hostsFile), fs.readFileSync(markerFile));
  assert.equal(rolled.removed, 2);
  assert.equal(rolled.contents.toString('utf8'), original);

  // Original file without trailing newline restores byte-for-byte, and preserves lines added after our block
  const noEolOriginal = Buffer.from('\ufeff# 测试\r\n127.0.0.1 localhost', 'utf8');
  fs.writeFileSync(hostsFile, noEolOriginal);
  await applyWindowsHosts(hostsFile, markerFile, ['api.slot-one.test'], {includeIpv6: false});
  const rolledNoEol = rollbackContents(fs.readFileSync(hostsFile), fs.readFileSync(markerFile));
  assert.equal(rolledNoEol.removed, 1);
  assert.deepEqual(rolledNoEol.contents, noEolOriginal);
  // Idempotent second rollback keeps bytes intact
  assert.deepEqual(rollbackContents(rolledNoEol.contents, fs.readFileSync(markerFile)), {removed: 0, contents: noEolOriginal});
  // If user appended a line after our block during the session, keep separator between original last line and user line
  const withUserTail = Buffer.concat([fs.readFileSync(hostsFile), Buffer.from('127.0.0.1 user.local\r\n', 'utf8')]);
  const rolledWithTail = rollbackContents(withUserTail, fs.readFileSync(markerFile));
  assert.equal(rolledWithTail.removed, 1);
  assert.deepEqual(rolledWithTail.contents, Buffer.from('\ufeff# 测试\r\n127.0.0.1 localhost\r\n127.0.0.1 user.local\r\n', 'utf8'));
});

test('旧版本部署检测提示重置，支持一键重置重新部署，且关闭时向 SSE 推送 shutdown 事件', async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const stateDir = path.join(dir, 'state');
  let redeployed = false, resetCalls = 0, installCalls = 0, gatewayStarts = 0;

  const panel = await openPanel({
    stateDir,
    networkPlan: () => ({needsHosts: true, needsCert: true, interceptDomains: ['api.slot-one.test']}),
    bindings: {
      snapshot: () => ({revision: 1, clients: [{client: 'serato', slots: [{slot: 'one', providerId: 'blue'}]}]}),
      providers: () => [{id: 'blue'}],
    },
    accounts: {list: () => [{providerId: 'blue', signedIn: true, profiles: [{id: 'p1', active: true, signedIn: true}]}]},
    integration: {
      deploymentVersion: 2,
      inspect: async () => ({
        clients: [{clientId: 'serato', displayName: 'Serato DJ Pro', version: '4.0.10.213', installCount: 1, running: false}],
        certificate: {status: 'pass', filesPresent: true, systemTrusted: true},
      }),
      checkDeployment: async () => ({
        version: 2,
        hasExistingCert: true,
        needsRedeploy: !redeployed,
        reasons: redeployed ? [] : ['缺少本地证书吊销列表（ca.crl）'],
      }),
      resetDeployment: async () => { resetCalls += 1; return {ok: true}; },
      installCert: async () => { installCalls += 1; redeployed = true; return {status: 'pass', filesPresent: true, systemTrusted: true}; },
      health: async () => ({checks: [{id: 'catalog', status: 'pass'}, {id: 'entry', status: 'pass'}, {id: 'certificate', status: 'pass'}]}),
    },
    gateway: {
      status: async () => ({supported: true, running: gatewayStarts > 0, managedByPanel: gatewayStarts > 0, hostsManaged: gatewayStarts > 0, needsGateway: true, domains: ['api.slot-one.test'], activeDomains: gatewayStarts > 0 ? ['api.slot-one.test'] : []}),
      start: async () => { gatewayStarts += 1; return {status: 'pass', gateway: {running: true, managedByPanel: true, hostsManaged: true, domains: ['api.slot-one.test'], activeDomains: ['api.slot-one.test']}}; },
      stop: async () => ({status: 'pass', gateway: {running: false}}),
    },
  });
  t.after(() => panel.close());

  const session = await sessionFor(panel);
  const boot = await request(panel.port, {method: 'GET', path: '/panel/v1/bootstrap', headers: {host: '127.0.0.1:' + panel.port, cookie: session.cookie}});
  assert.equal(boot.json.data.upgradeNotice.required, true);
  assert.match(boot.json.data.upgradeNotice.reasons[0], /ca\.crl/);

  await request(panel.port, {method: 'POST', path: '/panel/v1/discovery/scan', headers: writeHeaders(panel, session), body: '{}'});
  const red = await request(panel.port, {method: 'POST', path: '/panel/v1/maintenance/redeploy', headers: writeHeaders(panel, session), body: '{}'});
  assert.equal(red.status, 200);
  assert.equal(resetCalls, 1);
  assert.equal(installCalls, 1);
  assert.equal(gatewayStarts, 1);
  assert.equal(red.json.data.upgradeNotice.required, false);

  // SSE stream receives explicit shutdown event before panel closes
  const sseText = await new Promise((resolve, reject) => {
    let data = '';
    const req = http.get({host: '127.0.0.1', port: panel.port, path: '/panel/v1/events', headers: {host: '127.0.0.1:' + panel.port, cookie: session.cookie}}, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
        if (data.includes('"kind":"shutdown"')) { req.destroy(); resolve(data); }
      });
      res.on('end', () => resolve(data));
      setImmediate(() => panel.notifyShutdown('shutdown'));
    });
    req.on('error', (err) => { if (data.includes('"kind":"shutdown"')) resolve(data); else reject(err); });
  });
  assert.match(sseText, /"kind":"shutdown"/);
});

test('面板还原并退出时完整刷出 restore 与 shutdown SSE 事件，不因 closeAllConnections 丢包', async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const recovery = createRecoveryEngine({stateDir: path.join(dir, 'state'), mode: 'managed'});
  let panel;
  panel = await openPanel({
    stateDir: path.join(dir, 'state'),
    recovery,
    onShutdown: async (reason) => {
      await panel.notifyShutdown(reason);
      await panel.close();
    },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);

  const ssePromise = new Promise((resolve, reject) => {
    let data = '';
    const req = http.get({
      host: '127.0.0.1',
      port: panel.port,
      path: '/panel/v1/events',
      headers: {host: '127.0.0.1:' + panel.port, cookie: session.cookie},
    }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve(data));
      res.on('error', (err) => { if (data.includes('"kind":"shutdown"')) resolve(data); else reject(err); });
      // Trigger restore+shutdown once SSE headers are received
      setImmediate(() => {
        request(panel.port, {
          method: 'POST',
          path: '/panel/v1/recovery/restore',
          headers: writeHeaders(panel, session),
          body: '{}',
        }).catch(reject);
      });
    });
    req.on('error', (err) => { if (data.includes('"kind":"shutdown"')) resolve(data); else reject(err); });
  });

  const sseText = await ssePromise;
  assert.match(sseText, /"kind":"restore"/);
  assert.match(sseText, /"kind":"shutdown"/);
  assert.match(sseText, /"reason":"restore"/);
});

test('插件版本号与发布日期在列表、上传、桌面日志和一键同步曲库接口中完整展示', async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  t.mock.method(os, 'platform', () => 'darwin');
  t.mock.method(os, 'homedir', () => dir);
  const desktop = path.join(dir, 'Desktop');
  const pluginsDir = path.join(dir, 'plugins');
  fs.mkdirSync(desktop, {recursive: true});
  fs.mkdirSync(pluginsDir, {recursive: true});
  // Pre-install one legacy plugin without version/releaseDate
  fs.writeFileSync(path.join(pluginsDir, 'legacy.js'),
    'module.exports = {name: "legacy", displayName: "旧版曲库", createProvider() { return {searchTracks() { return {items: [], total: 0}; }}; }};');

  let syncCalls = 0;
  const panel = await openPanel({
    stateDir: path.join(dir, 'state'),
    pluginsDir,
    onSyncCatalog: async () => { syncCalls += 1; return {at: '2026-12-22T00:00:00.000Z'}; },
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const headers = writeHeaders(panel, session);

  // Install a versioned plugin with releaseDate
  const upload = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/plugins/install',
    headers,
    body: JSON.stringify({
      files: [{
        fileName: 'amber.js',
        content: [
          'const VERSION = "1.2.3";',
          'const RELEASE_DATE = "2026-12-22";',
          'module.exports = {name: "amber", version: VERSION, releaseDate: RELEASE_DATE, displayName: "琥珀曲库", createProvider() { return {searchTracks() { return {items: [], total: 0}; }}; }};',
        ].join('\n'),
      }],
    }),
  });
  assert.equal(upload.status, 200);
  assert.equal(upload.json.data.installed[0].version, '1.2.3');
  assert.equal(upload.json.data.installed[0].releaseDate, '2026-12-22');

  const bindings = await request(panel.port, {path: '/panel/v1/bindings', headers: {cookie: session.cookie}});
  const amber = bindings.json.data.installedPlugins.find((p) => p.id === 'amber');
  const legacy = bindings.json.data.installedPlugins.find((p) => p.id === 'legacy');
  assert.equal(amber.version, '1.2.3');
  assert.equal(amber.releaseDate, '2026-12-22');
  assert.equal(legacy.version, null);
  assert.equal(legacy.releaseDate, null);

  // One-click catalog sync and catalog cache clear both trigger onSyncCatalog
  const synced = await request(panel.port, {method: 'POST', path: '/panel/v1/catalog/sync', headers, body: '{}'});
  assert.equal(synced.status, 200);
  assert.equal(synced.json.data.synced, true);
  assert.equal(syncCalls, 1);

  const cleared = await request(panel.port, {method: 'POST', path: '/panel/v1/cache/clear', headers, body: JSON.stringify({scope: 'catalog'})});
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.data.catalogSynced, true);
  assert.equal(syncCalls, 2);

  // Desktop log includes sanitized plugin versions section
  const exported = await request(panel.port, {method: 'POST', path: '/panel/v1/diagnostics/desktop', headers, body: '{}'});
  assert.equal(exported.status, 200);
  const log = readZipEntries(fs.readFileSync(path.join(desktop, exported.json.data.fileName)))['summary.txt'];
  assert.match(log, /【已安装曲库插件】/);
  assert.match(log, /amber\s+version=1\.2\.3\s+releaseDate=2026-12-22/);
  assert.match(log, /legacy\s+version=未标注\s+releaseDate=未知/);
  assert.match(log, /action=catalog_sync\s+status=pass/);
});

test('面板提供 3D 转盘 logo.png，并支持歌单排序、置顶与不置顶单条微调持久化和跨进程热重载', async (t) => {
  const {createPlaylistOrderStore, applyPlaylistOrder} = require('../../src/host/catalog/playlist-order');
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const orderFile = path.join(dir, 'shared', 'playlist-order.json');
  const storeA = createPlaylistOrderStore(orderFile);
  const storeB = createPlaylistOrderStore(orderFile);
  const sample = [
    {id: 'p1', title: 'Zulu Set', trackCount: 5, createdAt: '2024-01-01T00:00:00.000Z', owned: true},
    {id: 'p2', title: 'Alpha Warmup', trackCount: 30, createdAt: '2026-06-01T00:00:00.000Z', owned: true},
    {id: 'p3', title: 'House Peak', trackCount: 18, createdAt: '2025-03-10T00:00:00.000Z', owned: true},
    {id: 'p4', title: 'Closing Chill', trackCount: 10, createdAt: '2025-11-20T00:00:00.000Z', owned: true},
  ];
  const panel = await openPanel({
    stateDir: path.join(dir, 'state'),
    playlistOrder: storeA,
    bindings: {
      snapshot: () => ({revision: 1, clients: []}),
      providers: () => [{id: 'amber', displayName: '琥珀曲库'}],
    },
    onListPlaylists: async (providerId) => ({signedIn: providerId === 'amber', items: sample}),
  });
  t.after(() => panel.close());
  const session = await sessionFor(panel);
  const headers = writeHeaders(panel, session);

  // 1) /logo.png serves PNG bytes
  const logoRes = await fetch('http://127.0.0.1:' + panel.port + '/logo.png');
  assert.equal(logoRes.status, 200);
  assert.equal(logoRes.headers.get('content-type'), 'image/png');
  const logoBuf = Buffer.from(await logoRes.arrayBuffer());
  assert.deepEqual([...logoBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  // 2) Initial order keeps platform original order ("收到什么排什么")
  const init = await request(panel.port, {path: '/panel/v1/playlists/order?provider=amber', headers: {cookie: session.cookie}});
  assert.equal(init.status, 200);
  assert.deepEqual(init.json.data.items.map((x) => x.id), ['p1', 'p2', 'p3', 'p4']);

  // 3) Save pinned + name_asc + non-pinned custom move (move p1 before p3 while keeping rest sorted)
  const saved = await request(panel.port, {
    method: 'PUT',
    path: '/panel/v1/playlists/order/amber',
    headers,
    body: JSON.stringify({mode: 'name_asc', pinnedIds: ['p4'], moves: [{id: 'p1', beforeId: 'p3'}]}),
  });
  assert.equal(saved.status, 200);

  const after = await request(panel.port, {path: '/panel/v1/playlists/order?provider=amber', headers: {cookie: session.cookie}});
  // Pinned p4 first; non-pinned name_asc is [p2 (Alpha), p3 (House), p1 (Zulu)] -> move p1 before p3 -> [p2, p1, p3]
  assert.deepEqual(after.json.data.items.map((x) => x.id), ['p4', 'p2', 'p1', 'p3']);
  assert.equal(after.json.data.items[0].pinned, true);
  assert.equal(after.json.data.items[2].moved, true);

  // 4) Independent second process store hot-reloads file automatically and applies identically to uuid shapes
  const uuidShapes = sample.map((x) => ({uuid: 'pl_amber:' + x.id, title: x.title, numberOfTracks: x.trackCount, createdAt: x.createdAt}));
  assert.deepEqual(storeB.apply('amber', uuidShapes).map((x) => x.uuid), ['pl_amber:p4', 'pl_amber:p2', 'pl_amber:p1', 'pl_amber:p3']);

  // 5) created_desc sort puts newest first with missing dates at the bottom
  const byCreated = applyPlaylistOrder([...sample, {id: 'p5', title: 'No Date'}], {mode: 'created_desc', pinnedIds: [], moves: []});
  assert.deepEqual(byCreated.map((x) => x.id), ['p2', 'p4', 'p3', 'p1', 'p5']);
});

const launcherIconFile = path.resolve(__dirname, '../../native/launcher/icon.js');

test('纯 Node Windows .syso 资源编译器生成无负节号 COFF，包含图标与 VersionInfo', {
  skip: !fs.existsSync(launcherIconFile),
}, () => {
  const {buildIcoBuffer} = require(launcherIconFile);
  const {buildCoffSysoBuffer} = require('../../native/launcher/winres');
  const icoBuffer = buildIcoBuffer();
  for (const [arch, machine, relocType] of [['amd64', 0x8664, 0x0003], ['arm64', 0xaa64, 0x0002]]) {
    const syso = buildCoffSysoBuffer({icoBuffer, arch, versionInfo: {version: '1.2.3'}});
    assert.equal(syso.readUInt16LE(0), machine);
    assert.equal(syso.readUInt16LE(2), 1); // 1 section (.rsrc)
    const symOffset = syso.readUInt32LE(8);
    const symCount = syso.readUInt32LE(12);
    assert.equal(symCount, 1);
    assert.equal(syso.readInt16LE(symOffset + 12), 1); // positive SectionNumber, never < 0
    assert.equal(syso.subarray(20, 25).toString('ascii'), '.rsrc');
    const relocOffset = syso.readUInt32LE(20 + 24);
    const relocCount = syso.readUInt16LE(20 + 32);
    assert.equal(relocCount, 6);
    assert.equal(syso.readUInt16LE(relocOffset + 8), relocType);
    assert.ok(syso.includes(Buffer.from('VS_VERSION_INFO\0', 'utf16le')));
    assert.ok(syso.includes(Buffer.from('1.2.3\0', 'utf16le')));
    assert.ok(syso.includes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));
  }
});

test('跳过代理提示后仍然全程播放 3D 螺旋盘片开屏加载动画并平滑退出', () => {
  const pubDir = path.join(__dirname, '../../src/host/panel/public');
  const appJs = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(pubDir, 'style.css'), 'utf8');
  assert.match(appJs, /openWelcomeSplash\(/);
  assert.match(appJs, /closeWelcomeSplash\(\{minDurationMs:\s*1800\}\)/);
  // 即使 boot.showProxyNotice 为 false，也不会跳过 openWelcomeSplash，而是保持开屏直到 sync 完成
  const mainBody = appJs.slice(appJs.indexOf('async function main()'));
  assert.ok(mainBody.indexOf('openWelcomeSplash(') < mainBody.indexOf('/panel/v1/bootstrap'));
  assert.ok(mainBody.indexOf('await sync(') < mainBody.indexOf('closeWelcomeSplash({minDurationMs: 1800})'));
  assert.match(css, /#welcome\.welcome-exit/);
  assert.match(css, /#welcome\[open\]\s*~\s*#activity/);
  assert.match(css, /deck-helix-orbit/);
  assert.doesNotMatch(css, /animation:\s*none\s*!important/);
  assert.doesNotMatch(appJs, /prefers-reduced-motion/);
});
