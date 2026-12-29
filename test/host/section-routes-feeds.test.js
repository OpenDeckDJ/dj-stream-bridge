'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {test} = require('node:test');

const {createSectionRoutesStore} = require('../../src/host/section-routes');
const {createFeedMatcher} = require('../../src/host/catalog/feed-matcher');
const {createFeedEngine} = require('../../src/host/catalog/feeds');
const {withAudioFile, verifiedPlayback, resolveLocalAudioPath} = require('../../src/host/catalog/audio-file');
const {createAudioSettingsStore} = require('../../src/host/catalog/audio-settings');
const {loadPlugin, buildRegistry} = require('../../src/host/plugins');
const {createEntryModuleRegistry} = require('../../src/host/entries');
const {createPanelServer} = require('../../src/host/panel/server');
const {createSeratoIds} = require('../../src/host/catalog/serato-ids');
const ids = require('../../src/host/catalog/source-ids');

function createTempScope(t, prefix = 'dj-sec-') {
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

function tempDir(t, prefix = 'dj-sec-') {
  return createTempScope(t, prefix).dir;
}

function makeMinimalMp3(bitrateKbps = 320, frames = 8) {
  const bitrateIdx = bitrateKbps === 320 ? 0xe : 0x9; // 320k or 128k (MPEG1 Layer III)
  const frameLen = Math.floor((144 * bitrateKbps * 1000) / 44100);
  const frame = Buffer.alloc(frameLen, 0x55);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = (bitrateIdx << 4) | 0x00; // 44100 Hz, no padding
  frame[3] = 0x00;
  return Buffer.concat(Array.from({length: frames}, () => frame));
}

function panelReq(port, {method = 'GET', route = '/', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({hostname: '127.0.0.1', port, path: route, method, headers}, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({status: res.statusCode, headers: res.headers, json, text});
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

test('section-routes 存储支持精确与通配回退、热重载、引用插件统计与参数校验', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'section-routes.json');
  const a = createSectionRoutesStore(file);
  const b = createSectionRoutesStore(file);

  assert.equal(a.resolve('djay', 'two', 'stream'), null);
  assert.throws(() => a.set('djay', 'two', 'stream', {mode: 'bad', sources: [{provider: 'alpha', feed: 'daily'}]}), {code: 'BAD_SECTION_ROUTE'});
  assert.throws(() => a.set('djay', 'two', 'stream', {mode: 'single', sources: []}), {code: 'BAD_SECTION_ROUTE'});

  a.set('*', 'two', 'stream', {
    mode: 'merge',
    dedupe: true,
    limitPerSource: 100,
    matchProvider: 'alpha',
    sources: [
      {provider: 'alpha', feed: 'daily', label: '日推'},
      {provider: 'beta', feed: 'builtin:liked'},
    ],
  });
  const wildHit = b.resolve('crossdj', 'two', 'stream');
  assert.ok(wildHit);
  assert.equal(wildHit.wildcard, true);
  assert.equal(wildHit.route.mode, 'merge');
  assert.deepEqual([...b.referencedProviders({slot: 'two'})].sort(), ['alpha', 'beta']);

  a.set('djay', 'two', 'stream', {mode: 'single', sources: [{provider: 'gamma', feed: 'local'}]});
  const exactHit = b.resolve('djay', 'two', 'stream');
  assert.equal(exactHit.wildcard, false);
  assert.equal(exactHit.route.sources[0].provider, 'gamma');
  assert.equal(b.resolve('crossdj', 'two', 'stream').wildcard, true);

  a.set('djay', 'two', 'stream', null);
  assert.equal(b.resolve('djay', 'two', 'stream').wildcard, true);
});

test('本地音频文件直读经过完整性与码率校验，且绝不删除或移动原始文件', async (t) => {
  const dir = tempDir(t);
  const cacheDir = path.join(dir, 'cache');
  fs.mkdirSync(cacheDir, {recursive: true});
  const srcFile = path.join(dir, 'track-320.mp3');
  const mp3Buf = makeMinimalMp3(320, 12);
  fs.writeFileSync(srcFile, mp3Buf);

  assert.equal(resolveLocalAudioPath({localFile: srcFile}).file, srcFile);
  assert.equal(resolveLocalAudioPath({url: pathToFileURL(srcFile).href}).file, srcFile);
  assert.equal(resolveLocalAudioPath({localFile: srcFile, trial: true}), null);

  let seen = null;
  await withAudioFile({localFile: srcFile}, {dir: cacheDir, level: 'exhigh', allowLow: false}, async (audio) => {
    seen = {format: audio.format, bitrate: audio.bitrate, bytes: audio.bytes, file: audio.file, fingerprint: audio.fingerprint};
    assert.notEqual(audio.file, srcFile);
  });
  assert.equal(seen.format, 'mp3');
  assert.equal(seen.bitrate, 320000);
  assert.equal(seen.bytes, mp3Buf.length);
  assert.equal(fs.existsSync(srcFile), true);
  assert.deepEqual(fs.readFileSync(srcFile), mp3Buf);

  const settings = createAudioSettingsStore(path.join(dir, 'audio.json'));
  let verifiedFile = null;
  await verifiedPlayback({localFile: srcFile}, settings, (src, file) => {
    verifiedFile = {url: src.url, format: src.format, fileExists: fs.existsSync(file)};
  });
  assert.equal(verifiedFile.format, 'mp3');
  assert.equal(verifiedFile.fileExists, true);
  assert.equal(fs.existsSync(srcFile), true);
});

test('SQLite 持久化元数据预匹配引擎锁定精确结果、跳过二次搜索并支持清空重匹配', async (t) => {
  const {dir, defer} = createTempScope(t);
  const matcher = createFeedMatcher({dbPath: path.join(dir, 'feed-matches.sqlite')});
  defer(() => matcher.close());

  let searches = 0;
  const targetProvider = {
    async searchTracks(q) {
      searches += 1;
      if (String(q).toLowerCase().includes('one more time')) {
        return {
          items: [
            {id: 'live-1', provider: 'alpha', title: 'One More Time (Live)', artists: [{id: '1', name: 'Daft Punk'}], album: {id: '1', title: 'Alive'}, durationMs: 320000, availability: 'full'},
            {id: 'orig-99', provider: 'alpha', title: 'One More Time', artists: [{id: '1', name: 'Daft Punk'}], album: {id: '2', title: 'Discovery', cover: 'https://img.example/1.jpg'}, durationMs: 320000, availability: 'full'},
          ],
          total: 2,
        };
      }
      return {items: [], total: 0};
    },
  };

  const input = [
    {id: 'meta-1', provider: 'radar', title: 'One More Time', artists: [{id: '0', name: 'Daft Punk'}], album: {id: '0', title: 'Discovery'}, durationMs: 320000, metadataOnly: true},
    {id: 'meta-2', provider: 'radar', title: 'Nonexistent Rare Track', artists: [{id: '0', name: 'Nobody'}], album: {id: '0', title: ''}, durationMs: 200000, metadataOnly: true},
  ];

  const first = await matcher.resolveTrackBatch('radar', input, 'alpha', {provider: targetProvider});
  assert.equal(searches, 2);
  assert.equal(first[0].id, 'orig-99');
  assert.equal(first[0].provider, 'alpha');
  assert.equal(first[0].availability, 'full');
  assert.ok(first[0]._matchedFrom.confidence >= 0.95);
  assert.equal(first[1].availability, 'unavailable');

  // 二次读取 100% 命中 SQLite 持久化记录，零搜索
  const second = await matcher.resolveTrackBatch('radar', input, 'alpha', {provider: targetProvider});
  assert.equal(searches, 2);
  assert.equal(second[0].id, 'orig-99');
  assert.equal(matcher.stats().matched, 1);
  assert.equal(matcher.stats().unmatched, 1);

  const cleared = matcher.clear({sourceProvider: 'radar'});
  assert.equal(cleared.deleted, 2);
  assert.equal(matcher.stats().matched, 0);
});

test('Feed 组合器支持 builtin 源、单源、首页锁定 fallback、有界去重 merge 与 subfolders 虚拟歌单', async (t) => {
  const {dir, defer} = createTempScope(t);
  const matcher = createFeedMatcher({dbPath: path.join(dir, 'fm.sqlite')});
  const routes = createSectionRoutesStore(path.join(dir, 'routes.json'));
  defer(() => matcher.close());

  const makeTrack = (provider, id, title, artist = 'DJ A') => ({
    provider, id, title, artists: [{id: '1', name: artist}], album: {id: '1', title: 'Alb'}, durationMs: 200000, availability: 'full',
  });

  const providers = {
    alpha: {
      chartPlaylistId: 'chart-a',
      getLikedTracks: async () => ({items: [makeTrack('alpha', 'a1', 'Shared Hit', 'Artist X'), makeTrack('alpha', 'a2', 'Alpha Exclusive', 'Artist A')], total: 2}),
      getPlaylistTracks: async () => ({items: [makeTrack('alpha', 'c1', 'Chart Song', 'Artist C')], total: 1}),
      getUserPlaylists: async () => ({items: [{id: 'pl-a', title: 'Alpha Set', trackCount: 1}], total: 1}),
      searchTracks: async () => ({items: [makeTrack('alpha', 'm-1', 'Meta Song', 'Artist M')], total: 1}),
      resolvePlayback: async () => ({url: 'https://example.invalid/a.mp3'}),
    },
    beta: {
      listFeeds: async () => [{id: 'daily', title: 'Beta 每日推荐', kind: 'tracks', auth: 'none'}],
      readFeed: async (feedId, {limit, offset}) => {
        if (feedId === 'daily') {
          const all = [makeTrack('beta', 'b1', 'Shared Hit', 'Artist X'), makeTrack('beta', 'b2', 'Beta Fresh', 'Artist B')];
          return {items: all.slice(offset, offset + limit), total: all.length};
        }
        return {items: [], total: 0};
      },
      resolvePlayback: async () => ({url: 'https://example.invalid/b.mp3'}),
    },
    empty: {
      listFeeds: async () => [{id: 'none', title: '空源', kind: 'tracks', auth: 'none'}],
      readFeed: async () => ({items: [], total: 0}),
    },
    radar: {
      listFeeds: async () => [{id: 'top', title: '纯元数据榜', kind: 'tracks', auth: 'none', metadataOnly: true}],
      readFeed: async () => ({items: [{id: 'r1', title: 'Meta Song', artists: [{id: '0', name: 'Artist M'}], album: {id: '0', title: ''}, durationMs: 200000}], total: 1}),
    },
  };

  const services = {
    providerNames: Object.keys(providers),
    authKindOf: (name) => (name === 'alpha' ? 'cookie' : 'none'),
    chartIdOf: (name) => providers[name]?.chartPlaylistId || null,
    curatedIdsOf: () => [],
    accountFor: async (name) => ({authenticated: true, account: {uid: 'u-' + name, cookie: 'k=1'}, accountRevision: 'rev1'}),
    withAccount: (_acc, fn) => fn(),
    servicesFor: (name) => ({provider: providers[name]}),
  };

  const engine = createFeedEngine({services, feedMatcher: matcher, sectionRoutes: routes});

  // 1) builtin + declared feeds discovery
  const allFeeds = await engine.listAllFeeds();
  assert.ok(allFeeds.alpha.some((f) => f.id === 'builtin:liked' && f.builtin));
  assert.ok(allFeeds.alpha.some((f) => f.id === 'builtin:chart' && f.builtin));
  assert.ok(allFeeds.beta.some((f) => f.id === 'daily' && !f.builtin));

  // 2) fallback skips empty source and pins beta on page 1 so page 2 stays pinned to beta
  const fbRes1 = await engine.executeSectionRoute({
    client: 'djay', slot: 'two', section: 'stream', routeRevision: 1, primaryProvider: 'alpha',
    route: {mode: 'fallback', sources: [{provider: 'empty', feed: 'none'}, {provider: 'beta', feed: 'daily'}]},
    limit: 1, offset: 0,
  });
  assert.equal(fbRes1.activeSource.provider, 'beta');
  assert.equal(fbRes1.items[0].id, 'b1');
  const fbRes2 = await engine.executeSectionRoute({
    client: 'djay', slot: 'two', section: 'stream', routeRevision: 1, primaryProvider: 'alpha',
    route: {mode: 'fallback', sources: [{provider: 'empty', feed: 'none'}, {provider: 'beta', feed: 'daily'}]},
    limit: 1, offset: 1,
  });
  assert.equal(fbRes2.activeSource.provider, 'beta');
  assert.equal(fbRes2.items[0].id, 'b2');

  // 3) merge deduplicates 'Shared Hit' across alpha + beta and paginates deterministically
  const mergeRes = await engine.executeSectionRoute({
    client: 'djay', slot: 'two', section: 'trending', routeRevision: 2, primaryProvider: 'alpha',
    route: {mode: 'merge', dedupe: true, labelPrefix: true, sources: [
      {provider: 'alpha', feed: 'builtin:liked', label: 'A'},
      {provider: 'beta', feed: 'daily', label: 'B'},
    ]},
    limit: 10, offset: 0,
  });
  assert.equal(mergeRes.total, 3);
  assert.deepEqual(mergeRes.items.map((x) => x.title), ['[A] Shared Hit', '[A] Alpha Exclusive', '[B] Beta Fresh']);

  // 4) subfolders wraps tracks feed into virtual collection & reads children independently
  const subRes = await engine.executeSectionRoute({
    client: 'djay', slot: 'two', section: 'featured', routeRevision: 3, primaryProvider: 'alpha',
    route: {mode: 'subfolders', sources: [{provider: 'beta', feed: 'daily', label: '每日精选'}, {provider: 'radar', feed: 'top', label: '元数据榜'}]},
    limit: 10, offset: 0,
  });
  assert.equal(subRes.kind, 'collections');
  assert.equal(subRes.items.length, 2);
  assert.equal(subRes.items[0].title, '每日精选');
  const childTracks = await engine.readVirtualCollectionTracks(subRes.items[1].id, {
    client: 'djay', slot: 'two', primaryProvider: 'alpha', matchProvider: 'alpha', limit: 10, offset: 0,
  });
  assert.equal(childTracks.items.length, 1);
  assert.equal(childTracks.items[0].id, 'm-1');
  assert.equal(childTracks.items[0].provider, 'alpha');
});

test('示例插件 local-folder-plugin 与 custom-feed-plugin 通过宿主校验，且 serato-ids 与 source-ids 扩展正常', async (t) => {
  const {dir, defer} = createTempScope(t);
  const musicDir = path.join(dir, 'music');
  const subDir = path.join(musicDir, 'House');
  fs.mkdirSync(subDir, {recursive: true});
  const mp3File = path.join(subDir, 'DJ Test - Club Anthem.mp3');
  fs.writeFileSync(mp3File, makeMinimalMp3(320, 6));

  const prevEnv = process.env.DJ_LOCAL_MUSIC_DIR;
  process.env.DJ_LOCAL_MUSIC_DIR = musicDir;
  defer(() => {
    if (prevEnv === undefined) delete process.env.DJ_LOCAL_MUSIC_DIR;
    else process.env.DJ_LOCAL_MUSIC_DIR = prevEnv;
  });

  const localLoaded = loadPlugin(path.resolve(__dirname, '../../examples/local-folder-plugin.js'), {fresh: true});
  const localProv = buildRegistry([localLoaded], {})['local-folder'];
  const localFeeds = await localProv.listFeeds();
  assert.equal(localFeeds.length, 2);
  const all = await localProv.readFeed('all', {limit: 10, offset: 0});
  assert.equal(all.total, 1);
  assert.equal(all.items[0].title, 'Club Anthem');
  assert.equal(all.items[0].artists[0].name, 'DJ Test');
  const pb = await localProv.resolvePlayback(all.items[0].id);
  assert.equal(pb.localFile, mp3File);

  const customLoaded = loadPlugin(path.resolve(__dirname, '../../examples/custom-feed-plugin.js'), {fresh: true});
  const customProv = buildRegistry([customLoaded], {})['custom-feed-demo'];
  const customFeeds = await customProv.listFeeds();
  assert.equal(customFeeds.some((f) => f.id === 'warmup' && f.metadataOnly === true), true);
  assert.equal(typeof customProv.searchTracks, 'function');

  // serato-ids lookup across providers
  const idMap = createSeratoIds(path.join(dir, 'ids'));
  defer(() => idMap.close());
  const idA = idMap.clientId('alpha', '42');
  const idB = idMap.clientId('beta', '42');
  assert.notEqual(idA, idB);
  assert.deepEqual(idMap.lookup(idA), {provider: 'alpha', raw: '42'});
  assert.deepEqual(idMap.lookup(idB), {provider: 'beta', raw: '42'});

  // source-ids feed folder path round-trip
  const fPath = ids.folderPath('one', 'alpha', 'feed', 'vf:demo');
  assert.deepEqual(ids.parseFolderPath(fPath), {slot: 'one', provider: 'alpha', kind: 'feed', rawFeedId: 'vf:demo'});
});

test('defaultSections 支持数组、对象与 clients 覆盖，并保持 defaultFeedForSection 兼容', () => {
  const providers = {
    alpha: {
      defaultSections: {
        one: {
          featured: ['daily', 'charts'],
          liked: 'liked-feed',
          radio: {
            mode: 'merge',
            sources: [{provider: 'alpha', feed: 'simi'}, {feed: 'daily', label: 'Daily'}],
            limitPerSource: 80,
            labelPrefix: true,
          },
        },
        two: {featured: 'daily'},
        global_sec: 'global-feed',
        clients: {
          client_a: {two: {featured: ['daily', 'rising']}, client_sec: 'client-feed'},
          client_b: {one: {liked: false}},
        },
      },
    },
  };
  const engine = createFeedEngine({
    services: {
      providerNames: ['alpha'],
      servicesFor: (name) => ({provider: providers[name]}),
    },
  });

  assert.equal(engine.defaultFeedForSection('alpha', 'one', 'liked'), 'liked-feed');
  assert.equal(engine.defaultFeedForSection('alpha', 'one', 'featured'), 'daily');
  const featured = engine.defaultRouteForSection('alpha', 'one', 'featured');
  assert.equal(featured.mode, 'subfolders');
  assert.equal(featured.limitPerSource, 100);
  assert.deepEqual(featured.sources.map((s) => s.feed), ['daily', 'charts']);

  const radio = engine.defaultRouteForSection('alpha', 'one', 'radio');
  assert.equal(radio.mode, 'merge');
  assert.equal(radio.limitPerSource, 80);
  assert.equal(radio.labelPrefix, true);
  assert.equal(radio.sources[1].label, 'Daily');

  const clientRoute = engine.resolveRoute('client_a', 'two', 'featured', {primaryProvider: 'alpha'});
  assert.equal(clientRoute.isDefault, true);
  assert.equal(clientRoute.route.mode, 'subfolders');
  assert.deepEqual(clientRoute.route.sources.map((s) => s.feed), ['daily', 'rising']);
  assert.equal(engine.defaultFeedForSection('alpha', 'two', 'featured', 'client_a'), 'daily');

  assert.equal(engine.defaultRouteForSection('alpha', 'one', 'liked', {client: 'client_b'}), null);
  assert.equal(engine.resolveRoute('client_b', 'one', 'liked', {primaryProvider: 'alpha'}), null);
  assert.equal(engine.defaultFeedForSection('alpha', 'one', 'liked', 'client_b'), null);

  const fallback = engine.resolveRoute('client_a', 'one', 'liked', {primaryProvider: 'alpha'});
  assert.equal(fallback.route.mode, 'single');
  assert.equal(fallback.route.sources[0].feed, 'liked-feed');
  assert.equal(fallback.key, 'default:client_a:one:liked');

  assert.equal(engine.defaultFeedForSection('alpha', 'one', 'global_sec'), 'global-feed');
  assert.equal(engine.defaultFeedForSection('alpha', 'two', 'client_sec', 'client_a'), 'client-feed');
});

test('控制面板板块编排接口支持查询、保存、实时试读预览、重置与清空匹配缓存', async (t) => {
  const {dir, defer} = createTempScope(t);
  const stateDir = path.join(dir, '.state', 'recovery');
  const sharedDir = path.join(dir, 'shared');
  const pluginsDir = path.join(dir, 'plugins');
  fs.mkdirSync(stateDir, {recursive: true});
  fs.mkdirSync(sharedDir, {recursive: true});
  fs.mkdirSync(pluginsDir, {recursive: true});
  fs.copyFileSync(path.resolve(__dirname, '../../examples/custom-feed-plugin.js'), path.join(pluginsDir, 'custom-feed-demo.js'));

  const sectionRoutes = createSectionRoutesStore(path.join(sharedDir, 'section-routes.json'));
  const feedMatcher = createFeedMatcher({dbPath: path.join(sharedDir, 'feed-matches.sqlite')});
  defer(() => feedMatcher.close());

  const customProv = buildRegistry([loadPlugin(path.join(pluginsDir, 'custom-feed-demo.js'), {fresh: true})], {})['custom-feed-demo'];
  const mockServices = {
    providerNames: ['custom-feed-demo'],
    authKindOf: () => 'none',
    chartIdOf: () => null,
    curatedIdsOf: () => [],
    accountFor: async () => ({authenticated: true, account: {uid: 'local', cookie: ''}, accountRevision: 'none'}),
    withAccount: (_a, fn) => fn(),
    servicesFor: () => ({provider: customProv}),
  };
  const feedEngine = createFeedEngine({services: mockServices, feedMatcher, sectionRoutes});
  const registry = createEntryModuleRegistry([
    {
      id: 'entry-two', slot: 'two', domains: () => ({intercept: [], passthrough: []}),
      slotMeta: () => ({label: '入口二'}),
      sections: () => [{id: 'stream', label: '推荐流', kind: 'tracks', modes: ['single', 'fallback', 'merge']}],
    },
  ]);

  const panel = await createPanelServer({
    stateDir, rootDir: dir, sharedDir, pluginsDir, registry, sectionRoutes, feedEngine, feedMatcher,
    integration: {async inspect() { return {clients: [], ports: {17650: 'listen', 443: 'closed', 3000: 'closed'}}; }},
  });
  defer(() => panel.close());

  const opened = await panelReq(panel.port, {route: '/?token=' + encodeURIComponent(panel.token)});
  const cookie = String(opened.headers['set-cookie']).split(';')[0];
  const boot = await panelReq(panel.port, {route: '/panel/v1/bootstrap', headers: {cookie}});
  const headers = {
    cookie,
    host: '127.0.0.1:' + panel.port,
    origin: 'http://127.0.0.1:' + panel.port,
    'sec-fetch-site': 'same-origin',
    'x-panel-csrf': boot.json.data.csrfToken,
    'content-type': 'application/json',
  };

  const secRes = await panelReq(panel.port, {route: '/panel/v1/sections', headers: {cookie}});
  assert.equal(secRes.status, 200);
  assert.equal(secRes.json.ok, true);
  assert.ok(secRes.json.data.feeds['custom-feed-demo'].some((f) => f.id === 'warmup'));

  const prevRes = await panelReq(panel.port, {
    method: 'POST', route: '/panel/v1/sections/preview', headers,
    body: {client: '*', slot: 'two', section: 'stream', limit: 5, route: {mode: 'single', sources: [{provider: 'custom-feed-demo', feed: 'warmup'}]}},
  });
  assert.equal(prevRes.status, 200);
  assert.equal(prevRes.json.data.items.length, 2);
  assert.equal(prevRes.json.data.items[0].title, 'One More Time');

  const putRes = await panelReq(panel.port, {
    method: 'PUT', route: '/panel/v1/sections/route', headers,
    body: {client: '*', slot: 'two', section: 'stream', route: {mode: 'single', sources: [{provider: 'custom-feed-demo', feed: 'warmup'}]}},
  });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.json.data.routes['*:two:stream'].sources[0].feed, 'warmup');

  const rmRes = await panelReq(panel.port, {method: 'POST', route: '/panel/v1/sections/rematch', headers, body: {}});
  assert.equal(rmRes.status, 200);

  const appJs = (await panelReq(panel.port, {route: '/app.js', headers: {cookie}})).text;
  assert.match(appJs, /function renderSections/);
  assert.match(appJs, /SECTION_MODE_LABELS/);
});

test('Feed 引擎支持并发去重、短时分页缓存、上游限流陈旧兜底，且严格透传登录失效', async () => {
  let calls = 0;
  let mode = 'ok';
  const provider = {
    listFeeds: async () => [{id: 'artists', title: '关注歌手', kind: 'collections', auth: 'required'}],
    readFeed: async (_feedId, {limit, offset}) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 25));
      if (mode === 'rate_limit') throw Object.assign(new Error('rate limited'), {code: 'UPSTREAM_RISK_CONTROL'});
      if (mode === 'auth_fail') throw Object.assign(new Error('expired'), {code: 'LOGIN_REQUIRED', status: 401});
      return {items: [{id: 'art-' + offset, title: 'Artist ' + offset, isArtist: true}], total: 100, limit, offset};
    },
  };
  const services = {
    providerNames: ['alpha'],
    authKindOf: () => 'cookie',
    accountFor: async () => ({authenticated: true, account: {uid: 'u1', cookie: 'k=1'}, accountRevision: 'rev1'}),
    withAccount: (_acc, fn) => fn(),
    servicesFor: () => ({provider}),
  };

  const engine = createFeedEngine({services, feedReadTtlMs: 80});

  // 1. 并发重复请求同一页时只打一次上游
  const [a, b] = await Promise.all([
    engine.readSingleFeed('alpha', 'artists', {limit: 50, offset: 0}),
    engine.readSingleFeed('alpha', 'artists', {limit: 50, offset: 0}),
  ]);
  assert.equal(calls, 1);
  assert.equal(a.items[0].title, 'Artist 0');
  assert.equal(b.items[0].title, 'Artist 0');

  // 2. TTL 内再次读取命中缓存，零上游请求
  const cached = await engine.readSingleFeed('alpha', 'artists', {limit: 50, offset: 0});
  assert.equal(calls, 1);
  assert.equal(cached.items[0].title, 'Artist 0');

  // 3. TTL 过期后上游限流：自动回退到上次陈旧缓存，不抛 502/429
  await new Promise((r) => setTimeout(r, 100));
  mode = 'rate_limit';
  const stale = await engine.readSingleFeed('alpha', 'artists', {limit: 50, offset: 0});
  assert.equal(calls, 2);
  assert.equal(stale.items[0].title, 'Artist 0');

  // 4. 登录失效绝不被陈旧缓存吞掉，必须严格抛出
  await new Promise((r) => setTimeout(r, 100));
  mode = 'auth_fail';
  await assert.rejects(() => engine.readSingleFeed('alpha', 'artists', {limit: 50, offset: 0}), {code: 'LOGIN_REQUIRED'});

  // 5. clearCache 清空缓存后重新拉取新数据
  engine.clearCache('alpha');
  mode = 'ok';
  const refreshed = await engine.readSingleFeed('alpha', 'artists', {limit: 50, offset: 0});
  assert.equal(refreshed.items[0].title, 'Artist 0');
});
