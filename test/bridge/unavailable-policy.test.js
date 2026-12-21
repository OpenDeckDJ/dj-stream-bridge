'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  MATCH_THRESHOLD,
  createUnavailablePolicyStore,
  applyUnavailablePolicy,
  scoreTrackMatch,
  createUnavailableMatcher,
} = require('../../src/host/catalog/unavailable-policy');
const {createServices} = require('../../src/bridge/service');
const {createTidalGateway} = require('../../src/bridge/gateways/tidal');
const {createSoundCloudGateway} = require('../../src/bridge/gateways/soundcloud');
const {createOnlineSource} = require('../../src/host/catalog/online-source');
const {createPanelServer} = require('../../src/host/panel/server');
const ids = require('../../src/host/catalog/source-ids');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function listen(t, handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => server.close(() => done())));
      resolve({server, port: server.address().port});
    });
  });
}

async function reqJson(port, reqPath, options = {}) {
  const res = await fetch('http://127.0.0.1:' + port + reqPath, options);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return {status: res.status, headers: res.headers, json, text};
}

test('unavailable policy store persists, validates, and hot-reloads across instances', (t) => {
  const dir = tempDir(t, 'dj-unavail-store-');
  const file = path.join(dir, 'unavailable-policy.json');
  const a = createUnavailablePolicyStore(file);
  const b = createUnavailablePolicyStore(file);

  assert.deepEqual(a.get(), {mode: 'mark', autoMatch: false});
  assert.throws(() => a.save({mode: 'invalid'}), {code: 'BAD_UNAVAILABLE_POLICY'});
  assert.throws(() => a.save({autoMatch: 'yes'}), {code: 'BAD_UNAVAILABLE_POLICY'});
  assert.throws(() => a.save({}), {code: 'BAD_UNAVAILABLE_POLICY'});

  const saved = a.save({mode: 'hide', autoMatch: true});
  assert.deepEqual(saved, {mode: 'hide', autoMatch: true});
  assert.deepEqual(b.get(), {mode: 'hide', autoMatch: true});

  a.save({mode: 'grey'});
  assert.deepEqual(b.get(), {mode: 'grey', autoMatch: true});
});

test('applyUnavailablePolicy handles mark, grey, hide, and autoMatch states cleanly', () => {
  const unavail = {id: '10', title: 'Lost Song', availability: 'unavailable'};
  const normal = {id: '11', title: 'Normal Song', availability: 'full'};

  assert.equal(applyUnavailablePolicy(normal, {mode: 'hide', autoMatch: false}), normal);

  const marked = applyUnavailablePolicy(unavail, {mode: 'mark', autoMatch: false});
  assert.equal(marked.title, 'Lost Song （无版权）');
  assert.equal(marked.availability, 'unavailable');
  // 不会重复拼接标签
  assert.equal(applyUnavailablePolicy(marked, {mode: 'mark', autoMatch: false}).title, 'Lost Song （无版权）');

  const greyed = applyUnavailablePolicy(unavail, {mode: 'grey', autoMatch: false});
  assert.equal(greyed.title, 'Lost Song');
  assert.equal(greyed.availability, 'unavailable');

  assert.equal(applyUnavailablePolicy(unavail, {mode: 'hide', autoMatch: false}), null);
  assert.equal(applyUnavailablePolicy(unavail, {mode: 'hide', autoMatch: false}, undefined, {allowHide: false}).availability, 'unavailable');

  // autoMatch 开启时：未探测曲目保持可拖入试播，已匹配为 full，确认无匹配后回落显示策略
  assert.equal(applyUnavailablePolicy(unavail, {mode: 'mark', autoMatch: true}, undefined).availability, 'unknown');
  assert.equal(applyUnavailablePolicy(unavail, {mode: 'mark', autoMatch: true}, 'alt-99').availability, 'full');
  assert.equal(applyUnavailablePolicy(unavail, {mode: 'mark', autoMatch: true}, null).title, 'Lost Song （无版权）');
  assert.equal(applyUnavailablePolicy(unavail, {mode: 'hide', autoMatch: true}, null), null);
});

