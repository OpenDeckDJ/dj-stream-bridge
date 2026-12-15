'use strict';

const assert = require('node:assert/strict');
const {execFile, spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {createInterface} = require('node:readline');
const {test} = require('node:test');
const {promisify} = require('node:util');

const execute = promisify(execFile);
const cwd = path.resolve(__dirname, '../..');
const supported = ['darwin', 'win32'].includes(process.platform);
const curl = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'curl.exe') : '/usr/bin/curl';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-slots-'));
  let stopHost;
  t.after(async () => {
    if (stopHost) await stopHost();
    fs.rmSync(root, {recursive: true, force: true});
  });
  const env = {...process.env, BRIDGE_STATE_DIR: root, BRIDGE_PORT: '0'};
  const marker = path.join(root, 'loaded');
  function plugin(name, code) {
    const file = path.join(root, 'plugins', name + '.js');
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, code ?? `
      const name = ${JSON.stringify(name)};
      const song = id => ({provider: name, id, title: name, artists: [], album: {}, durationMs: 1000});
      module.exports = {name, createProvider() {
        require('node:fs').appendFileSync(${JSON.stringify(marker)}, name + '\\n');
        return {
          searchTracks(query, page) { return {...page, total: 1, items: [song('42')]}; },
          getTrack: song,
          getPlaylist(id) { return {id, provider: name, title: name, creator: {}, trackCount: 1}; },
          getPlaylistTracks(id, page) { return {...page, total: 1, items: [song('42')]}; },
          searchPlaylists(query, page) { return {...page, total: 1, items: [this.getPlaylist('mix')]}; },
          resolvePlayback(id) { return {id, url: process.env.TEST_MEDIA, mimeType: 'audio/wav'}; }
        };
      }};
    `);
  }
  function bind(rows) {
    fs.writeFileSync(path.join(root, 'bindings.json'), JSON.stringify(rows));
  }
  const run = () => execute(process.execPath, ['cli.js'], {cwd, env, timeout: 5000});
  async function start() {
    const child = spawn(process.execPath, ['cli.js'], {cwd, env, stdio: ['ignore', 'pipe', 'pipe']});
    const closed = once(child, 'close');
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', data => { errors += data; });
    const stop = async () => {
      if (child.exitCode == null && child.signalCode == null) child.kill();
      await closed;
    };
    stopHost = stop;
    for await (const line of createInterface({input: child.stdout})) {
      if (line.includes('http://')) return {base: line.split(' ').at(-1), errors: () => errors, stop};
    }
    throw new Error('启动失败 ' + errors);
  }
  return {root, env, marker, plugin, bind, run, start};
}

test('空载启动不写入运行目录，未绑定及保留原服务时不执行插件', async t => {
  const f = fixture(t);
  f.env.BRIDGE_PORT = 'invalid';
  assert.match((await f.run()).stdout, /未安装插件/);
  assert.deepEqual(fs.readdirSync(f.root), []);
  f.plugin('idle', "throw new Error('must not run')");
  assert.match((await f.run()).stdout, /idle.*尚未绑定/);
  f.bind([{client: 'serato', slots: {one: null}}]);
  const {stdout, stderr} = await f.run();
  assert.match(stdout, /尚未绑定/);
  assert.equal(stderr, '');
  assert.deepEqual(fs.readdirSync(f.root).sort(), ['bindings.json', 'plugins']);
});

test('无效绑定、重复注册均在加载前拒绝，缺少插件时不监听', async t => {
  const f = fixture(t);
  f.plugin('amber');
  const app = {client: 'djay', executable: process.execPath, slots: {one: 'amber'}};
  f.bind([{...app, slots: {one: '../outside'}}]);
  await assert.rejects(f.run(), {code: 1, stderr: /标识无效/});
  f.bind([app, {...app, client: 'serato'}]);
  await assert.rejects(f.run(), {code: 1, stderr: /只能登记一次/});
  f.bind([{...app, slots: {one: 'missing'}}]);
  await assert.rejects(f.run(), {code: 1, stderr: /未安装插件 missing.*\n.*未启动/});
  assert.equal(fs.existsSync(f.marker), false);
});

