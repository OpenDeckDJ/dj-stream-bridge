'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');

const {createServices} = require('../../src/bridge/service');
const {createSoundCloudGateway} = require('../../src/bridge/gateways/soundcloud');
const {createTidalGateway} = require('../../src/bridge/gateways/tidal');
const {createOnlineSource} = require('../../src/host/catalog/online-source');
const {createPlaybackTable} = require('../../src/host/catalog/playback');
const ids = require('../../src/host/catalog/source-ids');

function createTempScope(t, prefix = 'dj-gw-sec-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const closers = [];
  t.after(async () => {
    for (const fn of closers.reverse()) {
      try { await fn(); } catch {}
    }
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  });
  return {dir, defer: (fn) => closers.push(fn)};
}

function makeMp3(bitrateKbps = 320, fillByte = 0x55, frames = 10) {
  const bitrateIdx = bitrateKbps === 320 ? 0xe : 0x9;
  const frameLen = Math.floor((144 * bitrateKbps * 1000) / 44100);
  const frame = Buffer.alloc(frameLen, fillByte);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = (bitrateIdx << 4) | 0x00;
  frame[3] = 0x00;
  return Buffer.concat(Array.from({length: frames}, () => frame));
}

async function reqJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return {status: res.status, headers: res.headers, body, text};
}