test('scoreTrackMatch enforces >= 0.95 confidence and rejects covers, live, wrong remixes, and duration mismatches', () => {
  const orig = {
    id: '100',
    title: 'My My My! (Cash Cash Remix)',
    artists: [{name: 'Troye Sivan'}],
    album: {title: 'My My My! (Cash Cash Remix)'},
    durationMs: 213000,
    availability: 'unavailable',
  };

  // 同曲不同专辑 / 标点差异 / 混音艺人补充 -> 命中 >= 0.95
  assert.ok(scoreTrackMatch(orig, {
    id: '200', title: 'My My My! - Cash Cash Remix',
    artists: [{name: 'Troye Sivan'}, {name: 'Cash Cash'}],
    album: {title: 'Dance Hits'}, durationMs: 213600, availability: 'full',
  }) >= MATCH_THRESHOLD);

  // 同曲不同无害发行后缀（Remastered）且时长接近 -> 命中 >= 0.95
  const studio = {
    id: '300', title: 'Bohemian Rhapsody',
    artists: [{name: 'Queen'}], album: {title: 'A Night at the Opera'},
    durationMs: 354000, availability: 'unavailable',
  };
  assert.ok(scoreTrackMatch(studio, {
    id: '301', title: 'Bohemian Rhapsody (Remastered 2011)',
    artists: [{name: 'Queen'}], album: {title: 'Greatest Hits'},
    durationMs: 354800, availability: 'full',
  }) >= MATCH_THRESHOLD);

  // 中文艺名别名与 feat 归并 -> 命中 >= 0.95
  assert.ok(scoreTrackMatch(
    {id: '400', title: '泡沫', artists: [{name: 'G.E.M. 邓紫棋'}], durationMs: 258000},
    {id: '401', title: '泡沫', artists: [{name: '邓紫棋'}], durationMs: 258500},
  ) >= MATCH_THRESHOLD);
  assert.ok(scoreTrackMatch(
    {id: '410', title: 'Stay (feat. Mikky Ekko)', artists: [{name: 'Rihanna'}], durationMs: 240000},
    {id: '411', title: 'Stay', artists: [{name: 'Rihanna'}, {name: 'Mikky Ekko'}], durationMs: 240400},
  ) >= MATCH_THRESHOLD);

  // 严格拒绝各种误匹配（翻唱、现场、伴奏、错误 Remix、减速版、原版替代混音、时长不符、缺时长、同 ID、无版权候选、不同艺人）
  const badCandidates = [
    {id: '100', title: orig.title, artists: orig.artists, durationMs: orig.durationMs}, // 同 ID
    {id: '201', title: orig.title, artists: orig.artists, durationMs: orig.durationMs, availability: 'unavailable'},
    {id: '202', title: 'My My My!', artists: [{name: 'Troye Sivan'}], durationMs: 204000}, // 缺少 Cash Cash Remix
    {id: '203', title: 'My My My! (Throttle Remix)', artists: [{name: 'Troye Sivan'}], durationMs: 213000}, // 错混音师
    {id: '204', title: 'My My My! (Cash Cash Remix) (Live)', artists: [{name: 'Troye Sivan'}], durationMs: 213000},
    {id: '205', title: 'My My My! (Cash Cash Remix) (Cover)', artists: [{name: 'Someone'}], durationMs: 213000},
    {id: '206', title: 'My My My! (Cash Cash Remix)', artists: [{name: 'Troye Sivan'}], durationMs: 225000}, // 时长差 12 秒
    {id: '207', title: 'My My My! (Cash Cash Remix)', artists: [{name: 'Troye Sivan'}], durationMs: 0}, // 缺时长
  ];
  for (const cand of badCandidates) {
    assert.ok(scoreTrackMatch(orig, cand) < MATCH_THRESHOLD, 'should reject ' + cand.id + ' ' + cand.title);
  }

  for (const cand of [
    {id: '302', title: 'Bohemian Rhapsody (Live)', artists: [{name: 'Queen'}], durationMs: 354000},
    {id: '303', title: 'Bohemian Rhapsody (伴奏)', artists: [{name: 'Queen'}], durationMs: 354000},
    {id: '304', title: 'Bohemian Rhapsody (翻唱)', artists: [{name: 'Queen'}], durationMs: 354000},
    {id: '305', title: 'Bohemian Rhapsody (Acoustic)', artists: [{name: 'Queen'}], durationMs: 354000},
    {id: '306', title: 'Bohemian Rhapsody (Slowed + Reverb)', artists: [{name: 'Queen'}], durationMs: 354000},
    {id: '307', title: 'Bohemian Rhapsody (DJ版)', artists: [{name: 'Queen'}], durationMs: 354000},
    {id: '308', title: 'Bohemian Rhapsody', artists: [{name: 'Other Band'}], durationMs: 354000},
  ]) {
    assert.ok(scoreTrackMatch(studio, cand) < MATCH_THRESHOLD, 'should reject ' + cand.id + ' ' + cand.title);
  }
});