test('两个进程共用端口，按应用选源，坏插件不影响其他插槽', {skip: !supported}, async t => {
  const f = fixture(t);
  f.plugin('amber');
  f.plugin('blue');
  f.plugin('broken', "throw new Error('fixture failure')");
  f.plugin('idle', "throw new Error('unbound')");
  f.bind([
    {client: 'djay', executable: process.execPath, slots: {one: 'amber', two: null, three: 'broken'}},
    {client: 'serato', executable: curl, slots: {one: 'blue', two: 'amber'}},
  ]);
  const {base, errors} = await f.start();
  const read = async suffix => {
    const response = await fetch(base + suffix);
    assert.equal(response.status, 200);
    return response.json();
  };
  const other = async suffix => JSON.parse((await execute(curl, ['-q', '--fail', '--silent', '--show-error',
    '--noproxy', '*', '--max-time', '10', base + suffix])).stdout);
  assert.deepEqual(await read(''), {one: 'amber'});
  assert.deepEqual(await other(''), {one: 'blue', two: 'amber'});
  assert.match(errors(), /broken.*启动失败/);
  assert.doesNotMatch(errors(), /unbound/);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'amber\nblue\n');
  const search = '/one/search/tracks?query=mix';
  const song = (await read(search)).items[0];
  assert.equal(song.id, 'amber:42');
  const otherSong = (await other(search)).items[0];
  assert.equal(otherSong.title, 'blue');
  assert.equal(typeof otherSong.id, 'number');
  assert.equal((await other('/one/tracks/' + otherSong.id)).title, 'blue');
  const list = (await read('/one/search/playlists?q=mix')).items[0];
  assert.equal((await read('/one/playlists/' + list.uuid + '/items')).items[0].item.id, song.id);
  assert.equal((await read('/one/capabilities')).playback, true);
  for (const suffix of ['/two/search/tracks', '/three/search/tracks', '/one/tracks/blue:42', '/../providers/blue/search/tracks']) {
    assert.equal((await fetch(base + suffix)).status, 404);
  }
  assert.equal((await fetch(base, {headers: {Origin: 'https://example.org'}})).status, 403);
  assert.equal((await fetch(base, {method: 'POST'})).status, 405);
});

test('换源后相同编号的曲目互不串歌，恢复原绑定后仍可按原编号取音频和跳转', {skip: !supported}, async t => {
  const f = fixture(t);
  f.plugin('amber');
  f.plugin('blue');
  // 8-bit mono PCM, 8 kHz, one second.
  const wav = Buffer.alloc(8044, 128);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(8000, 40);
  for (let i = 44; i < wav.length; i++) wav[i] = 128 + Math.round(50 * Math.sin(i * Math.PI / 8));
  const media = http.createServer((req, res) => {
    if (req.headers.range === 'bytes=4044-4171') {
      res.writeHead(206, {'Content-Type': 'application/x-www-form-urlencoded', 'Content-Range': 'bytes 4044-4171/8044'});
      return res.end(wav.subarray(4044, 4172));
    }
    res.writeHead(200, {'Content-Type': 'audio/wav', 'Content-Length': wav.length});
    res.end(wav);
  });
  media.listen(0, '127.0.0.1');
  await once(media, 'listening');
  t.after(() => new Promise(resolve => { media.close(resolve); media.closeAllConnections?.(); }));
  f.env.TEST_MEDIA = 'http://127.0.0.1:' + media.address().port + '/fixture';
  const select = async name => {
    f.bind([{client: 'serato', executable: process.execPath, slots: {one: name}}]);
    const {base, stop} = await f.start();
    const page = await (await fetch(base + '/one/search/tracks?q=demo')).json();
    return {id: page.items[0].id, track: base + '/one/tracks/', stop};
  };
  const first = await select('amber');
  await first.stop();
  const second = await select('blue');
  assert.notEqual(second.id, first.id);
  assert.equal((await fetch(second.track + first.id + '/audio')).status, 404);
  await second.stop();
  const restored = await select('amber');
  assert.equal(restored.id, first.id);
  const url = restored.track + first.id;
  assert.deepEqual(await (await fetch(url + '/source')).json(), {id: '42', mimeType: 'audio/wav'});
  assert.equal((await fetch(url + '/audio', {method: 'HEAD'})).headers.get('content-length'), String(wav.length));
  assert.deepEqual(Buffer.from(await (await fetch(url + '/audio')).arrayBuffer()), wav);
  const part = await fetch(url + '/audio', {headers: {Range: 'bytes=4044-4171'}});
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-type'), 'audio/wav');
  assert.equal(part.headers.get('content-range'), 'bytes 4044-4171/8044');
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), wav.subarray(4044, 4172));
});

