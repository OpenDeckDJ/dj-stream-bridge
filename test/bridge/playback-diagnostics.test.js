'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {mp3: fixtureMp3} = require('./fixtures/audio');
const {readDiagnostics} = require('../../src/host/diagnostics');
const {createSoundCloudGateway} = require('../../src/bridge/gateways/soundcloud');
const {createTidalGateway} = require('../../src/bridge/gateways/tidal');

function mp3Frames() {
  const mp3 = Buffer.alloc(1044 * 8);
  for (let offset = 0; offset < mp3.length; offset += 1044) mp3.writeUInt32BE(0xfffbe000, offset);
  return mp3;
}

const playback = async (dir) => (await readDiagnostics(dir)).filter(e => e.kind === 'playback');

function fixture(t, provider, catalog = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-playback-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 20}));
  const services = {providerNames: ['fixture'], servicesFor: () => ({provider, catalog})};
  return {services, audioDir: dir, log: path.join(dir, 'gateway.log')};
}

async function request(gateway, url, headers = {}) {
  const res = {
    setHeader() {},
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; },
  };
  await gateway({method: 'HEAD', url, headers}, res);
  return res;
}

test('playback diagnostics distinguish source, encoder and cache outcomes without private data', async (t) => {
  const secret = 'private-fixture';
  const audio = {format: 'mp3', bitrate: 320000, url: 'https://example.invalid/' + secret};
  const provider = {
    resolvePlayback: (_id, {level}) => ({...audio, url: audio.url + '/' + level}),
  };
  t.mock.method(globalThis, 'fetch', async url => new Response(fixtureMp3(url.endsWith('exhigh') ? 128 : 320, 48000)));
  const options = fixture(t, provider, {resolveTrackId: () => secret});
  const dir = options.audioDir;
  let attempt = 0;
  const sc = createSoundCloudGateway({...options, spawnImpl: (_bin, args) => {
    const ff = new EventEmitter();
    ff.stderr = new EventEmitter();
    queueMicrotask(() => {
      attempt++;
      ff.stderr.emit('data', Buffer.from(secret));
      if (attempt === 1) ff.emit('error', Object.assign(new Error(secret), {code: 'ENOENT', syscall: 'spawn ' + dir}));
      if (attempt === 3) fs.writeFileSync(args.at(-1), mp3Frames());
      ff.emit('close', [-1, 7, 0][attempt - 1]);
    });
    return ff;
  }});
  const playlist = '/tracks/91234567/djay.m3u8';
  assert.equal((await request(sc, playlist)).status, 502);
  assert.equal((await request(sc, playlist)).status, 502);
  assert.equal((await request(sc, playlist)).status, 200);
  const soundcloud = await playback(dir);
  const jobs = soundcloud.filter(e => e.source === 'soundcloud' && e.action === 'transcode');
  assert.deepEqual(jobs.map(e => [e.status, e.exitCode]), [['missing', undefined], ['failed', 7], ['ok', 0]]);
  assert.equal(jobs[0].code, 'ENOENT');
  assert.equal(jobs[0].syscall, 'spawn');
  assert.ok(soundcloud.some(e => e.action === 'bitrate' && e.code === 'PLAYBACK_LOW_BITRATE' && e.bitrate === 128000));
  assert.ok(soundcloud.some(e => e.action === 'cache_write' && e.status === 'ok' && e.durationMs >= 0));
  assert.equal((await request(sc, '/tracks/91234567/stream.mp3', {range: 'bytes=100-200'})).status, 206);
  assert.equal((await playback(dir)).length, soundcloud.length);

  provider.resolvePlayback = () => { throw Object.assign(new Error(secret), {code: secret, syscall: secret}); };
  const tidal = createTidalGateway(options);
  assert.equal((await request(tidal, '/stream/91234567.mp3')).status, 502);
  fs.writeFileSync(path.join(dir, '91234567.mp3'), Buffer.alloc(8192));
  fs.writeFileSync(path.join(dir, '91234567.mp3.json'), JSON.stringify({provider: 'fixture', rawId: secret}));
  assert.equal((await request(tidal, '/stream/91234567.mp3')).status, 502);
  const events = await playback(dir);
  assert.ok(events.some(e => e.source === 'tidal' && e.action === 'source' && e.status === 'failed'));
  assert.ok(!events.some(e => e.action === 'cache_fallback' && e.status === 'hit'));
  assert.doesNotMatch(JSON.stringify(events), /private-fixture|91234567|dj-playback-|https?:/);
});