function mp3FixtureBuffer() {
  const mp3 = Buffer.alloc(1044 * 8);
  for (let offset = 0; offset < mp3.length; offset += 1044) mp3.writeUInt32BE(0xfffbe000, offset);
  return mp3;
}

test('TIDAL and SoundCloud gateways apply mark/grey/hide and autoMatch fallback seamlessly', async (t) => {
  const dir = tempDir(t, 'dj-unavail-gw-');
  const mp3 = mp3FixtureBuffer();
  const audioSrv = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': mp3.length});
    res.end(mp3);
  });
  const mp3Url = 'http://127.0.0.1:' + audioSrv.port + '/ok.mp3';

  let searchCalls = 0;
  let resolveCalls = [];
  const tracks = {
    '1': {provider: 'demo', id: '1', title: 'Playable Hit', durationMs: 200000, artists: [{id: 'a1', name: 'Artist A'}], album: {id: 'al1', title: 'Album 1', cover: ''}, availability: 'full'},
    '2': {provider: 'demo', id: '2', title: 'Lost Anthem', durationMs: 210000, artists: [{id: 'a2', name: 'Artist B'}], album: {id: 'al2', title: 'Album 2', cover: ''}, availability: 'unavailable'},
    '3': {provider: 'demo', id: '3', title: 'Truly Gone', durationMs: 180000, artists: [{id: 'a3', name: 'Artist C'}], album: {id: 'al3', title: 'Album 3', cover: ''}, availability: 'unavailable'},
    '202': {provider: 'demo', id: '202', title: 'Lost Anthem (Remastered 2020)', durationMs: 210400, artists: [{id: 'a2', name: 'Artist B'}], album: {id: 'al9', title: 'Compilation', cover: ''}, availability: 'full'},
    '203': {provider: 'demo', id: '203', title: 'Lost Anthem (Live)', durationMs: 210000, artists: [{id: 'a2', name: 'Artist B'}], album: {id: 'al8', title: 'Live', cover: ''}, availability: 'full'},
    '303': {provider: 'demo', id: '303', title: 'Truly Gone (翻唱)', durationMs: 180000, artists: [{id: 'a9', name: 'CoverGuy'}], album: {id: 'al7', title: 'Covers', cover: ''}, availability: 'full'},
  };

  const provider = {
    authKind: 'cookie',
    async getUserPlaylists() {
      return {total: 1, limit: 50, offset: 0, items: [{provider: 'demo', id: 'p1', title: 'My List', trackCount: 3, owned: true}]};
    },
    async getPlaylist(id) {
      return {provider: 'demo', id: String(id), title: 'My List', trackCount: 3, owned: true};
    },
    async getPlaylistTracks() {
      return {total: 3, limit: 50, offset: 0, items: [tracks['1'], tracks['2'], tracks['3']]};
    },
    async getTrack(id) {
      return tracks[String(id)];
    },
    async searchTracks(q) {
      searchCalls += 1;
      if (/lost anthem/i.test(q)) return {total: 3, limit: 20, offset: 0, items: [tracks['2'], tracks['203'], tracks['202']]};
      if (/truly gone/i.test(q)) return {total: 2, limit: 20, offset: 0, items: [tracks['3'], tracks['303']]};
      return {total: 0, limit: 20, offset: 0, items: []};
    },
    async resolvePlayback(id) {
      resolveCalls.push(String(id));
      if (String(id) === '1' || String(id) === '202') {
        return {provider: 'demo', id: String(id), url: mp3Url, format: 'mp3', mimeType: 'audio/mpeg', bitrate: 320000, trial: null};
      }
      throw Object.assign(new Error('no url'), {code: 'PLAYBACK_UNAVAILABLE'});
    },
  };

  const services = createServices('djay', {stateDir: path.join(dir, 'state'), sharedDir: path.join(dir, 'shared'), providers: {demo: provider}});
  services.accounts.saveProvider('demo', {uid: '99', cookie: 'k=1'});
  services.audioSettings.save({allowLowBitrate: true});

  const tidalSrv = await listen(t, createTidalGateway({services, providerName: 'demo', audioDir: path.join(dir, 'tidal-audio')}));
  const scSrv = await listen(t, createSoundCloudGateway({services, providerName: 'demo', audioDir: path.join(dir, 'sc-audio')}));

  // 1) 默认 mark 模式：灰显 + （无版权）
  let tRes = await reqJson(tidalSrv.port, '/v1/playlists/demo:p1/tracks?limit=50&offset=0');
  assert.equal(tRes.status, 200);
  assert.equal(tRes.json.items.length, 3);
  assert.equal(tRes.json.items[1].title, 'Lost Anthem （无版权）');
  assert.equal(tRes.json.items[1].allowStreaming, false);
  assert.equal(tRes.json.items[1].streamReady, false);

  let sRes = await reqJson(scSrv.port, '/playlists/p1/tracks?limit=50&offset=0');
  assert.equal(sRes.status, 200);
  assert.equal(sRes.json.collection.length, 3);
  assert.equal(sRes.json.collection[1].title, 'Lost Anthem （无版权）');
  assert.equal(sRes.json.collection[1].streamable, false);
  assert.equal(sRes.json.collection[1].access, 'blocked');
  assert.equal(sRes.json.collection[1].policy, 'BLOCK');

  // autoMatch=false 时播放无版权曲目直接 403，不打搜索接口
  const blocked = await reqJson(tidalSrv.port, '/v1/tracks/demo:2/playbackinfopostpaywall');
  assert.equal(blocked.status, 403);
  assert.equal(searchCalls, 0);

  // 2) grey 模式：仅灰显，不改歌名
  services.unavailablePolicy.save({mode: 'grey', autoMatch: false});
  tRes = await reqJson(tidalSrv.port, '/v1/playlists/demo:p1/tracks?limit=50&offset=0');
  assert.equal(tRes.json.items[1].title, 'Lost Anthem');
  assert.equal(tRes.json.items[1].allowStreaming, false);

  // 3) hide 模式：隐藏无版权曲目
  services.unavailablePolicy.save({mode: 'hide', autoMatch: false});
  tRes = await reqJson(tidalSrv.port, '/v1/playlists/demo:p1/tracks?limit=50&offset=0');
  assert.equal(tRes.json.items.length, 1);
  assert.equal(tRes.json.totalNumberOfItems, 1);
  assert.equal(tRes.json.items[0].title, 'Playable Hit');

  sRes = await reqJson(scSrv.port, '/playlists/p1/tracks?limit=50&offset=0');
  assert.equal(sRes.json.collection.length, 1);
  assert.equal(sRes.json.collection[0].title, 'Playable Hit');

  // 4) 开启 autoMatch：未探测的无版权曲目显示为可试播；播放 track 2 自动匹配到 202；播放 track 3 跳过翻唱并落回无版权状态
  services.unavailablePolicy.save({mode: 'mark', autoMatch: true});
  tRes = await reqJson(tidalSrv.port, '/v1/playlists/demo:p1/tracks?limit=50&offset=0');
  assert.equal(tRes.json.items.length, 3);
  assert.equal(tRes.json.items[1].allowStreaming, true);
  assert.equal(tRes.json.items[1].title, 'Lost Anthem');

  const djayHeaders = {'user-agent': 'djay/5.0'};
  const okPlay = await reqJson(tidalSrv.port, '/v1/tracks/demo:2/playbackinfopostpaywall', {headers: djayHeaders});
  assert.equal(okPlay.status, 200);
  assert.ok(resolveCalls.includes('202'));
  assert.ok(!resolveCalls.includes('203'));
  assert.equal(searchCalls, 1);

  // 跨入口（SoundCloud）复用缓存的 202 匹配结果，不重复搜索
  const scTrack2 = sRes = await reqJson(scSrv.port, '/playlists/p1/tracks?limit=50&offset=0');
  const scId2 = scTrack2.json.collection[1].id;
  const scPlay = await reqJson(scSrv.port, '/tracks/' + scId2 + '/stream.mp3', {headers: djayHeaders});
  assert.equal(scPlay.status, 200);
  assert.equal(searchCalls, 1);

  // track 3 只有翻唱，拒绝替换 -> 返回 403，且后续刷新歌单恢复标注（无版权）
  const failPlay = await reqJson(tidalSrv.port, '/v1/tracks/demo:3/playbackinfopostpaywall', {headers: djayHeaders});
  assert.equal(failPlay.status, 403);
  assert.equal(searchCalls, 2);

  tRes = await reqJson(tidalSrv.port, '/v1/playlists/demo:p1/tracks?limit=50&offset=0');
  assert.equal(tRes.json.items[1].title, 'Lost Anthem');
  assert.equal(tRes.json.items[1].allowStreaming, true);
  assert.equal(tRes.json.items[2].title, 'Truly Gone （无版权）');
  assert.equal(tRes.json.items[2].allowStreaming, false);

  services.close();
});