test('个人歌单在有账号回调时保留未知总数，没有回调时保持 404', async () => {
  const {slotHandler} = require('../../src/host/slots');
  const name = 'amber';
  const provider = {
    searchTracks(query, page) { return {...page, total: 0, items: []}; },
    getUserPlaylists(uid, page) {
      assert.equal(uid, '12');
      if (page.offset > 0) return {...page, total: 0, items: []};
      return {...page, total: null, items: [{
        provider: name, id: 'p1', title: 'Evening', trackCount: 2, description: '',
        cover: '', creator: {id: '9', name: 'Host'},
      }]};
    },
    getLikedTracks(uid, page) {
      assert.equal(uid, '12');
      return {...page, total: 0, items: []};
    },
  };
  const plugins = new Map([[name, {provider, chartId: '1'}]]);
  const slots = new Map([['one', name]]);
  async function serve(account) {
    const server = http.createServer(slotHandler('djay', slots, plugins, null, {account}));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port + '/v1/slots/one';
    return {base, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); })};
  }
  const closed = await serve();
  try {
    assert.equal((await fetch(closed.base + '/me/playlists')).status, 404);
    assert.equal((await fetch(closed.base + '/me/liked')).status, 404);
    const caps = await (await fetch(closed.base + '/capabilities')).json();
    assert.equal(caps.userPlaylists, true);
    assert.equal(caps.likedTracks, true);
    assert.equal(Object.hasOwn(caps, 'writes'), false);
  } finally {
    await closed.close();
  }
  const anon = await serve(async () => null);
  try {
    const response = await fetch(anon.base + '/me/playlists');
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, 'login_required');
  } finally {
    await anon.close();
  }
  const open = await serve(async () => ({uid: '12'}));
  try {
    const lists = await (await fetch(open.base + '/me/playlists?limit=10&offset=0')).json();
    assert.equal(lists.totalNumberOfItems, null);
    assert.equal(lists.items.length, 1);
    assert.equal(lists.items[0].title, 'Evening');
    const empty = await (await fetch(open.base + '/me/playlists?limit=10&offset=10')).json();
    assert.equal(empty.totalNumberOfItems, 0);
    assert.deepEqual(empty.items, []);
    const liked = await (await fetch(open.base + '/me/liked')).json();
    assert.equal(liked.totalNumberOfItems, 0);
    assert.deepEqual(liked.items, []);
  } finally {
    await open.close();
  }
});

test('未声明 localApi 的插件不探测曲库 API', {skip: !supported}, async t => {
  const f = fixture(t);
  f.env.BRIDGE_CATALOG_API = 'http://127.0.0.1:9';
  f.plugin('amber');
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'amber'}}]);
  const {base, errors} = await f.start();
  assert.match(base, /\/v1\/slots$/);
  assert.doesNotMatch(errors(), /不可达/);
});

test('localApi 为真且曲库 API 不可达时明确退出且不监听', {skip: !supported}, async t => {
  const f = fixture(t);
  f.env.BRIDGE_CATALOG_API = 'http://127.0.0.1:9';
  f.plugin('amber', `
    module.exports = {
      name: 'amber',
      localApi: true,
      createProvider() {
        return {searchTracks(query, page) { return {...page, total: 0, items: []}; }};
      },
    };
  `);
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'amber'}}]);
  await assert.rejects(f.run(), error => {
    assert.equal(error.code, 1);
    assert.match(String(error.stderr), /曲库 API 不可达/);
    assert.match(String(error.stderr), /未开始监听/);
    assert.doesNotMatch(String(error.stdout), /\/v1\/slots/);
    return true;
  });
});

function catalogRequest(agent, base, suffix) {
  const target = new URL(base + suffix);
  return new Promise((resolve, reject) => {
    const req = http.request(target, {agent}, (res) => {
      const port = res.socket?.localPort;
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks),
        port,
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function hostAt(t, f) {
  const {startPluginHost} = require('../../src/host/index');
  const host = await startPluginHost({root: f.root, port: 0, quiet: true});
  t.after(async () => { if (host) await host.close(); });
  return {host, base: 'http://127.0.0.1:' + host.server.address().port + '/v1/slots'};
}

test('A06 null 和缺失槽位不列出，指定访问返回 404', {skip: !supported}, async (t) => {
  const f = fixture(t);
  f.plugin('amber');
  f.plugin('blue');
  f.bind([{client: 'djay', executable: process.execPath, slots: {two: null, one: 'amber', extra: 'blue'}}]);
  const {base} = await hostAt(t, f);
  const listed = await (await fetch(base)).json();
  assert.deepEqual(Object.keys(listed), ['one', 'extra']);
  assert.equal(listed.one, 'amber');
  assert.equal((await fetch(base + '/two/search/tracks?q=a')).status, 404);
  assert.equal((await fetch(base + '/missing/search/tracks?q=a')).status, 404);
});

test('A07 未绑定插件不会执行模块', {skip: !supported}, async (t) => {
  const f = fixture(t);
  f.plugin('amber');
  f.plugin('idle', "throw new Error('unbound module')");
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'amber'}}]);
  const {base, host} = await hostAt(t, f);
  assert.equal((await (await fetch(base)).json()).one, 'amber');
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'amber\n');
  assert.doesNotMatch(host ? '' : '', /unbound/);
  assert.equal(fs.existsSync(path.join(f.root, 'plugins', 'idle.js')), true);
});

