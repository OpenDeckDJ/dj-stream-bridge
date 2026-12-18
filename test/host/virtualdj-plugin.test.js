'use strict';

const assert = require('node:assert/strict');
const {execFile, execFileSync, spawn} = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const {test} = require('node:test');
const {createPlaybackTable} = require('../../src/host/catalog/playback');
const {slotHandler} = require('../../src/host/slots');
const ids = require('../../src/host/catalog/source-ids');

const root = path.resolve(__dirname, '../..');
const buildDir = path.join(root, 'native/virtualdj/build');
const isWin = process.platform === 'win32';
const bundlePath = path.join(buildDir, isWin ? 'DJMusicBridge.dll' : 'DJMusicBridge.bundle');
const harnessPath = path.join(buildDir, isWin ? 'vdj_plugin_harness.exe' : 'vdj_plugin_harness');
const S_OK = 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001;
const E_FAIL = 0x80004005;
const CLASS_E_CLASSNOTAVAILABLE = isWin ? 0x80040111 : 0xffffffff;

let built = null;

function ensureBuild() {
  if (!built) {
    built = new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(root, 'native/virtualdj/build.js')], {cwd: root, stdio: 'inherit'});
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('virtualdj build failed: ' + code))));
    });
  }
  return built;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pluginsOf(entries) {
  return new Map(Object.entries(entries).map(([name, entry]) => [name, {
    provider: entry.provider,
    chartId: entry.chartId || null,
    anonymousBrowse: entry.anonymousBrowse === true,
  }]));
}

async function serve(t, options) {
  const playback = options.playback || createPlaybackTable();
  const handler = slotHandler('virtualdj', options.slots, options.plugins, null, {
    services: options.services,
    playback,
  });
  const server = http.createServer(options.wrap ? options.wrap(handler) : handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => new Promise((resolve) => {
    playback.close();
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  return {port, playback};
}

function runHarness(port, args, timeout = 20000, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    execFile(harnessPath, args, {
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: {...process.env, BRIDGE_PORT: String(port), DJ_BRIDGE_DISABLE_BROWSER: '1', ...extraEnv},
    }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (parseError) {
        parseError.stdout = stdout;
        parseError.stderr = stderr;
        reject(parseError);
      }
    });
  });
}

function track(id, extra = {}) {
  return {
    id,
    title: extra.title || 'Example',
    artists: extra.artists || [{name: 'Ada'}],
    album: extra.album === undefined ? {title: 'Album', cover: 'https://images.example/cover.jpg'} : extra.album,
    durationMs: extra.durationMs === undefined ? 180000 : extra.durationMs,
    bpm: extra.bpm === undefined ? 120 : extra.bpm,
    key: extra.key === undefined ? 4 : extra.key,
    year: extra.year === undefined ? 2021 : extra.year,
    ...(extra.coverPublic === undefined ? {} : {coverPublic: extra.coverPublic}),
    ...(extra.publicCoverUrl ? {publicCoverUrl: extra.publicCoverUrl} : {}),
  };
}

function signedServices(state) {
  return {
    accountFor(name) {
      const on = state.auth ? state.auth[name] !== false : state.authenticated === true;
      return on ? {authenticated: true, account: {uid: '7'}} : {authenticated: false, account: null};
    },
    loginAvailable() { return state.login === true; },
    logoutAvailable() { return state.logout === true; },
    beginSlotLogin() {
      state.loginCalls = (state.loginCalls || 0) + 1;
      if (state.flipOnLogin) state.authenticated = true;
      return state.loginResult;
    },
    logoutProvider() {
      state.logoutCalls = (state.logoutCalls || 0) + 1;
      state.authenticated = false;
    },
  };
}