test('VirtualDJ online-source applies unavailable display modes and autoMatch playback', async (t) => {
  const dir = tempDir(t, 'dj-unavail-vdj-');
  const mp3 = mp3FixtureBuffer();
  const audioSrv = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': mp3.length});
    res.end(mp3);
  });
  const mp3Url = 'http://127.0.0.1:' + audioSrv.port + '/vdj.mp3';

  const tracks = [
    {provider: 'demo', id: '1', title: 'Normal', durationMs: 200000, artists: [{name: 'A'}], album: {title: 'Alb'}, availability: 'full'},
    {provider: 'demo', id: '2', title: 'Blocked', durationMs: 210000, artists: [{name: 'B'}], album: {title: 'Alb'}, availability: 'unavailable'},
  ];
  const altTrack = {provider: 'demo', id: '22', title: 'Blocked', durationMs: 210200, artists: [{name: 'B'}], album: {title: 'Alb2'}, availability: 'full'};
  const provider = {
    authKind: 'cookie',
    async getPlaylistTracks() { return {total: 2, limit: 100, offset: 0, items: tracks}; },
    async getTrack(id) { return String(id) === '22' ? altTrack : tracks.find((x) => x.id === String(id)); },
    async searchTracks() { return {total: 1, limit: 20, offset: 0, items: [altTrack]}; },
    async resolvePlayback(id) {
      if (String(id) === '22') return {provider: 'demo', id: '22', url: mp3Url, format: 'mp3', mimeType: 'audio/mpeg', bitrate: 320000};
      throw Object.assign(new Error('no url'), {code: 'PLAYBACK_UNAVAILABLE'});
    },
  };
  const services = createServices('virtualdj', {stateDir: path.join(dir, 's'), sharedDir: path.join(dir, 'sh'), providers: {demo: provider}});
  services.accounts.saveProvider('demo', {uid: '7', cookie: 'k=1'});
  services.audioSettings.save({allowLowBitrate: true});

  const source = createOnlineSource({audioSettings: services.audioSettings});
  const makeCtx = (route, query) => {
    let body = null, status = 0;
    return {
      ctx: {
        req: {method: 'GET', headers: {}, on() {}, socket: {localPort: 17650}},
        res: {on() {}, writableEnded: false, destroyed: false},
        url: new URL('http://127.0.0.1:17650' + route + (query ? '?' + query : '')),
        route, client: 'virtualdj', slot: 'one', providerName: 'demo', provider, services,
        playback: {create: (entry) => ({id: 'pb12345678', ...entry})},
        json(s, b) { status = s; body = b; },
      },
      result: () => ({status, body}),
    };
  };

  // mark 模式
  const folder = ids.folderPath('one', 'demo', 'playlist', 'p1');
  let call = makeCtx('/folders/items', 'path=' + encodeURIComponent(folder));
  await source.route(call.ctx);
  assert.equal(call.result().status, 200);
  assert.equal(call.result().body.items[1].title, 'Blocked （无版权）');
  assert.equal(call.result().body.items[1].availability, 'unavailable');

  // hide 模式
  services.unavailablePolicy.save({mode: 'hide', autoMatch: false});
  call = makeCtx('/folders/items', 'path=' + encodeURIComponent(folder));
  await source.route(call.ctx);
  assert.equal(call.result().body.total, 1);
  assert.equal(call.result().body.items.length, 1);
  assert.equal(call.result().body.items[0].title, 'Normal');

  // autoMatch 模式通过 stream-url 自动解析 22
  services.unavailablePolicy.save({mode: 'mark', autoMatch: true});
  const uid = ids.uniqueId('one', 'demo', '2');
  call = makeCtx('/stream-url', 'uniqueId=' + encodeURIComponent(uid));
  await source.route(call.ctx);
  assert.equal(call.result().status, 200);
  assert.match(call.result().body.url, /\/v1\/audio\/pb12345678$/);

  services.close();
});