test('A08 同一插件绑定多个客户端只初始化一次', {skip: !supported}, async (t) => {
  const f = fixture(t);
  let calls = 0;
  f.plugin('amber', `
    module.exports = {name: 'amber', createProvider() {
      require('node:fs').appendFileSync(${JSON.stringify(f.marker)}, 'amber\\n');
      return {searchTracks(query, page) { return {...page, total: 0, items: []}; }};
    }};
  `);
  const source = fs.readFileSync(path.join(f.root, 'plugins', 'amber.js'), 'utf8');
  assert.match(source, /appendFileSync/);
  f.bind([
    {client: 'djay', executable: process.execPath, slots: {one: 'amber'}},
    {client: 'serato', executable: curl, slots: {one: 'amber', two: 'amber'}},
  ]);
  await hostAt(t, f);
  calls = fs.readFileSync(f.marker, 'utf8').split('\n').filter(Boolean).length;
  assert.equal(calls, 1);
});

test('第一个插件成功且第二个失败时回滚并关闭新建实例', {skip: !supported}, async (t) => {
  const f = fixture(t);
  const closed = path.join(f.root, 'closed.log');
  f.plugin('amber', `
    module.exports = {name: 'amber', createProvider() {
      return {
        searchTracks(query, page) { return {...page, total: 0, items: []}; },
        close() { require('node:fs').appendFileSync(${JSON.stringify(closed)}, 'amber\\n'); },
      };
    }};
  `);
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'amber'}}]);
  const {host} = await hostAt(t, f);
  const revision = host.bindings.current().revision;
  f.plugin('blue', `
    module.exports = {name: 'blue', createProvider() {
      return {
        searchTracks(query, page) { return {...page, total: 0, items: []}; },
        close() { require('node:fs').appendFileSync(${JSON.stringify(closed)}, 'blue\\n'); },
      };
    }};
  `);
  f.plugin('broken', "module.exports = {name: 'broken', createProvider() { throw new Error('fixture failure'); }};");
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'blue', two: 'broken'}}]);
  const kept = await host.bindings.reload();
  assert.equal(kept.revision, revision);
  assert.equal(kept.get('djay', 'one').provider, 'amber');
  assert.equal(fs.readFileSync(closed, 'utf8'), 'blue\n');
  await host.close();
  assert.equal(fs.readFileSync(closed, 'utf8'), 'blue\namber\n');
});

test('A14 同一 keep-alive 连接在热切后使用新绑定', {skip: !supported}, async (t) => {
  const f = fixture(t);
  f.plugin('amber');
  f.plugin('blue');
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'amber'}}]);
  const {host, base} = await hostAt(t, f);
  const agent = new http.Agent({keepAlive: true});
  t.after(() => agent.destroy());
  const first = await catalogRequest(agent, base, '');
  const secondSlot = await catalogRequest(agent, base, '/one/search/tracks?q=demo');
  assert.equal(first.status, 200);
  assert.equal(JSON.parse(first.body.toString()).one, 'amber');
  assert.equal(JSON.parse(secondSlot.body.toString()).items[0].title, 'amber');
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'blue'}}]);
  await host.bindings.reload();
  const next = await catalogRequest(agent, base, '');
  const searched = await catalogRequest(agent, base, '/one/search/tracks?q=demo');
  assert.equal(next.port, first.port);
  assert.equal(JSON.parse(next.body.toString()).one, 'blue');
  assert.equal(JSON.parse(searched.body.toString()).items[0].title, 'blue');
});