test('D01 入口标识、插件信息与导出符号', {timeout: 180000}, async () => {
  await ensureBuild();
  const info = await runHarness(1, [bundlePath, 'info']);
  assert.equal(info.guidBytes, process.platform === 'win32' ? 16 : 24);
  assert.equal(info.badClsid, CLASS_E_CLASSNOTAVAILABLE);
  assert.equal(info.badIid, CLASS_E_CLASSNOTAVAILABLE);
  assert.equal(info.badClsidNull, true);
  assert.equal(info.badIidNull, true);
  assert.equal(info.created, S_OK);
  assert.equal(info.info, S_OK);
  assert.equal(info.pluginName, 'DJ Music Bridge');
  assert.equal(info.author, 'DJ Stream Bridge');
  assert.equal(info.description, 'Local catalog bridge for VirtualDJ');
  assert.equal(info.version, '1.0.2');
  assert.equal(info.flags, 0);
  assert.equal(info.bitmapNull, true);
  assert.equal(info.description.includes('VirtualDJ'), true);
  if (process.platform === 'darwin') {
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', bundlePath]);
    const binary = path.join(bundlePath, 'Contents/MacOS/DJMusicBridge');
    const symbols = execFileSync('nm', ['-gU', binary], {encoding: 'utf8'});
    assert.match(symbols, /_DllGetClassObject/);
  }
});

test('D02 IsLogged 聚合真值表', {timeout: 60000}, async (t) => {
  await ensureBuild();
  const alpha = {anonymousBrowse: false, searchTracks() { return {items: [], total: 0}; }};
  const beta = {anonymousBrowse: false, searchTracks() { return {items: [], total: 0}; }};
  const state = {authenticated: false, login: false, auth: {alpha: false, beta: false}};
  const slots = new Map([['one', 'alpha']]);
  const {port} = await serve(t, {
    slots,
    plugins: pluginsOf({alpha: {provider: alpha}, beta: {provider: beta}}),
    services: {
      accountFor(name) {
        return state.auth[name] ? {authenticated: true, account: {uid: '7'}} : {authenticated: false, account: null};
      },
      loginAvailable() { return state.login; },
      logoutAvailable() { return false; },
    },
  });
  assert.equal((await runHarness(port, [bundlePath, 'is-logged'])).isLogged, E_NOTIMPL);

  slots.set('two', 'beta');
  state.login = true;
  state.auth.beta = true;
  assert.equal((await runHarness(port, [bundlePath, 'is-logged'])).isLogged, S_OK);

  slots.delete('two');
  state.auth.beta = false;
  state.login = true;
  alpha.anonymousBrowse = true;
  assert.equal((await runHarness(port, [bundlePath, 'is-logged'])).isLogged, E_NOTIMPL);

  alpha.anonymousBrowse = false;
  beta.anonymousBrowse = false;
  slots.set('two', 'beta');
  state.login = true;
  state.auth.alpha = false;
  state.auth.beta = false;
  assert.equal((await runHarness(port, [bundlePath, 'is-logged'])).isLogged, S_FALSE);

  // P2-01: 所有槽位 login=false，即使外部已认证也必须返回 E_NOTIMPL。
  state.login = false;
  state.auth.alpha = true;
  state.auth.beta = true;
  assert.equal((await runHarness(port, [bundlePath, 'is-logged'])).isLogged, E_NOTIMPL);
});

test('D03 文件夹分页与多槽位前缀', {timeout: 60000}, async (t) => {
  await ensureBuild();
  const provider = {
    searchTracks() { return {items: [], total: 0}; },
    getLikedTracks() { return {items: [], total: 0}; },
    getPlaylistTracks() { return {items: [], total: 0}; },
    getUserPlaylists(_uid, page) {
      const total = 791;
      const items = [];
      for (let i = page.offset; i < Math.min(total, page.offset + page.limit); i += 1) {
        items.push({id: 'p' + i, title: '歌单' + i});
      }
      return {items, total};
    },
  };
  const single = await serve(t, {
    slots: new Map([['one', 'alpha']]),
    plugins: pluginsOf({alpha: {provider, chartId: 'top'}}),
    services: signedServices({authenticated: true, login: true, logout: true}),
  });
  const listed = await runHarness(single.port, [bundlePath, 'folders']);
  assert.equal(listed.hr, S_OK);
  assert.equal(listed.folders.length, 793);
  const names = listed.folders.map((folder) => folder.name);
  const folderIds = listed.folders.map((folder) => folder.id);
  assert.equal(new Set(folderIds).size, folderIds.length);
  assert.equal(names[0], '我喜欢');
  assert.equal(names[1], '榜单');
  assert.equal(names[2], '歌单0');
  assert.equal(names[names.length - 1], '歌单790');
  assert.equal(names.some((name) => name.startsWith('[')), false);

  const alpha = {
    searchTracks() { return {items: [], total: 0}; },
    getLikedTracks() { return {items: [], total: 0}; },
    getUserPlaylists() { return {items: [{id: 'a', title: '甲'}], total: 1}; },
  };
  const beta = {
    searchTracks() { return {items: [], total: 0}; },
    getLikedTracks() { return {items: [], total: 0}; },
    getUserPlaylists() { return {items: [{id: 'b', title: '乙'}], total: 1}; },
  };
  const multi = await serve(t, {
    slots: new Map([['one', 'alpha'], ['two', 'beta']]),
    plugins: pluginsOf({alpha: {provider: alpha}, beta: {provider: beta}}),
    services: signedServices({authenticated: true, login: true, logout: true}),
  });
  const prefixed = await runHarness(multi.port, [bundlePath, 'folders']);
  assert.deepEqual(prefixed.folders.map((folder) => folder.name), [
    '[曲库 1] 我喜欢',
    '[曲库 1] 甲',
    '[曲库 2] 我喜欢',
    '[曲库 2] 乙',
  ]);
});