test('SoundCloud reports upstream HTTP status separately from the playlist 502', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('blocked', {status: 429}));
  const provider = {resolvePlayback: () => ({url: 'https://example.invalid/fixture', format: 'flac'})};
  const options = fixture(t, provider);
  const sc = createSoundCloudGateway(options);
  const response = await request(sc, '/tracks/1/hls.m3u8');
  assert.equal(response.status, 502);
  assert.equal(response.body, 'hls unavailable');
  const failed = (await playback(options.audioDir)).filter(e => e.status === 'failed');
  assert.deepEqual(failed.map(e => [e.action, e.httpStatus]), [['download', 429], ['playlist', 502]]);
});

test('djay records the downloaded MP3 sample rate and cache reuse without transcoding', async (t) => {
  const mp3 = mp3Frames();
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(mp3));
  const provider = {resolvePlayback: () => ({url: 'https://example.invalid/fixture', format: 'mp3', bitrate: 320000})};
  const options = fixture(t, provider);
  const sc = createSoundCloudGateway(options);
  assert.equal((await request(sc, '/tracks/1/djay.m3u8')).status, 200);
  assert.equal((await request(sc, '/tracks/1/stream.mp3')).status, 200);
  assert.equal(fetch.mock.callCount(), 1);
  const events = await playback(options.audioDir);
  assert.ok(events.some(e => e.action === 'download' && e.bytes === mp3.length && e.httpStatus === 200));
  assert.ok(events.some(e => e.action === 'cache_read' && e.status === 'hit' && e.sampleRate === 44100));
  assert.ok(!events.some(e => e.action === 'transcode'));
});

test('a temporary failure in a second library does not cache a partial merge or identify the user', async (t) => {
  const {createCatalogCache} = require('../../src/host/catalog/cache');
  const {createGatewayHelpers} = require('../../src/bridge/gateways/shared');
  const {audioDir, log} = fixture(t, {});
  const profiles = [{id: 'a', uid: 'private-a'}, {id: 'b', uid: 'private-b'}];
  let interrupted = true;
  const gw = createGatewayHelpers({
    services: {slotAccountPolicy: () => ({libraryProfiles: profiles})},
    primary: 'fixture', cacheScope: 'sc', logPath: log,
    libraryCache: createCatalogCache({sleep: async () => {}}),
    catalog: {userPlaylists(uid) {
      if (uid === 'private-b' && interrupted) {
        interrupted = false;
        throw Object.assign(new Error('private-b'), {status: 429});
      }
      return {items: [{id: uid, title: uid}], total: 1};
    }},
  });
  assert.equal((await gw.cachedUserPlaylists('private-a', 25, 0)).items.length, 2);
  const events = await readDiagnostics(audioDir);
  assert.ok(events.some(e => e.action === 'page' && e.httpStatus === 429 && e.offset === 0));
  assert.ok(events.some(e => e.action === 'playlists' && e.total === 2 && e.count === 2));
  assert.doesNotMatch(JSON.stringify(events), /private-/);
});