test('SoundCloud 网关支持跨平台 ID 隔离播放、本地文件插件、多候选板块与只读虚拟歌单写保护', async (t) => {
  const {dir, defer} = createTempScope(t);
  const mp3A = makeMp3(320, 0x11, 10);
  const mp3B = makeMp3(320, 0x22, 10);
  const localMp3Path = path.join(dir, 'local-edit.mp3');
  const mp3Local = makeMp3(320, 0x33, 10);
  fs.writeFileSync(localMp3Path, mp3Local);

  const audioSrv = http.createServer((req, res) => {
    const buf = req.url === '/b.mp3' ? mp3B : mp3A;
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': String(buf.length)});
    res.end(buf);
  });
  await new Promise((r) => audioSrv.listen(0, '127.0.0.1', r));
  defer(() => new Promise((r) => { audioSrv.close(r); audioSrv.closeAllConnections?.(); }));
  const audioBase = 'http://127.0.0.1:' + audioSrv.address().port;

  let aPlayCalls = 0, bPlayCalls = 0, localPlayCalls = 0;

  // alpha 与 beta 故意使用相同原始 ID "42"，验证零 ID 碰撞且各走各的播放账号与缓存
  const trackA = {provider: 'alpha', id: '42', title: 'Alpha Track 42', artists: [{id: '1', name: 'Alpha'}], album: {id: '1', title: 'A'}, durationMs: 210000, availability: 'full'};
  const trackB = {provider: 'beta', id: '42', title: 'Beta Track 42', artists: [{id: '2', name: 'Beta'}], album: {id: '2', title: 'B'}, durationMs: 220000, availability: 'full'};
  const trackLocal = {provider: 'localbin', id: 'loc1', title: 'Local Edit', artists: [{id: '3', name: 'Me'}], album: {id: '3', title: 'Edits'}, durationMs: 180000, availability: 'full'};

  const providers = {
    alpha: {
      authKind: 'cookie',
      getTrack: async () => trackA,
      getLikedTracks: async () => ({items: [trackA], total: 1}),
      getUserPlaylists: async () => ({items: [{id: 'pl-real', title: 'Real Playlist', trackCount: 1, owned: true}], total: 1}),
      getPlaylist: async () => ({id: 'pl-real', title: 'Real Playlist', trackCount: 1, owned: true}),
      getPlaylistTracks: async () => ({items: [trackA], total: 1}),
      searchTracks: async () => ({items: [trackA], total: 1}),
      resolvePlayback: async () => { aPlayCalls += 1; return {url: audioBase + '/a.mp3', format: 'mp3', mimeType: 'audio/mpeg', bitrate: 320000}; },
    },
    beta: {
      authKind: 'none',
      getTrack: async () => trackB,
      listFeeds: async () => [
        {id: 'daily', title: 'Beta 日推', kind: 'tracks', auth: 'none'},
        {id: 'artists', title: 'Beta 关注艺人', kind: 'collections', auth: 'none'},
      ],
      readFeed: async (feedId, {itemId}) => {
        if (feedId === 'daily') return {items: [trackB], total: 1};
        if (feedId === 'artists') {
          if (itemId === 'art-1') return {items: [trackB], total: 1};
          return {items: [{id: 'art-1', title: 'DJ Beta', trackCount: 1}], total: 1};
        }
        return {items: [], total: 0};
      },
      searchTracks: async () => ({items: [trackB], total: 1}),
      resolvePlayback: async () => { bPlayCalls += 1; return {url: audioBase + '/b.mp3', format: 'mp3', mimeType: 'audio/mpeg', bitrate: 320000}; },
    },
    localbin: {
      authKind: 'none',
      getTrack: async () => trackLocal,
      listFeeds: async () => [{id: 'edits', title: '本地 Edit', kind: 'tracks', auth: 'none'}],
      readFeed: async () => ({items: [trackLocal], total: 1}),
      searchTracks: async () => ({items: [trackLocal], total: 1}),
      resolvePlayback: async () => { localPlayCalls += 1; return {localFile: localMp3Path, format: 'mp3', mimeType: 'audio/mpeg', bitrate: null}; },
    },
  };

  const services = createServices('crossdj', {stateDir: path.join(dir, 'state'), providers});
  defer(() => services.close());
  services.accounts.saveProvider('alpha', {uid: '100', cookie: 'uin=100'});

  // 配置全套板块编排
  services.sectionRoutes.set('*', 'two', 'stream', {
    mode: 'merge', dedupe: true, sources: [{provider: 'alpha', feed: 'builtin:liked'}, {provider: 'beta', feed: 'daily'}],
  });
  services.sectionRoutes.set('*', 'two', 'uploads', {
    mode: 'single', sources: [{provider: 'localbin', feed: 'edits'}],
  });
  services.sectionRoutes.set('*', 'two', 'featured', {
    mode: 'subfolders', sources: [{provider: 'beta', feed: 'daily', label: '跨平台精选'}],
  });
  services.sectionRoutes.set('*', 'two', 'albums', {
    mode: 'subfolders', sources: [{provider: 'localbin', feed: 'edits', label: '本地合辑'}],
  });
  services.sectionRoutes.set('*', 'two', 'following', {
    mode: 'single', sources: [{provider: 'beta', feed: 'artists'}],
  });
  services.sectionRoutes.set('*', 'two', 'playlists_extra', {
    mode: 'subfolders', sources: [{provider: 'beta', feed: 'daily', label: '置顶虚拟歌单'}],
  });

  const handler = createSoundCloudGateway({services, providerName: 'alpha', audioDir: path.join(dir, 'audio')});
  const server = http.createServer((req, res) => {
    if (req.headers['x-test-client']) req._bridgeClient = req.headers['x-test-client'];
    return handler(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  defer(() => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }));
  const base = 'http://127.0.0.1:' + server.address().port;

  // 1) /me/stream 合并 alpha:42 与 beta:42，分配不同数值 ID 且各自路由到正确插件播放
  const streamRes = await reqJson(base + '/me/stream', {headers: {'x-test-client': 'crossdj'}});
  assert.equal(streamRes.status, 200);
  assert.equal(streamRes.body.collection.length, 2);
  const idA = streamRes.body.collection[0].item.id;
  const idB = streamRes.body.collection[1].item.id;
  assert.notEqual(idA, idB, '同原始 ID 跨插件绝不能撞号');

  const playB = await reqJson(base + '/tracks/soundcloud:tracks:' + idB + '/play', {headers: {'x-test-client': 'crossdj'}});
  assert.equal(playB.status, 200);
  assert.equal(bPlayCalls, 1);
  assert.equal(aPlayCalls, 0);
  const streamBPath = new URL(playB.body.media.http_hq).pathname;
  const bytesB = Buffer.from(await (await fetch(base + streamBPath, {headers: {'x-test-client': 'crossdj'}})).arrayBuffer());
  assert.deepEqual(bytesB, mp3B);

  // 2) /users/me/tracks/uploads 返回本地文件插件曲目，且播放直读本地 MP3 不删原文件
  const upRes = await reqJson(base + '/users/me/tracks/uploads', {headers: {'x-test-client': 'crossdj'}});
  assert.equal(upRes.status, 200);
  assert.equal(upRes.body.collection[0].title, 'Local Edit');
  const locId = upRes.body.collection[0].id;
  const playLoc = await reqJson(base + '/tracks/soundcloud:tracks:' + locId + '/play', {headers: {'x-test-client': 'crossdj'}});
  assert.equal(playLoc.status, 200);
  assert.equal(localPlayCalls, 1);
  const locStreamPath = new URL(playLoc.body.media.http_hq).pathname;
  const bytesLoc = Buffer.from(await (await fetch(base + locStreamPath, {headers: {'x-test-client': 'crossdj'}})).arrayBuffer());
  assert.deepEqual(bytesLoc, mp3Local);
  assert.equal(fs.existsSync(localMp3Path), true);

  // 3) /curation/playlists（精选）、/users/me/likes/playlists（专辑 is_album: true）、/users/me/followings（关注钻取）
  const featRes = await reqJson(base + '/curation/playlists', {headers: {'x-test-client': 'djay'}});
  assert.equal(featRes.body.collection[0].title, '跨平台精选');
  const featTracks = await reqJson(base + '/playlists/' + featRes.body.collection[0].id + '/tracks', {headers: {'x-test-client': 'djay'}});
  assert.equal(featTracks.body.collection[0].title, 'Beta Track 42');

  const albRes = await reqJson(base + '/users/me/likes/playlists', {headers: {'x-test-client': 'djay'}});
  assert.equal(albRes.body.collection[0].is_album, true);

  const folRes = await reqJson(base + '/users/me/followings', {headers: {'x-test-client': 'djay'}});
  assert.equal(folRes.body.collection[0].username, 'DJ Beta');
  const folTracks = await reqJson(base + '/users/' + folRes.body.collection[0].id + '/tracks/uploads', {headers: {'x-test-client': 'djay'}});
  assert.equal(folTracks.body.collection[0].title, 'Beta Track 42');

  // 4) playlists_extra 注入只读虚拟歌单，并拦截 PUT / DELETE 写操作
  const plsRes = await reqJson(base + '/users/me/playlists', {headers: {'x-test-client': 'djay'}});
  assert.equal(plsRes.body.collection[0].title, '置顶虚拟歌单');
  assert.equal(plsRes.body.collection[1].title, 'Real Playlist');
  const mutRes = await reqJson(base + '/playlists/' + plsRes.body.collection[0].id, {
    method: 'DELETE', headers: {'x-test-client': 'djay'},
  });
  assert.equal(mutRes.status, 403);
  assert.equal(mutRes.body.code, 'readonly_collection');
});

test('TIDAL 网关支持 Rising 元数据预匹配无损播放、本地音频、Featured/Albums/Artists/Radio 及 VirtualDJ 跨插件文件夹', async (t) => {
  const {dir, defer} = createTempScope(t);
  const mp3Alpha = makeMp3(320, 0x44, 10);
  const localMp3Path = path.join(dir, 'tidal-local.mp3');
  const mp3Local = makeMp3(320, 0x66, 10);
  fs.writeFileSync(localMp3Path, mp3Local);

  const audioSrv = http.createServer((_req, res) => {
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': String(mp3Alpha.length)});
    res.end(mp3Alpha);
  });
  await new Promise((r) => audioSrv.listen(0, '127.0.0.1', r));
  defer(() => new Promise((r) => { audioSrv.close(r); audioSrv.closeAllConnections?.(); }));
  const audioUrl = 'http://127.0.0.1:' + audioSrv.address().port + '/alpha.mp3';

  let alphaSearches = 0, seenRadioSeed = null;
  const alphaTrack = {provider: 'alpha', id: 'a-777', title: 'Strobe', artists: [{id: '1', name: 'deadmau5'}], album: {id: '1', title: 'FLABN'}, durationMs: 300000, availability: 'full', bpm: 128};
  const localTrack = {provider: 'localbin', id: 'loc-9', title: 'Warehouse Tool', artists: [{id: '9', name: 'Local DJ'}], album: {id: '9', title: 'USB'}, durationMs: 240000, availability: 'full'};

  const providers = {
    alpha: {
      authKind: 'cookie',
      getTrack: async () => alphaTrack,
      getLikedTracks: async () => ({items: [alphaTrack], total: 1}),
      getUserPlaylists: async () => ({items: [], total: 0}),
      searchTracks: async () => { alphaSearches += 1; return {items: [alphaTrack], total: 1}; },
      resolvePlayback: async () => ({url: audioUrl, format: 'mp3', mimeType: 'audio/mpeg', bitrate: 320000}),
    },
    radar: {
      authKind: 'none',
      listFeeds: async () => [
        {id: 'rising', title: '新锐元数据榜', kind: 'tracks', auth: 'none', metadataOnly: true},
        {id: 'radio', title: '种子电台', kind: 'tracks', auth: 'none', metadataOnly: true, requiresSeed: true},
      ],
      readFeed: async (feedId, {seedTrack}) => {
        if (feedId === 'radio') seenRadioSeed = seedTrack;
        return {items: [{id: 'r-1', title: 'Strobe', artists: [{id: '0', name: 'deadmau5'}], album: {id: '0', title: ''}, durationMs: 300000}], total: 1};
      },
      searchTracks: async () => ({items: [], total: 0}),
    },
    localbin: {
      authKind: 'none',
      getTrack: async () => localTrack,
      listFeeds: async () => [{id: 'usb', title: '本地 USB', kind: 'tracks', auth: 'none'}],
      readFeed: async () => ({items: [localTrack], total: 1}),
      searchTracks: async () => ({items: [localTrack], total: 1}),
      resolvePlayback: async () => ({localFile: localMp3Path, format: 'mp3', mimeType: 'audio/mpeg', bitrate: null}),
    },
  };

  const services = createServices('generic', {stateDir: path.join(dir, 'state'), providers});
  defer(() => services.close());
  services.accounts.saveProvider('alpha', {uid: '77', cookie: 'uin=77'});

  services.sectionRoutes.set('*', 'one', 'rising', {
    mode: 'single', matchProvider: 'alpha', sources: [{provider: 'radar', feed: 'rising'}],
  });
  services.sectionRoutes.set('*', 'one', 'featured', {
    mode: 'subfolders', sources: [{provider: 'localbin', feed: 'usb', label: '我的本地精选'}],
  });
  services.sectionRoutes.set('*', 'one', 'albums', {
    mode: 'subfolders', sources: [{provider: 'localbin', feed: 'usb', label: '本地合辑'}],
  });
  services.sectionRoutes.set('*', 'one', 'artists', {
    mode: 'subfolders', sources: [{provider: 'localbin', feed: 'usb', label: 'Local DJ'}],
  });
  services.sectionRoutes.set('*', 'one', 'radio', {
    mode: 'single', matchProvider: 'alpha', sources: [{provider: 'radar', feed: 'radio'}],
  });
  services.sectionRoutes.set('virtualdj', 'one', 'folders', {
    mode: 'subfolders', sources: [{provider: 'localbin', feed: 'usb', label: 'VDJ 本地库'}],
  });

  const tidalGw = createTidalGateway({services, providerName: 'alpha', audioDir: path.join(dir, 'tidal-audio')});
  const server = http.createServer((req, res) => {
    req._bridgeClient = 'djay';
    return tidalGw(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  defer(() => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }));
  const base = 'http://127.0.0.1:' + server.address().port;

  // 1) /v1/rising/new/tracks 触发元数据预匹配并持久化，二次访问零搜索，且可直接播放
  const rising1 = await reqJson(base + '/v1/rising/new/tracks');
  assert.equal(rising1.status, 200);
  assert.equal(rising1.body.items.length, 1);
  assert.equal(rising1.body.items[0].title, 'Strobe');
  assert.equal(alphaSearches, 1);

  const rising2 = await reqJson(base + '/v1/rising/new/tracks');
  assert.equal(rising2.body.items[0].id, rising1.body.items[0].id);
  assert.equal(alphaSearches, 1, '二次读取命中持久化 SQLite，不再重复搜索');

  const pbRising = await reqJson(base + '/v1/tracks/' + rising1.body.items[0].id + '/playbackinfopostpaywall?audioquality=LOSSLESS');
  assert.equal(pbRising.status, 200);
  const manifest = JSON.parse(Buffer.from(pbRising.body.manifest, 'base64').toString('utf8'));
  const streamRes = await fetch(base + new URL(manifest.urls[0]).pathname);
  assert.equal(streamRes.status, 200);
  assert.deepEqual(Buffer.from(await streamRes.arrayBuffer()), mp3Alpha);

  // 2) Featured 虚拟歌单 + 跨插件本地 MP3 播放（不依赖 HTTP 拉流）
  const featRes = await reqJson(base + '/v1/featured/top/playlists');
  assert.equal(featRes.body.items[0].title, '我的本地精选');
  const featItems = await reqJson(base + '/v1/playlists/' + featRes.body.items[0].uuid + '/items');
  assert.equal(featItems.body.items[0].item.title, 'Warehouse Tool');
  const localTid = featItems.body.items[0].item.id;
  const pbLocal = await reqJson(base + '/v1/tracks/' + localTid + '/playbackinfopostpaywall?audioquality=HIGH');
  assert.equal(pbLocal.status, 200);
  const localManifest = JSON.parse(Buffer.from(pbLocal.body.manifest, 'base64').toString('utf8'));
  const localStream = await fetch(base + new URL(localManifest.urls[0]).pathname, {headers: {range: 'bytes=0-127'}});
  assert.equal(localStream.status, 206);
  assert.deepEqual(Buffer.from(await localStream.arrayBuffer()), mp3Local.subarray(0, 128));
  assert.equal(fs.existsSync(localMp3Path), true);

  // 3) Albums / Artists / Track Radio（传递 seedTrack）
  const albRes = await reqJson(base + '/v1/users/1/favorites/albums');
  const albTracks = await reqJson(base + '/v1/albums/' + albRes.body.items[0].item.id + '/tracks');
  assert.equal(albTracks.body.items[0].title, 'Warehouse Tool');

  const artRes = await reqJson(base + '/v1/users/1/favorites/artists');
  const artTop = await reqJson(base + '/v1/artists/' + artRes.body.items[0].item.id + '/toptracks');
  assert.equal(artTop.body.items[0].title, 'Warehouse Tool');

  const radioRes = await reqJson(base + '/v1/tracks/' + rising1.body.items[0].id + '/radio');
  assert.equal(radioRes.body.items.length, 1);
  assert.equal(seenRadioSeed?.title, 'Strobe');

  // 4) VirtualDJ OnlineSource 自定义跨插件文件夹 + 跨插件本地文件播放
  const online = createOnlineSource();
  const playback = createPlaybackTable();
  defer(() => playback.close());
  const vdjSrv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => { res.writeHead(status, {'Content-Type': 'application/json'}); res.end(JSON.stringify(body)); };
    if (url.pathname.startsWith('/v1/audio/')) {
      return online.audio({req, res, url, client: 'virtualdj', playback});
    }
    try {
      await online.route({
        req, res, url, route: url.pathname, client: 'virtualdj', slot: 'one',
        providerName: 'alpha', provider: providers.alpha, services, playback, json,
      });
    } catch (err) {
      json(err.status || 500, {error: err.message, code: err.code});
    }
  });
  await new Promise((r) => vdjSrv.listen(0, '127.0.0.1', r));
  defer(() => new Promise((r) => { vdjSrv.close(r); vdjSrv.closeAllConnections?.(); }));
  const vdjBase = 'http://127.0.0.1:' + vdjSrv.address().port;

  const foldersRes = await reqJson(vdjBase + '/folders');
  assert.equal(foldersRes.status, 200);
  const customFolder = foldersRes.body.items.find((f) => f.name === 'VDJ 本地库');
  assert.ok(customFolder);

  const itemsRes = await reqJson(vdjBase + '/folders/items?path=' + encodeURIComponent(customFolder.path));
  assert.equal(itemsRes.status, 200);
  assert.equal(itemsRes.body.items[0].title, 'Warehouse Tool');
  const vdjUid = itemsRes.body.items[0].uniqueId;
  assert.equal(ids.parseUniqueId(vdjUid).provider, 'localbin');

  const vdjStreamUrl = await reqJson(vdjBase + '/stream-url?uniqueId=' + encodeURIComponent(vdjUid));
  assert.equal(vdjStreamUrl.status, 200);
  const vdjAudio = Buffer.from(await (await fetch(vdjStreamUrl.body.url)).arrayBuffer());
  assert.deepEqual(vdjAudio, mp3Local);

  // 5) 验证 TIDAL /v1/featured 返回 ARCTidalGrouping 数组（含 hasTracks: true）且可按 path 钻取独立合集曲目 + 跨插件 /v1/tracks/:id 详情直查 + 跨插件写入 403 保护
  const tdFeatRoot = await reqJson(base + '/v1/featured');
  assert.equal(tdFeatRoot.status, 200);
  assert.equal(Array.isArray(tdFeatRoot.body), true);
  assert.equal(tdFeatRoot.body[0].hasPlaylists, true);
  assert.equal(tdFeatRoot.body[0].hasTracks, true);
  const tdFeatDrill = await reqJson(base + '/v1/featured/' + encodeURIComponent(tdFeatRoot.body[0].path) + '/tracks');
  assert.equal(tdFeatDrill.status, 200);
  assert.ok(Array.isArray(tdFeatDrill.body.items));

  const foreignTrackDetail = await reqJson(base + '/v1/tracks/' + encodeURIComponent(localTid));
  assert.equal(foreignTrackDetail.status, 200);
  assert.equal(foreignTrackDetail.body.title, 'Warehouse Tool');

  const foreignFavWrite = await reqJson(base + '/v1/users/1/favorites/tracks', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({trackIds: [localTid]}),
  });
  assert.equal(foreignFavWrite.status, 403);
  assert.equal(foreignFavWrite.body.code, 'cross_provider_write_unsupported');
});