test('D04 曲目映射、JSON 与分块响应', {timeout: 60000}, async (t) => {
  await ensureBuild();
  const parsed = await runHarness(1, ['json']);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.surrogate, true);
  assert.equal(parsed.cjk, true);
  assert.equal(parsed.big, true);
  assert.equal(parsed.depth32, true);
  assert.equal(parsed.depth33Rejected, true);

  const chunkPort = await new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let buffered = '';
      socket.on('data', (chunk) => {
        buffered += chunk;
        if (!buffered.includes('\r\n\r\n')) return;
        const body = '{"ok":true,"n":7}';
        const mid = 8;
        const left = body.slice(0, mid);
        const right = body.slice(mid);
        socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n' +
          left.length.toString(16) + '\r\n' + left + '\r\n' +
          right.length.toString(16) + '\r\n' + right + '\r\n0\r\n\r\n');
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({server, port: server.address().port}));
  });
  t.after(() => new Promise((resolve) => chunkPort.server.close(resolve)));
  const chunked = await runHarness(chunkPort.port, ['chunked']);
  assert.equal(chunked.status, 200);
  assert.equal(chunked.body, '{"ok":true,"n":7}');

  const total = 250;
  const provider = {
    searchTracks() { return {items: [], total: 0}; },
    getPlaylistTracks(_id, page) {
      const items = [];
      for (let i = page.offset; i < Math.min(total, page.offset + page.limit); i += 1) {
        items.push(track(i === 0 ? '9007199254740993' : 'row-' + i, {
          title: i === 0 ? '中文"引号\\曲\uD83C\uDFB5' : 'Track ' + i,
          artists: [{name: '艺术家'}, {name: 'Guest'}],
          durationMs: i === 0 ? 245120 : 180000,
          bpm: i % 2 === 0 ? 128.5 : null,
          key: i % 2 === 0 ? 8 : null,
          year: i % 2 === 0 ? 2024 : null,
          album: i % 2 === 0 ? {title: '专辑', cover: 'https://images.example/a.jpg'} : {title: '专辑'},
          coverPublic: i % 2 === 0,
          publicCoverUrl: i % 2 === 0 ? 'https://images.example/a.jpg' : undefined,
        }));
      }
      return {items, total};
    },
  };
  const folderId = ids.folderPath('one', 'alpha', 'playlist', 'box');
  const {port} = await serve(t, {
    slots: new Map([['one', 'alpha']]),
    plugins: pluginsOf({alpha: {provider}}),
    services: signedServices({authenticated: true, login: true, logout: false}),
  });
  const result = await runHarness(port, [bundlePath, 'folder', folderId]);
  assert.equal(result.hr, S_OK);
  assert.equal(result.finishes, 0);
  assert.equal(result.tracks.length, 250);
  const first = result.tracks[0];
  assert.equal(first.uniqueId, ids.uniqueId('one', 'alpha', '9007199254740993'));
  assert.equal(first.title, '中文"引号\\曲\uD83C\uDFB5');
  assert.equal(first.artist, '艺术家, Guest');
  assert.equal(first.remix, '');
  assert.equal(first.genre, '');
  assert.equal(first.label, '');
  assert.equal(first.comment, '曲库 1');
  assert.equal(first.coverUrl, 'https://images.example/a.jpg');
  assert.equal(first.streamUrl, '');
  assert.ok(Math.abs(first.length - Math.fround(245120 / 1000)) < 1e-5);
  assert.ok(Math.abs(first.bpm - 128.5) < 1e-4);
  assert.equal(first.key, 8);
  assert.equal(first.year, 2024);
  assert.equal(first.isVideo, false);
  assert.equal(first.isKaraoke, false);
  const missing = result.tracks[1];
  assert.equal(missing.coverUrl, '');
  assert.equal(missing.bpm, 0);
  assert.equal(missing.key, 0);
  assert.equal(missing.year, 0);
  assert.equal(missing.streamUrl, '');
  assert.equal(missing.length, 180);
  const later = result.tracks[200];
  assert.equal(later.uniqueId, ids.uniqueId('one', 'alpha', 'row-200'));
  assert.equal(later.comment, '曲库 1');
  assert.equal(later.streamUrl, '');
});