test('panel /panel/v1/unavailable persists settings, triggers sync, and UI never mentions 95% or confidence', async (t) => {
  const dir = tempDir(t, 'dj-unavail-panel-');
  let syncCount = 0;
  const panel = await createPanelServer({
    stateDir: dir,
    onSyncCatalog: async () => { syncCount += 1; return {at: new Date().toISOString()}; },
  });
  t.after(() => panel.close());

  const login = await fetch(panel.url, {redirect: 'manual'});
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const boot = await reqJson(panel.port, '/panel/v1/bootstrap', {headers: {cookie}});
  const csrf = boot.json.data.csrfToken;
  const headers = {
    cookie,
    'content-type': 'application/json',
    origin: 'http://127.0.0.1:' + panel.port,
    'sec-fetch-site': 'same-origin',
    'x-panel-csrf': csrf,
  };

  const initial = await reqJson(panel.port, '/panel/v1/unavailable', {headers: {cookie}});
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.json.data, {mode: 'mark', autoMatch: false});

  const invalid = await reqJson(panel.port, '/panel/v1/unavailable', {
    method: 'PUT', headers, body: JSON.stringify({mode: 'bogus'}),
  });
  assert.equal(invalid.status, 422);

  const updated = await reqJson(panel.port, '/panel/v1/unavailable', {
    method: 'PUT', headers, body: JSON.stringify({mode: 'hide', autoMatch: true}),
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.json.data, {mode: 'hide', autoMatch: true});
  assert.equal(syncCount, 1);

  const reread = await reqJson(panel.port, '/panel/v1/unavailable', {headers: {cookie}});
  assert.deepEqual(reread.json.data, {mode: 'hide', autoMatch: true});

  // 确认面向用户的界面文案不包含“95%”或“置信度”
  const appJs = fs.readFileSync(path.join(__dirname, '../../src/host/panel/public/app.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(__dirname, '../../src/host/panel/public/index.html'), 'utf8');
  assert.doesNotMatch(appJs, /95%|百分之九十五|置信度/);
  assert.doesNotMatch(indexHtml, /95%|百分之九十五|置信度/);
  assert.match(appJs, /无版权曲目处理/);
  assert.match(appJs, /自动匹配并替换为同曲其他可播版本/);
});