test('零配置 defaultSections 自动点亮 djay SoundCloud Demo 精选歌单、Stream origin 解包、Trending 多榜单分类与 Related 电台', async (t) => {
  const {dir, defer} = createTempScope(t);
  const trk1 = {provider: 'auto', id: '101', title: 'Auto Daily', artists: [{id: '1', name: 'DJ Auto'}], album: {id: '1', title: 'A'}, durationMs: 180000, availability: 'full'};
  const trk2 = {provider: 'auto', id: '202', title: 'EDM Banger', artists: [{id: '2', name: 'DJ Top'}], album: {id: '2', title: 'B'}, durationMs: 210000, availability: 'full'};
  const trk3 = {provider: 'auto', id: '303', title: 'Related Gem', artists: [{id: '3', name: 'DJ Sim'}], album: {id: '3', title: 'C'}, durationMs: 200000, availability: 'full'};
  const trkHot = {provider: 'auto', id: '404', title: 'Ballad Number One', artists: [{id: '4', name: 'Pop'}], album: {id: '4', title: 'D'}, durationMs: 200000, availability: 'full'};
  const trkVip = {provider: 'auto', id: '505', title: 'VIP Exclusive Cut', artists: [{id: '5', name: 'VIP'}], album: {id: '5', title: 'E'}, durationMs: 195000, availability: 'full'};
  const trkTrap = {provider: 'auto', id: '606', title: 'Trap Bass Drop', artists: [{id: '6', name: 'Trap'}], album: {id: '6', title: 'F'}, durationMs: 175000, availability: 'full'};
  let seenChildId = null;
  let seenSeedId = null;
  let searchedPlaylistQuery = null;

  const providers = {
    auto: {
      authKind: 'none',
      defaultSections: {
        two: {stream: 'daily', trending: 'charts', featured: 'charts', radio: 'simi'},
      },
      getTrack: async (id) => (String(id) === '101' ? trk1 : trk2),
      getPlaylist: async (id) => ({provider: 'auto', id: String(id), title: 'Trap & Dubstep Bangers', trackCount: 25}),
      getPlaylistTracks: async (id) => (String(id) === 'pl-trap-1' ? {items: [trkTrap], total: 1, limit: 50, offset: 0} : {items: [], total: 0, limit: 50, offset: 0}),
      searchPlaylists: async (query) => {
        searchedPlaylistQuery = query;
        if (/trap/i.test(query)) return {items: [{provider: 'auto', id: 'pl-trap-1', title: 'Trap & Dubstep Bangers', trackCount: 25}], total: 1};
        return {items: [], total: 0};
      },
      listFeeds: async () => [
        {id: 'daily', title: '每日推荐', kind: 'tracks', auth: 'none'},
        {id: 'charts', title: '多榜单合集', kind: 'collections', auth: 'none'},
        {id: 'simi', title: '相似推荐', kind: 'tracks', auth: 'none', requiresSeed: true},
      ],
      readFeed: async (feedId, {childId, seedTrack}) => {
        if (feedId === 'daily') return {items: [trk1], total: 1};
        if (feedId === 'charts') {
          if (childId) {
            seenChildId = childId;
            if (childId === 'edm-chart') return {items: [trk2], total: 1};
            if (childId === 'vip-chart') return {items: [trkVip], total: 1};
            return {items: [trkHot], total: 1};
          }
          return {
            items: [
              {id: 'soar-chart', title: '飙升榜', trackCount: 1},
              {id: 'new-chart', title: '新歌榜', trackCount: 1},
              {id: 'orig-chart', title: '原创榜', trackCount: 1},
              {id: 'hot-chart', title: '热歌榜', trackCount: 1},
              {id: 'edm-chart', title: '电音榜', trackCount: 1},
              {id: 'vip-chart', title: '黑胶VIP爱听榜', trackCount: 1},
            ],
            total: 6,
          };
        }
        if (feedId === 'simi') {
          seenSeedId = seedTrack?.rawId;
          return {items: [trk3], total: 1};
        }
        return {items: [], total: 0};
      },
      searchTracks: async () => ({items: [trk1], total: 1}),
      resolvePlayback: async () => ({url: 'http://127.0.0.1:1/x.mp3'}),
    },
  };

  const services = createServices('generic', {stateDir: path.join(dir, 'state'), providers});
  defer(() => services.close());
  const handler = createSoundCloudGateway({services, providerName: 'auto', audioDir: path.join(dir, 'audio')});
  const server = http.createServer((req, res) => {
    req._bridgeClient = 'djay';
    return handler(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  defer(() => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }));
  const base = 'http://127.0.0.1:' + server.address().port;

  // 1) /me/stream 同时携带 origin / track / item 及顶层 ARCSoundCloudTrack 字段
  const st = await reqJson(base + '/me/stream');
  assert.equal(st.status, 200);
  assert.equal(st.body.collection[0].origin.title, 'Auto Daily');
  assert.equal(st.body.collection[0].title, 'Auto Daily');

  // 2) djay 硬编码 Demo 歌单 ID 按流派语义匹配（961442758 = Festival EDM 命中第 5 项「电音榜」而非第 2 项「新歌榜」；961513921 = Trap & Dubstep 自动搜歌单兜底）
  const demoMeta = await reqJson(base + '/playlists/961442758');
  assert.equal(demoMeta.status, 200);
  assert.equal(demoMeta.body.title, '电音榜');
  assert.equal(seenChildId, 'edm-chart');
  const demoTracks = await reqJson(base + '/playlists/961442758/tracks');
  assert.equal(demoTracks.status, 200);
  assert.equal(demoTracks.body.collection[0].title, 'EDM Banger');

  const trapTracks = await reqJson(base + '/playlists/961513921/tracks');
  assert.equal(trapTracks.status, 200);
  assert.equal(searchedPlaylistQuery, 'Trap Dubstep');
  assert.equal(trapTracks.body.collection[0].title, 'Trap Bass Drop');

  // 3) /trending 返回 categories.music，且支持 djay 真实复数参数 genres= + capitalizedString 大小写 + limit=2 缩略图请求不串回第 1 榜
  const trCat = await reqJson(base + '/trending');
  assert.equal(trCat.body.categories.music.length, 6);
  const trThumb = await reqJson(base + '/trending/music?anonymous_id=abc&genres=' + encodeURIComponent('黑胶 Vip 爱听榜') + '&limit=2');
  assert.equal(seenChildId, 'vip-chart');
  assert.equal(trThumb.body.collection[0].title, 'VIP Exclusive Cut');
  const trEdm = await reqJson(base + '/trending/music?anonymous_id=abc&genres=' + encodeURIComponent('电音榜') + '&limit=200');
  assert.equal(seenChildId, 'edm-chart');
  assert.equal(trEdm.body.collection[0].title, 'EDM Banger');

  // 4) /tracks/:id/related 自动触发 radio Feed 并传入 seedTrack.rawId
  const seedClientNum = st.body.collection[0].origin.id;
  const rel = await reqJson(base + '/tracks/' + seedClientNum + '/related');
  assert.equal(rel.status, 200);
  assert.equal(seenSeedId, '101');
  assert.equal(rel.body.collection[0].title, 'Related Gem');
});

test('Serato 与 rekordbox 7.3 的 SoundCloud 空文件夹映射、分页与 Artist Recommend 协议对齐', async (t) => {
  const {dir, defer} = createTempScope(t);
  const featTrack = {provider: 'alpha', id: 'f1', title: 'Featured Cut', artists: [{id: 'art-9', name: 'DJ Feat'}], album: {id: '1', title: 'F'}, durationMs: 180000, availability: 'full'};
  const albumTrack = {provider: 'alpha', id: 'a1', title: 'Album Cut', artists: [{id: 'art-2', name: 'Album Artist'}], album: {id: '2', title: 'LP'}, durationMs: 190000, availability: 'full'};
  const histTrack = {provider: 'alpha', id: 'h1', title: 'History Cut', artists: [{id: 'art-3', name: 'Hist'}], album: {id: '3', title: 'H'}, durationMs: 170000, availability: 'full'};
  const artTrack = {provider: 'alpha', id: 'r1', title: 'Artist Rec Cut', artists: [{id: 'art-9', name: 'DJ Feat'}], album: {id: '9', title: 'R'}, durationMs: 200000, availability: 'full'};
  const extraTrack = {provider: 'alpha', id: 'e1', title: 'Extra Cut', artists: [{id: 'art-4', name: 'Extra'}], album: {id: '4', title: 'E'}, durationMs: 160000, availability: 'full'};

  const providers = {
    alpha: {
      authKind: 'cookie',
      getTrack: async (id) => (String(id) === 'f1' ? featTrack : albumTrack),
      getLikedTracks: async () => ({items: [featTrack], total: 1}),
      getUserPlaylists: async () => ({items: [{id: 'pl-real', title: 'Real Playlist', trackCount: 1, owned: true}], total: 1}),
      getPlaylist: async () => ({id: 'pl-real', title: 'Real Playlist', trackCount: 1, owned: true}),
      getPlaylistTracks: async () => ({items: [featTrack, extraTrack], total: 2}),
      searchTracks: async () => ({items: [artTrack], total: 1}),
      listFeeds: async () => [
        {id: 'feat-cols', title: '精选合集', kind: 'collections', auth: 'none'},
        {id: 'alb-cols', title: '专辑合集', kind: 'collections', auth: 'none'},
        {id: 'fol-cols', title: '关注合集', kind: 'collections', auth: 'none'},
        {id: 'hist', title: '历史', kind: 'tracks', auth: 'none'},
        {id: 'trend-cols', title: '曲风合集', kind: 'collections', auth: 'none'},
        {id: 'extra-cols', title: '附加歌单', kind: 'collections', auth: 'none'},
        {id: 'artists', title: '艺人曲目', kind: 'collections', auth: 'none'},
      ],
      readFeed: async (feedId, {childId, itemId}) => {
        const child = childId || itemId;
        if (feedId === 'feat-cols') {
          if (child === 'feat-a') return {items: [featTrack], total: 1};
          if (child === 'feat-b') return {items: [extraTrack], total: 1};
          return {items: [
            {id: 'feat-a', title: 'Feat A', trackCount: 0},
            {id: 'feat-b', title: 'Feat B', trackCount: 1},
          ], total: 2};
        }
        if (feedId === 'alb-cols') {
          if (child === 'alb-1') return {items: [albumTrack], total: 1};
          return {items: [{id: 'alb-1', title: 'Night LP', description: 'Album Artist', trackCount: 0, isAlbum: true}], total: 1};
        }
        if (feedId === 'fol-cols') {
          if (child === 'fol-1') return {items: [artTrack], total: 1};
          return {items: [{id: 'fol-1', title: 'Follow DJ', trackCount: 1, isArtist: true}], total: 1};
        }
        if (feedId === 'hist') return {items: [histTrack], total: 1};
        if (feedId === 'trend-cols') {
          if (child) return {items: [featTrack], total: 1};
          return {items: [{id: 'g-house', title: 'House', trackCount: 1}], total: 1};
        }
        if (feedId === 'extra-cols') {
          if (child === 'ex-1') return {items: [extraTrack], total: 1};
          return {items: [{id: 'ex-1', title: 'Pinned Extra', trackCount: 1}], total: 1};
        }
        if (feedId === 'artists') {
          if (child === 'art-9') return {items: [artTrack], total: 1};
          return {items: [{id: 'art-9', title: 'DJ Feat', trackCount: 1, isArtist: true}], total: 1};
        }
        return {items: [], total: 0};
      },
      resolvePlayback: async () => ({url: 'http://127.0.0.1:1/x.mp3'}),
    },
  };

  const services = createServices('generic', {stateDir: path.join(dir, 'state'), providers});
  defer(() => services.close());
  services.accounts.saveProvider('alpha', {uid: '100', cookie: 'uin=100'});
  services.sectionRoutes.set('*', 'two', 'featured', {mode: 'subfolders', sources: [{provider: 'alpha', feed: 'feat-cols'}]});
  services.sectionRoutes.set('*', 'two', 'albums', {mode: 'subfolders', sources: [{provider: 'alpha', feed: 'alb-cols'}]});
  services.sectionRoutes.set('*', 'two', 'following', {mode: 'subfolders', sources: [{provider: 'alpha', feed: 'fol-cols'}]});
  services.sectionRoutes.set('*', 'two', 'history', {mode: 'single', sources: [{provider: 'alpha', feed: 'hist'}]});
  services.sectionRoutes.set('*', 'two', 'trending', {mode: 'subfolders', sources: [{provider: 'alpha', feed: 'trend-cols'}]});
  services.sectionRoutes.set('*', 'two', 'playlists_extra', {mode: 'subfolders', sources: [{provider: 'alpha', feed: 'extra-cols'}]});
  services.sectionRoutes.set('*', 'two', 'liked', {mode: 'single', sources: [{provider: 'alpha', feed: 'builtin:liked'}]});

  const handler = createSoundCloudGateway({services, providerName: 'alpha', audioDir: path.join(dir, 'audio')});
  const server = http.createServer((req, res) => {
    if (req.headers['x-test-client']) req._bridgeClient = req.headers['x-test-client'];
    return handler(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  defer(() => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  const serato = {'x-test-client': 'serato'};
  const rb = {'x-test-client': 'rekordbox'};

  const likes = await reqJson(base + '/users/soundcloud:users:1/likes/playlists?limit=100&linked_partitioning=true', {headers: serato});
  assert.equal(likes.status, 200);
  assert.equal(likes.body.collection.length, 3);
  assert.equal(likes.body.collection[0].title, 'Feat B');
  assert.equal(likes.body.collection[0].is_album, false);
  assert.equal(likes.body.collection[1].title, 'Feat A');
  assert.ok(likes.body.collection[1].track_count > 0);
  assert.equal(likes.body.collection[2].is_album, true);
  assert.equal(likes.body.collection[2].user.username, 'Album Artist');
  assert.ok(likes.body.collection[2].track_count > 0);
  const albumTracks = await reqJson(base + '/playlists/' + likes.body.collection[2].id + '/tracks', {headers: serato});
  assert.equal(albumTracks.body.collection[0].title, 'Album Cut');

  const recent = await reqJson(base + '/recently-played/tracks?client_id=x', {headers: rb});
  assert.equal(recent.status, 200);
  assert.equal(Array.isArray(recent.body), true);
  assert.equal(recent.body[0].urn.startsWith('soundcloud:tracks:'), true);
  assert.equal(typeof recent.body[0].played_at, 'number');

  const fol = await reqJson(base + '/users/soundcloud:users:100/followings', {headers: rb});
  assert.equal(fol.body.collection[0].username, 'Follow DJ');

  const liked = await reqJson(base + '/me/likes/tracks', {headers: rb});
  const artistId = liked.body.collection[0].user.id;
  const uploads = await reqJson(base + '/users/' + artistId + '/tracks/uploads', {headers: rb});
  assert.equal(uploads.body.collection[0].title, 'Artist Rec Cut');

  const me = await reqJson(base + '/me', {headers: rb});
  const meUrn = me.body.urn || ('soundcloud:users:' + me.body.id);
  const myPls = await reqJson(base + '/users/' + meUrn + '/playlists', {headers: rb});
  assert.equal(myPls.body.collection[0].title, 'Pinned Extra');
  assert.equal(myPls.body.collection[1].title, 'Real Playlist');
  assert.equal(myPls.body.next_href, null);

  const seratoPls = await reqJson(base + '/me/playlists?limit=100&linked_partitioning=true', {headers: serato});
  assert.equal(seratoPls.body.collection[0].title, 'Real Playlist');
  assert.equal(seratoPls.body.collection[1].title, 'Pinned Extra');
  assert.equal(seratoPls.body.next_href, null);

  const trend = await reqJson(base + '/trending', {headers: rb});
  assert.deepEqual(trend.body.categories.audio, []);
  assert.equal(trend.body.collection.length, 0);
  assert.equal(trend.body.categories.music[0], 'House');

  const realList = await reqJson(base + '/users/me/playlists', {headers: rb});
  const realId = realList.body.collection.find((row) => row.title === 'Real Playlist').id;
  const paged = await reqJson(base + '/playlists/soundcloud:playlists:' + realId + '?limit=1&offset=0', {headers: rb});
  assert.equal(paged.status, 200);
  assert.equal(Array.isArray(paged.body.tracks), true);
  assert.equal(paged.body.tracks.length, 1);
  assert.ok(paged.body.next_href);

  const free = await reqJson(base + '/playlists/soundcloud:playlists:424242?limit=1&offset=0', {headers: rb});
  assert.equal(free.status, 200);
  assert.equal(free.body.tracks[0].title, 'Featured Cut');
  assert.ok(Object.prototype.hasOwnProperty.call(free.body, 'next_href'));
});

test('Serato 与 rekordbox 7.3 的 TIDAL Tidal for DJs、Albums、My Mix、Recommend 与 Featured 协议对齐', async (t) => {
  const {dir, defer} = createTempScope(t);
  const featTrack = {provider: 'alpha', id: 'tf1', title: 'Editorial Cut', artists: [{id: '0025NhlN2yWrP4', name: 'Singer Mid'}], album: {id: '1', title: 'E'}, durationMs: 180000, availability: 'full'};
  const albumTrack = {provider: 'alpha', id: 'ta1', title: 'Album Track', artists: [{id: '0', name: 'ZeroId Artist A'}], album: {id: '2', title: 'LP'}, durationMs: 190000, availability: 'full'};
  const mixTrack = {provider: 'alpha', id: 'tm1', title: 'Mix Track', artists: [{id: '0', name: 'ZeroId Artist B'}], album: {id: '3', title: 'M'}, durationMs: 200000, availability: 'full'};
  const recTrack = {provider: 'alpha', id: 'tr1', title: 'Radio Cut', artists: [{id: '13', name: 'Radio Singer'}], album: {id: '4', title: 'R'}, durationMs: 210000, availability: 'full'};
  const artTrack = {provider: 'alpha', id: 'tt1', title: 'Top Cut', artists: [{id: '0025NhlN2yWrP4', name: 'Singer Mid'}], album: {id: '5', title: 'T'}, durationMs: 170000, availability: 'full'};

  const providers = {
    alpha: {
      authKind: 'cookie',
      getTrack: async () => featTrack,
      getLikedTracks: async () => ({items: [featTrack], total: 1}),
      getUserPlaylists: async () => ({items: [], total: 0}),
      searchTracks: async () => ({items: [artTrack], total: 1}),
      listFeeds: async () => [
        {id: 'feat-cols', title: '精选', kind: 'collections', auth: 'none'},
        {id: 'alb-cols', title: '专辑', kind: 'collections', auth: 'none'},
        {id: 'mix-cols', title: '混音', kind: 'collections', auth: 'none'},
        {id: 'radio', title: '电台', kind: 'tracks', auth: 'none'},
        {id: 'artists', title: '艺人', kind: 'collections', auth: 'none'},
      ],
      readFeed: async (feedId, {childId, itemId}) => {
        const child = childId || itemId;
        if (feedId === 'feat-cols') {
          if (child === 'ed-1') return {items: [featTrack], total: 1};
          if (child === 'ed-2') return {items: [mixTrack], total: 1};
          return {items: [
            {id: 'ed-1', title: 'Editorial One', trackCount: 1},
            {id: 'ed-2', title: 'Editorial Two', trackCount: 1},
          ], total: 2};
        }
        if (feedId === 'alb-cols') {
          if (child === 'alb-1') return {items: [albumTrack], total: 1};
          return {items: [{id: 'alb-1', title: 'Cold LP', description: 'Album Singer', trackCount: 0}], total: 1};
        }
        if (feedId === 'mix-cols') {
          if (child === 'mx-1') return {items: [mixTrack], total: 1};
          return {items: [{id: 'mx-1', title: 'My Mix 1', description: 'Daily blend', trackCount: 1}], total: 1};
        }
        if (feedId === 'radio') return {items: [recTrack], total: 1};
        if (feedId === 'artists') {
          if (child === '0025NhlN2yWrP4') return {items: [artTrack], total: 1};
          return {items: [], total: 0};
        }
        return {items: [], total: 0};
      },
      resolvePlayback: async () => ({url: 'http://127.0.0.1:1/x.mp3'}),
    },
  };

  const services = createServices('generic', {stateDir: path.join(dir, 'state'), providers});
  defer(() => services.close());
  services.accounts.saveProvider('alpha', {uid: '77', cookie: 'uin=77'});
  services.sectionRoutes.set('*', 'one', 'featured', {mode: 'subfolders', sources: [{provider: 'alpha', feed: 'feat-cols'}]});
  services.sectionRoutes.set('*', 'one', 'albums', {mode: 'subfolders', sources: [{provider: 'alpha', feed: 'alb-cols'}]});
  services.sectionRoutes.set('*', 'one', 'mymix', {mode: 'subfolders', sources: [{provider: 'alpha', feed: 'mix-cols'}]});
  services.sectionRoutes.set('*', 'one', 'radio', {mode: 'single', sources: [{provider: 'alpha', feed: 'radio'}]});
  services.sectionRoutes.set('*', 'one', 'liked', {mode: 'single', sources: [{provider: 'alpha', feed: 'builtin:liked'}]});

  const startTidal = async (client) => {
    const gw = createTidalGateway({services, providerName: 'alpha', audioDir: path.join(dir, 'tidal-audio')});
    const server = http.createServer((req, res) => {
      req._bridgeClient = client;
      return gw(req, res);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    defer(() => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }));
    return 'http://127.0.0.1:' + server.address().port;
  };

  const seratoBase = await startTidal('serato');
  const ed = await reqJson(seratoBase + '/v1/playlists/2a943025-3673-4599-b62b-12c9614c0c05');
  assert.equal(ed.status, 200);
  assert.equal(ed.body.title, 'Editorial One');
  assert.ok(ed.body.numberOfTracks > 0);
  const edItems = await reqJson(seratoBase + '/v1/playlists/2a943025-3673-4599-b62b-12c9614c0c05/items');
  assert.equal(edItems.body.items[0].item.title, 'Editorial Cut');
  const missing = await reqJson(seratoBase + '/v1/playlists/406948b1-a8d4-493d-9672-90df47580540');
  assert.equal(missing.status, 404);

  const albFav = await reqJson(seratoBase + '/v1/users/1/favorites/albums');
  const album = albFav.body.items[0].item;
  assert.equal(Number.isInteger(album.id) && album.id > 0 && album.id <= 2147483647, true);
  assert.equal(Number.isInteger(album.numberOfTracks) && album.numberOfTracks > 0, true);
  assert.equal(album.artist.name, 'Album Singer');

  const coldBase = await startTidal('serato');
  const coldTracks = await reqJson(coldBase + '/v1/albums/' + album.id + '/tracks');
  assert.equal(coldTracks.body.items[0].title, 'Album Track');

  const rbBase = await startTidal('rekordbox');
  const mixes = await reqJson(rbBase + '/v1/mixes/daily/track');
  assert.equal(Array.isArray(mixes.body), true);
  assert.equal(mixes.body[0].title, 'My Mix 1');
  const mixItems = await reqJson(rbBase + '/v1/mixes/' + mixes.body[0].id + '/items');
  assert.equal(mixItems.body.items[0].item.title, 'Mix Track');
  const rbAlbTracks = await reqJson(rbBase + '/v1/albums/' + album.id + '/tracks');
  assert.notEqual(rbAlbTracks.body.items[0].artist.id, mixItems.body.items[0].item.artist.id);

  const liked = await reqJson(rbBase + '/v1/users/1/favorites/tracks');
  const seedId = liked.body.items[0].item.id;
  const recs = await reqJson(rbBase + '/v1/tracks/' + seedId + '/recommendations');
  assert.equal(recs.body.items[0].type, 'track');
  assert.equal(recs.body.items[0].track.title, 'Radio Cut');
  assert.equal(recs.body.items[0].item, undefined);

  const artistId = liked.body.items[0].item.artist.id;
  assert.equal(Number.isInteger(artistId) && artistId > 0, true);
  const top = await reqJson(rbBase + '/v1/artists/' + artistId + '/toptracks');
  assert.equal(top.body.items[0].title, 'Top Cut');

  const rbFeat = await reqJson(rbBase + '/v1/featured');
  assert.equal(rbFeat.body[0].hasPlaylists, false);
  assert.equal(rbFeat.body[0].hasTracks, true);

  const djayBase = await startTidal('djay');
  const djayFeat = await reqJson(djayBase + '/v1/featured');
  assert.equal(djayFeat.body[0].hasPlaylists, true);
});

test('TIDAL 与 SoundCloud 次级板块遇到上游临时限流/502 时优雅降级为空页，登录失效仍严格返回 401', async (t) => {
  const {dir, defer} = createTempScope(t);
  let failCode = 'UPSTREAM_ERROR';
  const providers = {
    flaky: {
      authKind: 'cookie',
      defaultSections: {
        one: {artists: 'artists', albums: 'albums', genres: 'genres', moods: 'moods', featured: 'featured', mymix: 'mymix'},
        two: {following: 'artists'},
      },
      listFeeds: async () => [
        {id: 'artists', title: '歌手', kind: 'collections', auth: 'required'},
        {id: 'albums', title: '专辑', kind: 'collections', auth: 'required'},
        {id: 'genres', title: '流派', kind: 'collections', auth: 'optional'},
        {id: 'moods', title: '心情', kind: 'collections', auth: 'optional'},
        {id: 'featured', title: '精选', kind: 'collections', auth: 'optional'},
        {id: 'mymix', title: '推荐', kind: 'collections', auth: 'optional'},
      ],
      readFeed: async () => {
        throw Object.assign(new Error('upstream ' + failCode), {code: failCode, status: failCode === 'LOGIN_REQUIRED' ? 401 : 502});
      },
      getUserPlaylists: async () => ({items: [{id: 'pl-1', title: '核心歌单', trackCount: 1}], total: 1}),
      getPlaylistTracks: async () => ({items: [], total: 0}),
      getLikedTracks: async () => ({items: [], total: 0}),
      resolvePlayback: async () => ({url: 'http://127.0.0.1:1/x.mp3'}),
    },
  };

  const services = createServices('generic', {stateDir: path.join(dir, 'state'), providers});
  defer(() => services.close());
  services.accounts.saveProvider('flaky', {uid: '77', cookie: 'uin=77'});

  const gw = createTidalGateway({services, providerName: 'flaky', audioDir: path.join(dir, 'tidal-audio')});
  const server = http.createServer((req, res) => { req._bridgeClient = 'rekordbox'; return gw(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  defer(() => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }));
  const base = 'http://127.0.0.1:' + server.address().port;

  // 上游 502 / 429 临时错误时，次级板块优雅降级 200 空页，不影响 rekordbox 正常加载歌单
  for (const code of ['UPSTREAM_ERROR', 'UPSTREAM_RISK_CONTROL']) {
    failCode = code;
    const art = await reqJson(base + '/v1/users/1/favorites/artists');
    assert.equal(art.status, 200);
    assert.deepEqual(art.body.items, []);
    const alb = await reqJson(base + '/v1/users/1/favorites/albums');
    assert.equal(alb.status, 200);
    assert.deepEqual(alb.body.items, []);
    const gen = await reqJson(base + '/v1/genres');
    assert.equal(gen.status, 200);
    assert.deepEqual(gen.body, []);
    const feat = await reqJson(base + '/v1/featured');
    assert.equal(feat.status, 200);
    assert.deepEqual(feat.body, []);
    const mix = await reqJson(base + '/v1/mixes/daily/track');
    assert.equal(mix.status, 200);
    assert.deepEqual(mix.body, []);
  }

  // 登录失效仍严格返回 401
  failCode = 'LOGIN_REQUIRED';
  const unauth = await reqJson(base + '/v1/users/1/favorites/artists');
  assert.equal(unauth.status, 401);

  // SoundCloud /me/followings 同样在临时上游异常时优雅降级 200，登录失效返回 401
  const scGw = createSoundCloudGateway({services, providerName: 'flaky', audioDir: path.join(dir, 'sc-audio')});
  const scServer = http.createServer((req, res) => { req._bridgeClient = 'serato'; return scGw(req, res); });
  await new Promise((r) => scServer.listen(0, '127.0.0.1', r));
  defer(() => new Promise((r) => { scServer.close(r); scServer.closeAllConnections?.(); }));
  const scBase = 'http://127.0.0.1:' + scServer.address().port;

  failCode = 'UPSTREAM_RISK_CONTROL';
  const scFollow = await reqJson(scBase + '/me/followings');
  assert.equal(scFollow.status, 200);
  assert.deepEqual(scFollow.body.collection, []);

  failCode = 'LOGIN_REQUIRED';
  const scUnauth = await reqJson(scBase + '/me/followings');
  assert.equal(scUnauth.status, 401);
});