test('D04b 大歌单并行读取，按原顺序合并并尊重短页的下一偏移量', async (t) => {
  await ensureBuild();
  const total = 1450;
  let active = 0, peak = 0;
  const provider = {
    async getPlaylistTracks(_id, {offset, limit}) {
      peak = Math.max(peak, ++active);
      await delay(offset === 200 ? 40 : 10);
      active -= 1;
      const count = Math.min(offset === 600 ? 150 : limit, total - offset);
      const items = Array.from({length: count}, (_, i) => track(String(offset + i), {title: String(offset + i)}));
      return {items, total};
    },
  };
  const {port} = await serve(t, {
    slots: new Map([['one', 'alpha']]),
    plugins: pluginsOf({alpha: {provider}}),
    services: signedServices({authenticated: true, login: true}),
  });
  const folderId = ids.folderPath('one', 'alpha', 'playlist', 'many');
  const result = await runHarness(port, [bundlePath, 'folder', folderId]);
  assert.equal(result.hr, S_OK);
  assert.deepEqual(result.tracks.map((row) => row.title), Array.from({length: total}, (_, i) => String(i)));
  assert.ok(peak > 1 && peak <= 4, '最大并发 ' + peak);
});

test('D05 异步搜索读取全部分页，合并槽位并只结束一次', {timeout: 60000}, async (t) => {
  await ensureBuild();
  const rows = Array.from({length: 300}, (_, i) => track('a' + i, {title: '曲目 ' + i}));
  const alpha = {
    searchTracks(query, {offset, limit}) {
      return query === 'bridge'
        ? {items: rows.slice(offset, offset + limit), total: rows.length}
        : {items: [], total: 0};
    },
  };
  const beta = {
    searchTracks(query) {
      return query === 'bridge'
        ? {items: [track('b1', {title: '来自二'})], total: 1}
        : {items: [], total: 0};
    },
  };
  const {port} = await serve(t, {
    slots: new Map([['one', 'alpha'], ['two', 'beta']]),
    plugins: pluginsOf({alpha: {provider: alpha}, beta: {provider: beta}}),
    services: signedServices({authenticated: false, login: false}),
  });
  const result = await runHarness(port, [bundlePath, 'search', 'bridge']);
  assert.equal(result.onSearch, S_FALSE);
  assert.equal(result.finishes, 1);
  assert.equal(result.tracks.length, rows.length + 1);
  assert.deepEqual(result.tracks.map((row) => row.title), [...rows.map((row) => row.title), '来自二']);
  assert.deepEqual(result.tracks.map((row) => row.comment), [...Array(rows.length).fill('曲库 1'), '曲库 2']);
  assert.equal(result.tracks.every((row) => row.streamUrl === ''), true);
});