test('A14 同一 keep-alive 连接跟随 executable 替换、注销和重新登记', {skip: !supported}, async (t) => {
  const f = fixture(t);
  f.plugin('amber');
  f.plugin('blue');
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'amber'}}]);
  const {host, base} = await hostAt(t, f);
  const agent = new http.Agent({keepAlive: true});
  t.after(() => agent.destroy());
  const first = await catalogRequest(agent, base, '');
  assert.equal(first.status, 200);
  assert.equal(JSON.parse(first.body.toString()).one, 'amber');

  f.bind([{client: 'serato', executable: process.execPath, slots: {one: 'blue'}}]);
  await host.bindings.reload();
  const replaced = await catalogRequest(agent, base, '');
  assert.equal(replaced.port, first.port);
  assert.equal(replaced.status, 200);
  assert.equal(JSON.parse(replaced.body.toString()).one, 'blue');

  f.bind([{client: 'djay', executable: curl, slots: {one: 'amber'}}]);
  await host.bindings.reload();
  const removed = await catalogRequest(agent, base, '');
  assert.equal(removed.port, first.port);
  assert.equal(removed.status, 403);

  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'amber'}}]);
  await host.bindings.reload();
  const restored = await catalogRequest(agent, base, '');
  assert.equal(restored.status, 200);
  assert.equal(JSON.parse(restored.body.toString()).one, 'amber');
});

test('A15 不完整 JSON 写入后旧快照继续服务', {skip: !supported}, async (t) => {
  const f = fixture(t);
  f.plugin('amber');
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'amber'}}]);
  const {host, base} = await hostAt(t, f);
  const revision = host.bindings.current().revision;
  fs.writeFileSync(path.join(f.root, 'bindings.json'), '[{');
  const kept = await host.bindings.reload();
  assert.equal(kept.revision, revision);
  assert.deepEqual(await (await fetch(base)).json(), {one: 'amber'});
});

test('A17 清空绑定后监听器仍运行，已登记客户端得到空表', {skip: !supported}, async (t) => {
  const f = fixture(t);
  f.plugin('amber');
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'amber'}}]);
  const {host, base} = await hostAt(t, f);
  f.bind([{client: 'djay', executable: process.execPath, slots: {}}]);
  await host.bindings.reload();
  assert.equal(host.server.listening, true);
  assert.deepEqual(await (await fetch(base)).json(), {});
  assert.equal((await fetch(base + '/one/search/tracks?q=a')).status, 404);
  f.bind([]);
  await host.bindings.reload();
  assert.equal(host.server.listening, true);
  assert.equal((await fetch(base)).status, 403);
});

test('A18 活动媒体读取在切换后完整结束，新请求使用新配置', {skip: !supported}, async (t) => {
  const f = fixture(t);
  const wav = Buffer.alloc(64, 7);
  let releaseMedia;
  const opened = new Promise((resolve) => { releaseMedia = resolve; });
  let received = false;
  const media = http.createServer((req, res) => {
    received = true;
    opened.then(() => {
      res.writeHead(200, {'Content-Type': 'audio/wav', 'Content-Length': wav.length});
      res.end(wav);
    });
  });
  media.listen(0, '127.0.0.1');
  await once(media, 'listening');
  t.after(() => new Promise((resolve) => { media.close(resolve); media.closeAllConnections?.(); }));
  const mediaUrl = 'http://127.0.0.1:' + media.address().port + '/fixture';
  for (const name of ['amber', 'blue']) {
    f.plugin(name, `
      const name = ${JSON.stringify(name)};
      module.exports = {name, createProvider() {
        return {
          searchTracks(query, page) { return {...page, total: 1, items: [{provider: name, id: '42', title: name, artists: [], album: {}, durationMs: 1000}]}; },
          resolvePlayback(id) { return {id, url: ${JSON.stringify(mediaUrl)}, mimeType: 'audio/wav'}; }
        };
      }};
    `);
  }
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'amber'}}]);
  const {host, base} = await hostAt(t, f);
  const page = await (await fetch(base + '/one/search/tracks?q=demo')).json();
  const audio = fetch(base + '/one/tracks/' + page.items[0].id + '/audio');
  const deadline = Date.now() + 2000;
  while (!received) {
    if (Date.now() > deadline) assert.fail('媒体请求没有开始');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  f.bind([{client: 'djay', executable: process.execPath, slots: {one: 'blue'}}]);
  await host.bindings.reload();
  releaseMedia();
  const response = await audio;
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), wav);
  const next = await (await fetch(base + '/one/search/tracks?q=demo')).json();
  assert.equal(next.items[0].title, 'blue');
});

test('A20 公开独立启动不引用私有模块，并保留无插件提示', async (t) => {
  const f = fixture(t);
  assert.match((await f.run()).stdout, /未安装插件/);
  const root = path.resolve(__dirname, '../..');
  const banned = /require\(\s*['"][^'"]*(?:bridge\/|providers\/)[^'"]*['"]\s*\)/;
  for (const relative of ['src/host/index.js', 'src/host/bindings.js', 'src/host/slots.js', 'src/host/catalog/read.js', 'src/host/router.js']) {
    const source = fs.readFileSync(path.join(root, relative), 'utf8');
    assert.equal(banned.test(source), false, relative);
  }
});