test('djay does not reuse a short HTTP 206, a denied track, or audio from a previous account', async (t) => {
  let revision = 'first', unavailable = false, downloads = 0;
  const mp3 = mp3Frames();
  t.mock.method(globalThis, 'fetch', async () => {
    downloads++;
    const bytes = downloads === 1 ? 1044 * 5 : mp3.length;
    return new Response(mp3.subarray(0, bytes), {
      status: 206, headers: {'Content-Range': 'bytes 0-' + (bytes - 1) + '/' + mp3.length},
    });
  });
  const provider = {resolvePlayback: () => ({url: 'https://example.invalid/fixture', format: 'mp3', bitrate: 320000})};
  const options = fixture(t, provider, {track: () => ({availability: unavailable ? 'unavailable' : 'available'})});
  options.services.accounts = {currentProvider: () => ({uid: '42'})};
  options.services.accountRevisionOf = () => revision;
  const sc = createSoundCloudGateway(options);
  const load = () => request(sc, '/tracks/42/djay.m3u8');
  assert.equal((await load()).status, 502);
  const [first, second] = await Promise.all([load(), load()]);
  assert.equal(first.status, 200);
  assert.equal(second.body, first.body);
  assert.match(first.body, /#EXT-X-BYTERANGE:8352@0/);
  assert.equal(downloads, 2);
  unavailable = true;
  assert.equal((await load()).status, 403);
  unavailable = false;
  revision = 'second';
  assert.equal((await load()).status, 200);
  assert.equal(downloads, 3);
  assert.ok((await playback(options.audioDir)).some(e => e.action === 'download' && e.code === 'INCOMPLETE_AUDIO'));
});

test('SoundCloud falls back to user-writable cache directory when legacy cache dir is unwritable (EACCES)', {
  skip: process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0),
}, async (t) => {
  const mp3 = mp3Frames();
  t.mock.method(globalThis, 'fetch', async () => new Response(mp3));
  const provider = {resolvePlayback: () => ({url: 'https://example.invalid/fixture', format: 'mp3', bitrate: 320000})};
  const options = fixture(t, provider);
  const locked = path.join(options.audioDir, 'sc-mp3', 'fixture');
  fs.mkdirSync(locked, {recursive: true});
  fs.chmodSync(locked, 0o500);
  t.after(() => { try { fs.chmodSync(locked, 0o700); } catch {} });
  const sc = createSoundCloudGateway(options);
  assert.equal((await request(sc, '/tracks/77/djay.m3u8')).status, 200);
  assert.equal((await request(sc, '/tracks/77/stream.mp3')).status, 200);
});

test('cachedUserPlaylists projects and sorts a snapshot once across paginated slices and reacts to order changes', async (t) => {
  const {createCatalogCache} = require('../../src/host/catalog/cache');
  const {createGatewayHelpers} = require('../../src/bridge/gateways/shared');
  const {createPlaylistOrderStore} = require('../../src/host/catalog/playlist-order');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-pl-memo-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 20}));
  const orderStore = createPlaylistOrderStore(path.join(dir, 'order.json'));
  const raw = Array.from({length: 6}, (_, i) => ({id: 'p' + i, title: 'PL-' + (6 - i)}));
  let projectCalls = 0;
  let applyCalls = 0;
  const origApply = orderStore.apply.bind(orderStore);
  const wrappedOrder = {
    ...orderStore,
    apply(...args) { applyCalls += 1; return origApply(...args); },
  };
  const gw = createGatewayHelpers({
    services: {playlistOrder: wrappedOrder},
    primary: 'fixture',
    cacheScope: 'sc',
    libraryCache: createCatalogCache(),
    probeCooldownMs: 60_000,
    catalog: {
      userPlaylistsRaw: async () => ({items: raw, total: raw.length, limit: 100, offset: 0}),
      projectPlaylist: (row) => { projectCalls += 1; return {...row}; },
    },
  });
  const p0 = await gw.cachedUserPlaylists('u1', 2, 0);
  const p1 = await gw.cachedUserPlaylists('u1', 2, 2);
  const p2 = await gw.cachedUserPlaylists('u1', 2, 4);
  assert.deepEqual([...p0.items, ...p1.items, ...p2.items].map((r) => r.id), ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
  assert.equal(projectCalls, 6);
  assert.equal(applyCalls, 1);

  orderStore.save('fixture', {mode: 'name_asc', pinnedIds: ['p5']});
  const after = await gw.cachedUserPlaylists('u1', 6, 0);
  assert.equal(after.items[0].id, 'p5');
  assert.equal(applyCalls, 2);
});