test('D06 取消慢搜索且不影响文件夹', {timeout: 60000}, async (t) => {
  await ensureBuild();
  let aborts = 0;
  const statuses = [];
  const provider = {
    searchTracks(query, page) {
      if (query !== 'slow') return {items: [track('fast', {title: '不应出现'})], total: 1};
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({items: [track('late', {title: '过期结果'})], total: 1}), 8000);
        const stop = () => {
          clearTimeout(timer);
          aborts += 1;
          const error = new Error('请求已取消');
          error.name = 'AbortError';
          error.code = 'ABORT_ERR';
          reject(error);
        };
        if (page.signal.aborted) stop();
        else page.signal.addEventListener('abort', stop, {once: true});
      });
    },
    getPlaylistTracks() {
      return {items: [track('folder-row', {title: '文件夹曲目'})], total: 1};
    },
  };
  const folderId = ids.folderPath('one', 'alpha', 'playlist', 'live');
  const {port} = await serve(t, {
    slots: new Map([['one', 'alpha']]),
    plugins: pluginsOf({alpha: {provider}}),
    services: signedServices({authenticated: true, login: true}),
    wrap(handler) {
      return (req, res) => {
        res.on('finish', () => {
          if (String(req.url).includes('/search/tracks')) statuses.push(res.statusCode);
        });
        return handler(req, res);
      };
    },
  });
  const result = await runHarness(port, [bundlePath, 'search-cancel', 'slow', folderId]);
  const start = Date.now();
  while (aborts < 1 && Date.now() - start < 3000) await delay(20);
  assert.equal(aborts >= 1, true);
  assert.equal(statuses.includes(502), false);
  assert.equal(result.onSearch, S_FALSE);
  assert.equal(result.cancel, S_OK);
  assert.equal(result.searchFinishes, 0);
  assert.equal(result.searchTracks.length, 0);
  assert.equal(result.folderHr, S_OK);
  assert.equal(result.folderFinishes, 0);
  assert.equal(result.folderTracks.length, 1);
  assert.equal(result.folderTracks[0].title, '文件夹曲目');
});

test('D07 新搜索替换旧搜索', {timeout: 60000}, async (t) => {
  await ensureBuild();
  const provider = {
    searchTracks(query, page) {
      if (query === 'first') {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({items: [track('old', {title: '旧结果'})], total: 1}), 8000);
          const stop = () => {
            clearTimeout(timer);
            const error = new Error('请求已取消');
            error.name = 'AbortError';
            error.code = 'ABORT_ERR';
            reject(error);
          };
          if (page.signal.aborted) stop();
          else page.signal.addEventListener('abort', stop, {once: true});
        });
      }
      return {items: [track('new', {title: '第二首'})], total: 1};
    },
  };
  const {port} = await serve(t, {
    slots: new Map([['one', 'alpha']]),
    plugins: pluginsOf({alpha: {provider}}),
    services: signedServices({authenticated: false, login: false}),
  });
  const result = await runHarness(port, [bundlePath, 'search-twice', 'first', 'second']);
  assert.equal(result.firstHr, S_FALSE);
  assert.equal(result.secondHr, S_FALSE);
  assert.equal(result.firstFinishes, 0);
  assert.equal(result.firstTracks.length, 0);
  assert.equal(result.secondFinishes, 1);
  assert.deepEqual(result.secondTracks.map((row) => row.title), ['第二首']);
});

test('D08 冷启动用持久标识取得本机音频，纠正上游误标的 FLAC 类型', {timeout: 60000}, async (t) => {
  await ensureBuild();
  const bytes = Buffer.from('fLaC-dj-bridge-audio-v1');
  const media = await new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.headers.range === 'bytes=0-3') {
        res.writeHead(206, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': '4',
          'Content-Range': 'bytes 0-3/' + bytes.length,
          'Accept-Ranges': 'bytes',
        });
        res.end(bytes.subarray(0, 4));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': String(bytes.length),
        'Accept-Ranges': 'bytes',
      });
      res.end(bytes);
    });
    server.listen(0, '127.0.0.1', () => resolve({server, url: 'http://127.0.0.1:' + server.address().port + '/file'}));
  });
  t.after(() => new Promise((resolve) => media.server.close(resolve)));
  const rawId = '9007199254740993';
  const uniqueId = ids.uniqueId('one', 'alpha', rawId);
  const provider = {
    searchTracks() { return {items: [], total: 0}; },
    resolvePlayback(id) {
      assert.equal(id, rawId);
      return {url: media.url, mimeType: 'audio/flac', id};
    },
  };
  const {port} = await serve(t, {
    slots: new Map([['one', 'alpha']]),
    plugins: pluginsOf({alpha: {provider}}),
    services: signedServices({authenticated: true, login: true}),
  });
  const result = await runHarness(port, [bundlePath, 'stream', uniqueId]);
  assert.equal(result.hr, S_OK);
  assert.equal(result.errorMessage, '');
  assert.equal(result.url.startsWith('http://127.0.0.1:' + port + '/v1/audio/'), true);
  assert.equal(result.url.includes('/file'), false);
  const full = await fetch(result.url);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'audio/flac');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
  const partial = await fetch(result.url, {headers: {Range: 'bytes=0-3'}});
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-type'), 'audio/flac');
  assert.equal(partial.headers.get('content-range'), 'bytes 0-3/' + bytes.length);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(0, 4));
});

test('D09 热切后旧标识返回可读错误', {timeout: 60000}, async (t) => {
  await ensureBuild();
  const slots = new Map([['one', 'alpha']]);
  const provider = {
    searchTracks() { return {items: [], total: 0}; },
    resolvePlayback(id) { return {url: 'http://127.0.0.1/hidden', id}; },
  };
  const {port} = await serve(t, {
    slots,
    plugins: pluginsOf({
      alpha: {provider},
      beta: {provider: {searchTracks() { return {items: [], total: 0}; }}},
    }),
    services: signedServices({authenticated: true, login: true}),
  });
  const uniqueId = ids.uniqueId('one', 'alpha', '9007199254740993');
  slots.set('one', 'beta');
  const result = await runHarness(port, [bundlePath, 'stream', uniqueId]);
  assert.equal(result.hr, E_FAIL);
  assert.equal(result.url, '');
  assert.equal(result.errorMessage, '曲库绑定已变化');
  assert.equal(/https?:\/\//.test(result.errorMessage), false);
  assert.equal(/cookie|authorization/i.test(result.errorMessage), false);
});

test('D10 登录 200、501 与 202 轮询', {timeout: 60000}, async (t) => {
  await ensureBuild();
  const provider = {searchTracks() { return {items: [], total: 0}; }};
  const ready = {authenticated: true, login: true, logout: false, loginCalls: 0};
  const readyServer = await serve(t, {
    slots: new Map([['one', 'alpha']]),
    plugins: pluginsOf({alpha: {provider}}),
    services: signedServices(ready),
  });
  const already = await runHarness(readyServer.port, [bundlePath, 'login']);
  assert.equal(already.onLogin, S_OK);
  assert.equal(already.isLogged, S_OK);
  assert.equal(ready.loginCalls || 0, 0);

  const unavailable = {authenticated: false, login: false, logout: false};
  const unavailableServer = await serve(t, {
    slots: new Map([['one', 'alpha']]),
    plugins: pluginsOf({alpha: {provider}}),
    services: signedServices(unavailable),
  });
  const missing = await runHarness(unavailableServer.port, [bundlePath, 'login']);
  assert.equal(missing.onLogin, E_NOTIMPL);

  const pending = {
    authenticated: false,
    login: true,
    logout: false,
    flipOnLogin: true,
    loginCalls: 0,
  };
  let pendingPort = 0;
  const pendingServer = await serve(t, {
    slots: new Map([['one', 'alpha']]),
    plugins: pluginsOf({alpha: {provider}}),
    services: signedServices(pending),
  });
  pendingPort = pendingServer.port;
  pending.loginResult = {
    authenticated: false,
    loginUrl: 'http://127.0.0.1:' + pendingPort + '/login/local',
    pollAfterMs: 200,
  };
  const started = await runHarness(pendingPort, [bundlePath, 'login']);
  assert.equal(started.onLogin, S_OK);
  assert.equal(started.isLogged, S_OK);
  assert.equal(pending.loginCalls, 1);
});

test('D11 退出 200 与 501', {timeout: 60000}, async (t) => {
  await ensureBuild();
  const provider = {searchTracks() { return {items: [], total: 0}; }};
  const state = {authenticated: true, login: true, logout: true, logoutCalls: 0};
  const {port} = await serve(t, {
    slots: new Map([['one', 'alpha']]),
    plugins: pluginsOf({alpha: {provider}}),
    services: signedServices(state),
  });
  const left = await runHarness(port, [bundlePath, 'logout']);
  assert.equal(left.before, S_OK);
  assert.equal(left.onLogout, S_OK);
  assert.equal(left.after, S_FALSE);
  assert.equal(state.authenticated, false);
  assert.equal(state.logoutCalls, 1);

  state.authenticated = true;
  state.logout = false;
  const blocked = await runHarness(port, [bundlePath, 'logout']);
  assert.equal(blocked.before, S_OK);
  assert.equal(blocked.onLogout, E_NOTIMPL);
  assert.equal(blocked.after, S_OK);
  assert.equal(state.authenticated, true);
});

test('D12 搜索进行中释放插件', {timeout: 30000}, async (t) => {
  await ensureBuild();
  const provider = {
    searchTracks(_query, page) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({items: [], total: 0}), 8000);
        const stop = () => {
          clearTimeout(timer);
          const error = new Error('请求已取消');
          error.name = 'AbortError';
          error.code = 'ABORT_ERR';
          reject(error);
        };
        if (page.signal.aborted) stop();
        else page.signal.addEventListener('abort', stop, {once: true});
      });
    },
  };
  const {port} = await serve(t, {
    slots: new Map([['one', 'alpha']]),
    plugins: pluginsOf({alpha: {provider}}),
    services: signedServices({authenticated: false, login: false}),
  });
  const result = await runHarness(port, [bundlePath, 'release-search', 'slow'], 12000);
  assert.equal(result.ok, true);
  assert.equal(result.onSearch, S_FALSE);
  assert.equal(result.release, 0);
});

test('D13 审查回归：搜索失败仍完成、回调重入不死锁、多槽位账号选择与分块边界', {timeout: 60000}, async (t) => {
  await ensureBuild();

  // P1-01: 第一槽位失败不阻塞第二槽位，且只触发一次 finish()；全部失败（如未连接）也触发一次 finish()。
  const broken = {
    searchTracks() { throw Object.assign(new Error('boom'), {status: 502, code: 'UPSTREAM_ERROR'}); },
  };
  const working = {
    searchTracks() {
      return {items: [track('ok-1', {title: '正常曲目'}), track('ok-2', {title: '第二首'})], total: 2};
    },
  };
  const partial = await serve(t, {
    slots: new Map([['one', 'broken'], ['two', 'working']]),
    plugins: pluginsOf({broken: {provider: broken}, working: {provider: working}}),
    services: signedServices({authenticated: false, login: false}),
  });
  const partialRes = await runHarness(partial.port, [bundlePath, 'search', 'mix']);
  assert.equal(partialRes.onSearch, S_FALSE);
  assert.equal(partialRes.finished, true);
  assert.equal(partialRes.finishes, 1);
  assert.deepEqual(partialRes.tracks.map((row) => row.title), ['正常曲目', '第二首']);

  // 全部失败（端口无监听）也会调用一次 finish()。
  const deadPort = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const deadRes = await runHarness(deadPort, [bundlePath, 'search', 'offline']);
  assert.equal(deadRes.onSearch, S_FALSE);
  assert.equal(deadRes.finished, true);
  assert.equal(deadRes.finishes, 1);
  assert.equal(deadRes.tracks.length, 0);

  // P1-02: add() 回调内同步重入 OnSearchCancel() 不死锁，且后续曲目和 finish() 均不再触发。
  const reenter = await runHarness(partial.port, [bundlePath, 'search-reenter', 'mix']);
  assert.equal(reenter.onSearch, S_FALSE);
  assert.equal(reenter.cancelledInAdd, true);
  assert.equal(reenter.tracks.length, 1);
  assert.equal(reenter.finishes, 0);

  // P1-02: add() 与 finish() 回调内同步重入 Release() 延迟销毁至工作线程结束，无 UAF/崩溃。
  const releaseInAdd = await runHarness(partial.port, [bundlePath, 'search-reenter-release-add', 'mix']);
  assert.equal(releaseInAdd.onSearch, S_FALSE);
  assert.equal(releaseInAdd.released, true);
  assert.equal(releaseInAdd.tracks.length, 1);
  assert.equal(releaseInAdd.finishes, 0);
  const releaseInFinish = await runHarness(partial.port, [bundlePath, 'search-reenter-release-finish', 'mix']);
  assert.equal(releaseInFinish.onSearch, S_FALSE);
  assert.equal(releaseInFinish.released, true);
  assert.equal(releaseInFinish.tracks.length, 2);
  assert.equal(releaseInFinish.finishes, 1);

  // P1-03 + P2-05: 多槽位按本地选择执行登录/退出，支持独立回环端口登录页，且轮询期间换绑中止返回 E_FAIL。
  const provider = {searchTracks() { return {items: [], total: 0}; }};
  const slots = new Map([['one', 'alpha'], ['two', 'beta']]);
  const authState = {alpha: false, beta: false};
  const loginSlots = [];
  const logoutSlots = [];
  let swapOnPoll = false;
  let polls = 0;
  const multi = await serve(t, {
    slots,
    plugins: pluginsOf({alpha: {provider}, beta: {provider}}),
    services: {
      accountFor(name) {
        if (swapOnPoll && name === 'alpha') {
          polls += 1;
          if (polls >= 2) {
            slots.set('one', 'beta');
            authState.beta = true;
          }
        }
        return authState[name] ? {authenticated: true, account: {uid: '7'}} : {authenticated: false, account: null};
      },
      loginAvailable() { return true; },
      logoutAvailable() { return true; },
      beginSlotLogin(name) {
        loginSlots.push(name);
        if (name === 'beta') authState.beta = true;
        return {
          authenticated: false,
          loginUrl: 'http://127.0.0.1:17890/connect/start',
          pollAfterMs: 200,
        };
      },
      logoutProvider(name) {
        logoutSlots.push(name);
        authState[name] = false;
      },
    },
  });
  // 选择槽位 two（beta）登录，验证独立回环端口 17890 被接受且只登录 beta。
  const pickedLogin = await runHarness(multi.port, [bundlePath, 'login'], 20000, {DJ_BRIDGE_SELECTED_SLOT: 'two'});
  assert.equal(pickedLogin.onLogin, S_OK);
  assert.deepEqual(loginSlots, ['beta']);
  assert.equal(authState.alpha, false);
  assert.equal(authState.beta, true);

  // 两个都已登录时选择 two 退出，不影响 alpha。
  authState.alpha = true;
  const pickedLogout = await runHarness(multi.port, [bundlePath, 'logout'], 20000, {DJ_BRIDGE_SELECTED_SLOT: 'two'});
  assert.equal(pickedLogout.onLogout, S_OK);
  assert.deepEqual(logoutSlots, ['beta']);
  assert.equal(authState.alpha, true);
  assert.equal(authState.beta, false);

  // 202 轮询期间槽位 one 从 alpha 热切到已登录的 beta，旧登录必须返回 E_FAIL。
  authState.alpha = false;
  authState.beta = false;
  swapOnPoll = true;
  const swappedLogin = await runHarness(multi.port, [bundlePath, 'login'], 20000, {DJ_BRIDGE_SELECTED_SLOT: 'one'});
  assert.equal(swappedLogin.onLogin, E_FAIL);

  // P1-04: 同时带 Transfer-Encoding: chunked 与 Content-Length 的冲突响应必须被拒绝。
  const badHttp = await new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk;
        if (!buf.includes('\r\n\r\n')) return;
        socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n5\r\nhello\r\n0\r\n\r\n');
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({server, port: server.address().port}));
  });
  t.after(() => new Promise((resolve) => badHttp.server.close(resolve)));
  await assert.rejects(() => runHarness(badHttp.port, ['chunked']));

  // P1-04: 超过 64 KiB 上限且与 \r\n\r\n 同批到达的响应头必须被拒绝。
  const bigHeader = await new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk;
        if (!buf.includes('\r\n\r\n')) return;
        const pad = 'X-Pad: ' + 'a'.repeat(65536) + '\r\n';
        socket.end('HTTP/1.1 200 OK\r\n' + pad + 'Content-Length: 2\r\n\r\n{}');
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({server, port: server.address().port}));
  });
  t.after(() => new Promise((resolve) => bigHeader.server.close(resolve)));
  await assert.rejects(() => runHarness(bigHeader.port, ['chunked']));
});
