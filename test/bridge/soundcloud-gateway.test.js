'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {createServices} = require('../../src/bridge/service');
const {createSoundCloudGateway, inspectMp3SampleRate, djayPlaylist} = require('../../src/bridge/gateways/soundcloud');
const {mp3, aac} = require('./fixtures/audio');
const {inspectMp3} = require('../../src/host/catalog/mp3');

function scriptedSpawn(onSpawn) {
  return (_bin, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      try { onSpawn(child, args); }
      catch (err) { child.emit('error', err); }
    });
    return child;
  };
}

async function startSc(t, {providerName = 'amber', audioDir: customAudioDir, spawnImpl, account = {uid: '99', cookie: 'uin=99'}, customProvider, media} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-sc-'));
  const audioDir = customAudioDir || path.join(dir, 'audio');
  const audioSrv = http.createServer((req, res) => {
    const buf = media ? media.bytes : mp3(320, 48000);
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': String(buf.length), 'Accept-Ranges': 'bytes'});
    res.end(buf);
  });
  await new Promise((r) => audioSrv.listen(0, '127.0.0.1', r));
  const audioUrl = 'http://127.0.0.1:' + audioSrv.address().port + '/track.mp3';

  let playbacks = 0;
  const provider = {
    chartPlaylistId: 'chart-sc',
    searchTracks: (_q, {limit, offset}) => ({
      items: [{id: 't1', title: 'Track One', artists: [{id: 'ar1', name: 'DJ A'}], album: {title: 'Alb'}, durationMs: 180000}].slice(offset, offset + limit),
      totalNumberOfItems: 30,
      total: 30,
    }),
    getTrack: (id) => ({id, title: 'Track ' + id, artists: [{id: 'ar1', name: 'DJ A'}], album: {title: 'Alb'}, durationMs: 180000}),
    getPlaylist: (id) => ({id, title: 'Set ' + id, trackCount: 1, owned: true}),
    getPlaylistTracks: () => ({items: [{id: 't1', title: 'Track One', artists: [{id: 'ar1', name: 'DJ A'}], durationMs: 180000}], total: 1}),
    getUserPlaylists: () => ({items: [{id: 'pl-1', title: 'My SC Set', trackCount: 1, owned: true}], total: 1}),
    getLikedTracks: () => ({items: [{id: 't1', title: 'Liked One', artists: [{id: 'ar1', name: 'DJ A'}], durationMs: 180000}], total: 1}),
    resolvePlayback: () => {
      playbacks++;
      return {url: audioUrl, mimeType: 'audio/mpeg', format: 'mp3', bitrate: 320000, ...media?.claims};
    },
    ...customProvider,
  };
  const services = createServices('serato', {stateDir: path.join(dir, 'state'), providers: {[providerName]: provider}});
  if (account) services.accounts.saveProvider(providerName, account);
  const handler = createSoundCloudGateway({services, providerName, audioDir, spawnImpl});
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    await new Promise((r) => { audioSrv.close(r); audioSrv.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  return {base: 'http://127.0.0.1:' + server.address().port, audioDir, playbacks: () => playbacks, services};
}

async function req(url, init) {
  const res = await fetch(url, {redirect: 'manual', ...init});
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch {}
  return {status: res.status, headers: res.headers, text, body};
}

test('OAuth, Go+ features, search pagination, personal library, and rekordbox direct MP3 + beacons', async (t) => {
  const {base} = await startSc(t);
  const auth = await req(base + '/authorize?redirect_uri=rekordboxdj://sc&state=xyz');
  assert.equal(auth.status, 302);
  assert.match(auth.headers.get('location'), /code=dj-music-bridge-soundcloud&state=xyz/);
  assert.equal((await req(base + '/oauth/token', {method: 'POST'})).body.access_token, 'dj-music-bridge-soundcloud');

  const feat = await req(base + '/me/features');
  assert.equal(feat.body.features.content_high_tier, true);
  assert.equal(feat.body.features.dj_offline, true);

  const search = await req(base + '/v2/search/tracks?q=tech&limit=1&offset=0');
  assert.equal(search.status, 200);
  assert.equal(search.body.collection.length, 1);
  assert.match(search.body.next_href, /offset=1/);
  const numericId = search.body.collection[0].id;

  // Personal playlists & likes
  assert.equal((await req(base + '/me/playlists')).body.collection.length, 1);
  assert.equal((await req(base + '/me/likes/tracks')).body.collection.length, 1);

  // rekordbox /play returns direct MP3 with empty HLS fields + 204 beacons
  const rbPlay = await req(base + '/tracks/soundcloud:tracks:' + numericId + '/play', {headers: {'User-Agent': 'rekordbox/7.3'}});
  assert.equal(rbPlay.status, 200);
  assert.match(rbPlay.body.media.http, /\/stream\.mp3$/);
  assert.equal(rbPlay.body.media.hls, '');
  assert.equal((await req(base + '/tracks/' + numericId + '/play/beacons', {method: 'POST'})).status, 204);

  // Direct stream relays Range 206
  const stream = await req(base + '/v2/tracks/' + numericId + '/p/amber/stream', {headers: {Range: 'bytes=0-3'}});
  assert.equal(stream.status, 206);
  assert.equal(stream.text, mp3(320, 48000).subarray(0, 4).toString());
});

test('Serato fMP4 HLS rewriting, Range/HEAD/416, and ffmpeg failure cleanup', async (t) => {
  let failOnce = true;
  const spawnImpl = scriptedSpawn((child, args) => {
    const out = args[args.length - 1];
    if (failOnce) {
      failOnce = false;
      fs.writeFileSync(out, 'partial');
      child.emit('close', 1);
      return;
    }
    fs.writeFileSync(out, aac);
    child.emit('close', 0);
  });
  const {base} = await startSc(t, {spawnImpl});
  const id = (await req(base + '/v2/search/tracks?q=a')).body.collection[0].id;

  // First ffmpeg failure cleans up .part files so retry succeeds
  assert.equal((await req(base + '/v2/tracks/' + id + '/p/amber/hls.m3u8')).status, 502);
  const m3u8 = await req(base + '/v2/tracks/' + id + '/p/amber/hls.m3u8');
  assert.equal(m3u8.status, 200);
  assert.equal(m3u8.text.includes('EXT-X-PLAYLIST-TYPE'), false);
  assert.match(m3u8.text, /https:\/\/api-partners\.soundcloud\.com\/v2\/tracks\/\d+\/p\/amber\/stream\.m4s/);

  const head = await req(base + '/v2/tracks/' + id + '/p/amber/stream.m4s', {method: 'HEAD'});
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  const part = await req(base + '/v2/tracks/' + id + '/p/amber/stream.m4s', {headers: {Range: 'bytes=4-7'}});
  assert.equal(part.status, 206);
  assert.equal(part.text, 'ftyp');
  assert.equal((await req(base + '/v2/tracks/' + id + '/p/amber/stream.m4s', {headers: {Range: 'bytes=99999-'}})).status, 416);
});

test('djay rechecks each playlist, reuses the conversion and serves ranges without re-resolving', async (t) => {
  let encodes = 0;
  const spawnImpl = scriptedSpawn((child, args) => {
    encodes++;
    const mp3 = Buffer.alloc(1044 * 850, 0x62);
    for (let i = 0; i < mp3.length; i += 1044) mp3.writeUInt32BE(0xfffbe000, i);
    fs.writeFileSync(args[args.length - 1], mp3);
    child.emit('close', 0);
  });
  const {base, playbacks} = await startSc(t, {spawnImpl});
  const id = (await req(base + '/v2/search/tracks?q=a')).body.collection[0].id;

  const m3u8 = await req(base + '/v2/tracks/' + id + '/p/amber/djay.m3u8', {headers: {'User-Agent': 'djay Pro/6.0'}});
  assert.equal(m3u8.status, 200);
  assert.equal(m3u8.text.includes('#EXT-X-MAP'), false);
  assert.equal(m3u8.text.includes('http'), false);
  assert.match(m3u8.text, /#EXT-X-BYTERANGE:887400@0\nstream\.mp3/);
  assert.equal(m3u8.text.match(/#EXTINF:/g).length, 1);
  assert.equal((await req(base + '/v2/tracks/' + id + '/p/amber/djay.m3u8')).text, m3u8.text);
  assert.equal(playbacks(), 2);
  assert.equal(encodes, 1);

  const range = await req(base + '/v2/tracks/' + id + '/p/amber/stream.mp3', {headers: {Range: 'bytes=0-15'}});
  assert.equal(range.status, 206);
  assert.equal(range.text.length, 16);
  assert.equal(playbacks(), 2);
});

test('djay selects its decoder from the announced path and only shares media within one load', async t => {
  const media = {bytes: mp3(), claims: {format: 'flac', mimeType: 'audio/flac', bitrate: 999000}};
  const {base, services, playbacks} = await startSc(t, {media});
  const headers = {'User-Agent': 'djay Pro/6.0.2'};
  const get = endpoint => fetch(base + new URL(endpoint, base).pathname, {headers});
  services.audioSettings.save({quality: 'exhigh'});
  for (const entry of ['/tracks/7/play', '/media/7/hls']) {
    for (const data of [mp3(), aac, mp3(128)]) {
      media.bytes = data;
      const before = playbacks();
      const announcement = await (await get(entry)).json();
      const url = announcement.media?.hls ?? announcement.url;
      assert.ok(url.endsWith(data === aac ? '/djay.aac.m3u8' : '/djay.m3u8'));
      if (announcement.media) {
        assert.equal(announcement.media.hls_hq, url);
        assert.equal(announcement.media.hls_sq, url);
        assert.equal(announcement.track.hls_hq, url);
        if (data === aac) {
          assert.equal(announcement.track.duration, 11250);
          assert.equal(announcement.track.transcoding.preset, 'aac_2k');
          assert.deepEqual(announcement.track.media.transcodings, [announcement.track.transcoding]);
        } else assert.equal(announcement.track.transcoding.preset, data.length === mp3().length ? 'mp3_320k' : 'mp3_128k');
        // 平台在同一次装载中途换档，清单和 Range 仍应指向 play 选定的媒体。
        media.bytes = data === aac ? mp3() : aac;
        assert.equal((await (await get('/media/7/hls')).json()).url, url);
      }
      const manifest = await (await get(url)).text();
      if (data === aac) {
        const segment = /#EXT-X-MAP:URI="([^"]+)"/.exec(manifest)[1];
        const bytes = Buffer.from(await (await get(segment)).arrayBuffer());
        assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
      } else {
        assert.ok(manifest.includes('#EXT-X-BYTERANGE:' + data.length + '@0\nstream.mp3'));
        const response = await get(new URL('stream.mp3', url));
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), data);
      }
      assert.equal(playbacks(), before + 1);
      services.audioSettings.save({allowLowBitrate: true});
    }
    media.bytes = mp3(128);
    services.audioSettings.save({allowLowBitrate: false});
    assert.equal((await get(entry)).status, 403);
    assert.equal((await get('/tracks/7/stream.mp3')).status, 403);
    services.audioSettings.save({quality: 'standard'});
    assert.equal((await get(entry)).status, 200);
    services.audioSettings.save({quality: 'exhigh'});
  }
  services.audioSettings.save({allowLowBitrate: true});
  media.bytes = aac;
  for (const path of ['djay.m3u8', 'hls.m3u8']) assert.equal((await get('/tracks/7/' + path)).status, 415);
  media.bytes = mp3();
  assert.equal((await get('/tracks/7/djay.aac.m3u8')).status, 415);
  media.claims.trial = {start: 0, end: 5};
  assert.equal((await get('/tracks/7/play')).status, 403);
});

test('two platforms sharing one audioDir keep isolated caches and O(1) ID maps', async (t) => {
  const sharedAudio = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-sc-shared-'));
  const mkSpawn = (byte) => scriptedSpawn((child, args) => {
    const audio = Buffer.alloc(1044 * 8, byte);
    for (let i = 0; i < audio.length; i += 1044) audio.writeUInt32BE(0xfffbe000, i);
    fs.writeFileSync(args[args.length - 1], audio);
    child.emit('close', 0);
  });
  const a = await startSc(t, {providerName: 'alpha', audioDir: sharedAudio, spawnImpl: mkSpawn(0x41)});
  const b = await startSc(t, {providerName: 'beta', audioDir: sharedAudio, spawnImpl: mkSpawn(0x42)});
  t.after(() => fs.rmSync(sharedAudio, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}));
  const idA = (await req(a.base + '/v2/search/tracks?q=x')).body.collection[0].id;
  const idB = (await req(b.base + '/v2/search/tracks?q=x')).body.collection[0].id;
  assert.equal((await req(a.base + '/v2/tracks/' + idA + '/p/alpha/djay.m3u8')).status, 200);
  assert.equal((await req(b.base + '/v2/tracks/' + idB + '/p/beta/djay.m3u8')).status, 200);
  const sA = await req(a.base + '/v2/tracks/' + idA + '/p/alpha/stream.mp3', {headers: {Range: 'bytes=4-7'}});
  const sB = await req(b.base + '/v2/tracks/' + idB + '/p/beta/stream.mp3', {headers: {Range: 'bytes=4-7'}});
  assert.equal(sA.text, 'AAAA');
  assert.equal(sB.text, 'BBBB');
});

test('SoundCloud artwork proxy handles -large/-t500x500 rewriting and 500-track playlist window cache', async (t) => {
  const imgSrv = http.createServer((_req, res) => {
    res.writeHead(200, {'Content-Type': 'image/jpg'});
    res.end(Buffer.from('IMGOK'));
  });
  await new Promise((r) => imgSrv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { imgSrv.close(r); imgSrv.closeAllConnections?.(); }));
  const imgUrl = 'http://127.0.0.1:' + imgSrv.address().port + '/c==/1.jpg';

  let playlistFetches = 0;
  const rows = Array.from({length: 120}, (_, i) => ({
    id: 't' + i, title: 'Track ' + i, artists: [{id: 'ar1', name: 'DJ A'}],
    album: {title: 'Alb', cover: imgUrl}, durationMs: 180000,
  }));
  const {base} = await startSc(t, {
    customProvider: {
      getPlaylistTracks: (_id, {limit = 50, offset = 0} = {}) => {
        playlistFetches += 1;
        return {items: rows.slice(offset, offset + limit), total: rows.length};
      },
    },
  });
  const p1 = await req(base + '/playlists/pl-1/tracks?limit=50&offset=0');
  const p2 = await req(base + '/playlists/pl-1/tracks?limit=50&offset=50');
  const p3 = await req(base + '/playlists/pl-1/tracks?limit=50&offset=100');
  assert.equal(p1.body.collection.length, 50);
  assert.equal(p2.body.collection.length, 50);
  assert.equal(p3.body.collection.length, 20);
  assert.equal(playlistFetches, 1);

  const art = p1.body.collection[0].artwork_url;
  assert.match(art, /^https:\/\/api-partners\.soundcloud\.com\/images\/n2_[0-9a-f]+-large\.jpg$/);
  const artPath = new URL(art).pathname;
  const fetched = await req(base + artPath.replace('-large.jpg', '-t500x500.jpg'));
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers.get('content-type'), 'image/jpeg');
  assert.equal(fetched.text, 'IMGOK');
});

test('SoundCloud numeric IDs persist in sharedDir across gateway restarts without audioDir', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-sc-persist-'));
  t.mock.method(os, 'tmpdir', () => dir);
  const audio = http.createServer((_req, res) => res.end(mp3()));
  await new Promise(resolve => audio.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { audio.close(resolve); audio.closeAllConnections(); }));
  const stateDir = path.join(dir, 'state');
  let srv1 = null, srv2 = null, s1 = null, s2 = null;
  t.after(async () => {
    if (srv1) await new Promise((r) => { srv1.close(r); srv1.closeAllConnections?.(); });
    if (srv2) await new Promise((r) => { srv2.close(r); srv2.closeAllConnections?.(); });
    s1?.close();
    s2?.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const makeProvider = () => ({
    searchTracks: () => ({items: [{id: 'track-raw-99', title: 'Persist Me', artists: [{id: 'ar1', name: 'DJ'}], durationMs: 180000}], total: 1}),
    getTrack: (id) => {
      if (id !== 'track-raw-99') throw Object.assign(new Error('not found'), {status: 404, code: 'NOT_FOUND'});
      return {id, title: 'Persist Me', artists: [{id: 'ar1', name: 'DJ'}], durationMs: 180000};
    },
    resolvePlayback: () => ({url: 'http://127.0.0.1:' + audio.address().port + '/track', mimeType: 'audio/mpeg', format: 'mp3', bitrate: 320000}),
  });

  s1 = createServices('serato', {stateDir, providers: {amber: makeProvider()}});
  srv1 = http.createServer(createSoundCloudGateway({services: s1, providerName: 'amber'}));
  await new Promise((r) => srv1.listen(0, '127.0.0.1', r));
  const search = await req('http://127.0.0.1:' + srv1.address().port + '/v2/search/tracks?q=p');
  const numericId = search.body.collection[0].id;
  await new Promise((r) => setTimeout(r, 220));
  await new Promise((r) => { srv1.close(r); srv1.closeAllConnections?.(); });
  srv1 = null;
  s1.close();
  s1 = null;
  assert.equal(fs.existsSync(path.join(dir, 'state', 'shared', 'sc-ids-amber.json')), true);

  s2 = createServices('serato', {stateDir, providers: {amber: makeProvider()}});
  srv2 = http.createServer(createSoundCloudGateway({services: s2, providerName: 'amber'}));
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
  const play = await req('http://127.0.0.1:' + srv2.address().port + '/tracks/soundcloud:tracks:' + numericId + '/play', {headers: {'User-Agent': 'djay Pro/6.0'}});
  assert.equal(play.status, 200);
  assert.equal(play.body.track.id, numericId);
});

test('VBR uses audio frames for bitrate and the gapless index for duration', () => {
  const index = mp3(320, 44100, 1);
  index.write('Xing', 36);
  index.writeUInt32BE(1, 40);
  index.writeUInt32BE(24, 44);
  index.write('LAME', 48);
  index.writeUIntBE((576 << 12) | 612, 69, 3);
  const input = Buffer.concat([index, mp3(128), mp3(192)]);
  const audio = inspectMp3(input);
  assert.equal(audio.bitrate, 160000);
  assert.equal(audio.sampleRate, 44100);
  assert.equal(audio.duration, (24 * 1152 - 576 - 612) / 44100);
  assert.equal(inspectMp3(input.subarray(0, -1)), null);
});

test('djay reads the complete track as one continuous MP3 including ID3 and computes frame duration', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-sc-mp3-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const makeMp3 = (headerByte2, frameSize, frames) => {
    const id3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, ...Buffer.alloc(16)]);
    const body = Buffer.alloc(frameSize * frames, 0x11);
    for (let i = 0; i < frames; i += 1) {
      const off = i * frameSize;
      body[off] = 0xff; body[off + 1] = 0xfb; body[off + 2] = headerByte2; body[off + 3] = 0x00;
    }
    return Buffer.concat([id3, body]);
  };

  const f44 = path.join(dir, '44k.mp3');
  const f48 = path.join(dir, '48k.mp3');
  const buf44 = makeMp3(0xe0, 1044, 8);
  fs.writeFileSync(f44, buf44);
  fs.writeFileSync(f48, makeMp3(0xe4, 960, 8));

  assert.equal(inspectMp3SampleRate(f44), 44100);
  assert.equal(inspectMp3SampleRate(f48), 48000);

  const playlist = djayPlaylist(buf44);
  assert.match(playlist, /#EXTINF:0\.209,/);
  assert.ok(playlist.includes('#EXT-X-BYTERANGE:' + buf44.length + '@0'));
  assert.equal(playlist.match(/stream\.mp3/g).length, 1);
  assert.throws(() => djayPlaylist(Buffer.alloc(16)), {code: 'INCOMPLETE_AUDIO'});
});

test('SoundCloud enforces positive 31-bit IDs, handles /connect, pagination via total, stale playlists, and signed int32 recovery', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-sc-hard-'));
  const audioDir = path.join(dir, 'audio');
  fs.mkdirSync(audioDir, {recursive: true});
  // Legacy v1 store with an unsigned >2^31-1 mapping (2457752037 -> signed -1837215259)
  fs.writeFileSync(path.join(audioDir, 'sc-ids-amber.json'), JSON.stringify({'186016': 2457752037}));

  const {base} = await startSc(t, {
    audioDir,
    customProvider: {
      searchTracks: (_q, {limit, offset}) => ({
        items: [{id: '186016', title: 'High Hash', artists: [{id: 'ar1', name: 'DJ'}], durationMs: 180000}].slice(0, limit),
        total: 40,
      }),
      getUserPlaylists: (_u, {limit = 50, offset = 0} = {}) => {
        const all = [
          {id: '186016', title: 'Same Raw PL', trackCount: 5, creator: {name: 'BigC'}},
          {id: '186017', title: 'Second PL', trackCount: 2, creator: {name: 'BigC'}},
        ];
        return {items: all.slice(offset, offset + limit), total: all.length};
      },
      getPlaylist: (id) => {
        if (id === '3467690904') throw Object.assign(new Error('missing'), {code: 'NOT_FOUND'});
        return {id, title: 'Set ' + id, trackCount: 1};
      },
      getPlaylistTracks: (id) => {
        if (id === '3467690904') throw Object.assign(new Error('missing'), {code: 'NOT_FOUND'});
        return {items: [{id: '186016', title: 'High Hash', artists: [{id: 'ar1', name: 'DJ'}], durationMs: 180000}], total: 40};
      },
    },
  });
  t.after(() => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}));

  // /connect redirects like /authorize
  const conn = await req(base + '/connect?redirect_uri=seratodjpro://sc&state=s9');
  assert.equal(conn.status, 302);
  assert.match(conn.headers.get('location'), /code=dj-music-bridge-soundcloud&state=s9/);

  // 31-bit IDs + next_href when provider returns only total (no totalNumberOfItems)
  const s = await req(base + '/v2/search/tracks?q=a&limit=1&offset=0');
  const tr = s.body.collection[0];
  assert.ok(tr.id >= 1 && tr.id <= 2147483647);
  assert.ok(tr.user.id >= 1 && tr.user.id <= 2147483647);
  assert.match(s.body.next_href, /offset=1/);

  const pl = await req(base + '/me/playlists?limit=1&offset=0');
  assert.ok(pl.body.collection[0].id >= 1 && pl.body.collection[0].id <= 2147483647);
  assert.ok(pl.body.collection[0].user.id >= 1 && pl.body.collection[0].user.id <= 2147483647);
  assert.match(pl.body.next_href, /offset=1/);
  assert.notEqual(pl.body.collection[0].id, tr.id); // separate track vs playlist namespaces

  // Signed negative int32 URN recovers legacy unsigned mapping
  const negPlay = await req(base + '/tracks/soundcloud:tracks:-1837215259/play');
  assert.equal(negPlay.status, 200);
  assert.equal(negPlay.body.track.title, 'Track 186016');

  // Stale playlist URN returns benign 200 instead of 404 banner
  const staleMeta = await req(base + '/playlists/soundcloud:playlists:3467690904');
  assert.equal(staleMeta.status, 200);
  assert.equal(staleMeta.body.track_count, 0);
  const staleTracks = await req(base + '/playlists/soundcloud:playlists:3467690904/tracks');
  assert.equal(staleTracks.status, 200);
  assert.deepEqual(staleTracks.body, {collection: [], next_href: null});
});

test('a cold playlist load recovers a missing page and follows all links without an upstream total', async (t) => {
  const rows = Array.from({length: 237}, (_, id) => ({id: String(id + 1), title: 'List ' + id, trackCount: 1}));
  for (const knownTotal of [true, false]) {
    const offsets = [];
    const {base} = await startSc(t, {customProvider: {
      getUserPlaylists(_uid, {limit, offset}) {
        offsets.push(offset);
        if (!knownTotal) limit = 37;
        const gap = knownTotal && offset === 100 && offsets.length === 2;
        return {offset, limit, total: knownTotal ? rows.length : null, items: gap ? [] : rows.slice(offset, offset + limit)};
      },
    }});
    const ids = new Set();
    let next = '/me/playlists?limit=25', pages = 0;
    while (next) {
      const page = await req(base + next);
      assert.equal(page.status, 200);
      for (const item of page.body.collection) ids.add(item.id);
      next = page.body.next_href && '/me/playlists' + new URL(page.body.next_href).search;
      assert.ok(++pages <= 10);
    }
    assert.equal(pages, 10);
    assert.equal(ids.size, 237);
    if (knownTotal) {
      assert.equal(offsets[0], 0);
      assert.deepEqual([...offsets].sort((a, b) => a - b), [0, 100, 100, 200]);
    } else {
      assert.deepEqual(offsets, [0, 37, 74, 111, 148, 185, 222]);
    }
  }
});

test('cover proxy sniffs real PNG bytes disguised as image/jpg and SoundCloud maps unplayable djay tracks cleanly without 502', async (t) => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const imgSrv = http.createServer((_req, res) => {
    res.writeHead(200, {'Content-Type': 'image/jpg', 'Content-Length': pngBytes.length});
    res.end(pngBytes);
  });
  await new Promise((r) => imgSrv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { imgSrv.close(r); imgSrv.closeAllConnections?.(); }));
  const imgUrl = 'http://127.0.0.1:' + imgSrv.address().port + '/fake.jpg';
  const coverHex = 'n2_' + Buffer.from(imgUrl, 'utf8').toString('hex');

  const levelsSeen = [];
  const {base} = await startSc(t, {
    customProvider: {
      resolvePlayback(_id, opts) {
        levelsSeen.push(opts.level);
        throw Object.assign(new Error('missing track'), {code: 'NOT_FOUND'});
      },
      getTrack(id) {
        return {id, title: 'Missing Track', artists: [{id: 'a', name: 'DJ'}], album: {title: 'A', cover: imgUrl}, durationMs: 180000};
      },
    },
  });

  const coverRes = await fetch(base + '/images/' + coverHex + '-large.jpg');
  assert.equal(coverRes.status, 200);
  assert.equal(coverRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await coverRes.arrayBuffer()), pngBytes);

  // djay requesting unplayable/missing track gets 404 (not 502) and tries lossless fallback when quality=lossless
  const playRes = await req(base + '/tracks/soundcloud:tracks:999/play', {headers: {'user-agent': 'djay/6.0'}});
  assert.equal(playRes.status, 404);
  assert.deepEqual(levelsSeen, ['exhigh', 'lossless']);
  const mediaRes = await req(base + '/media/999/hls', {headers: {'user-agent': 'djay/6.0'}});
  assert.equal(mediaRes.status, 404);
});

test('SoundCloud 透传真实歌单时间戳到 created_at 与 last_modified', async (t) => {
  const {base} = await startSc(t, {
    customProvider: {
      getUserPlaylists: () => ({
        items: [{
          id: 'pl-ts', title: 'Timestamped Set', trackCount: 3,
          createdAt: '2026-02-01T08:00:00.000Z',
          updatedAt: '2026-12-21T12:00:00.000Z',
          trackUpdatedAt: '2026-12-22T01:23:45.000Z',
        }],
        total: 1,
      }),
    },
  });
  const res = await req(base + '/me/playlists?limit=50&offset=0');
  assert.equal(res.status, 200);
  const pl = res.body.collection[0];
  assert.equal(pl.created_at, '2026-02-01T08:00:00.000Z');
  assert.equal(pl.last_modified, '2026-12-22T01:23:45.000Z');
});

test('rekordbox SoundCloud /play 预热渐进式 MP3，并发 stream.mp3 Range 请求共享缓存仅下载一次并保留 48kHz 原流', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-sc-rb-prog-'));
  const audioBytes = mp3(320, 48000);
  let upstreamDownloads = 0;
  let playbacks = 0;
  let ffmpegInvoked = 0;
  const audioSrv = http.createServer((_req, res) => {
    upstreamDownloads++;
    setTimeout(() => {
      res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': String(audioBytes.length)});
      res.end(audioBytes);
    }, 60);
  });
  await new Promise((r) => audioSrv.listen(0, '127.0.0.1', r));
  const audioUrl = 'http://127.0.0.1:' + audioSrv.address().port + '/48k.mp3';

  const provider = {
    getTrack: (id) => ({id, title: 'RB Track ' + id, artists: [{id: 'a1', name: 'DJ'}], durationMs: 180000}),
    resolvePlayback: () => {
      playbacks++;
      return {url: audioUrl, mimeType: 'audio/mpeg', format: 'mp3', bitrate: 320000};
    },
  };
  const services = createServices('rekordbox', {stateDir: path.join(dir, 'state'), providers: {amber: provider}});
  services.accounts.saveProvider('amber', {uid: '99', cookie: 'uin=99'});
  const handler = createSoundCloudGateway({
    services,
    providerName: 'amber',
    audioDir: path.join(dir, 'audio'),
    spawnImpl: scriptedSpawn(() => { ffmpegInvoked++; throw new Error('native 48kHz MP3 should not invoke ffmpeg for rekordbox'); }),
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    await new Promise((r) => { audioSrv.close(r); audioSrv.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const rbHeaders = {'user-agent': 'rekordbox/7.2.14'};

  // 1) /play prewarms progressive MP3 cache before returning stream.mp3 URL
  const playRes = await req(base + '/tracks/t48/play', {headers: rbHeaders});
  assert.equal(playRes.status, 200);
  const streamUrl = playRes.body.media?.http;
  assert.match(streamUrl, /\/tracks\/[^/]+\/p\/amber\/stream\.mp3$/);
  assert.equal(upstreamDownloads, 1);
  assert.equal(ffmpegInvoked, 0);

  // 2) Subsequent HEAD + concurrent Range GET requests hit local cache without touching upstream again
  const streamPath = new URL(streamUrl).pathname;
  const headRes = await fetch(base + streamPath, {method: 'HEAD', headers: rbHeaders});
  assert.equal(headRes.status, 200);
  assert.equal(Number(headRes.headers.get('content-length')), audioBytes.length);

  const [r1, r2, fullRes] = await Promise.all([
    fetch(base + streamPath, {headers: {...rbHeaders, range: 'bytes=0-127'}}),
    fetch(base + streamPath, {headers: {...rbHeaders, range: 'bytes=128-255'}}),
    fetch(base + streamPath, {headers: rbHeaders}),
  ]);
  assert.equal(r1.status, 206);
  assert.equal(r2.status, 206);
  assert.equal(fullRes.status, 200);
  assert.deepEqual(Buffer.from(await r1.arrayBuffer()), audioBytes.subarray(0, 128));
  assert.deepEqual(Buffer.from(await r2.arrayBuffer()), audioBytes.subarray(128, 256));
  const fullBuf = Buffer.from(await fullRes.arrayBuffer());
  assert.deepEqual(fullBuf, audioBytes);
  assert.equal(inspectMp3(fullBuf)?.sampleRate, 48000);
  assert.equal(upstreamDownloads, 1);
  assert.equal(playbacks, 1);
});

test('rekordbox progressive MP3 剥离 ID3v2/ID3v1 标签并保留原始采样率（防 Windows libmpg123 拒收）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-sc-rb-noid3-'));
  const rawFrames = mp3(320, 48000);
  const id3v2 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, ...Buffer.alloc(16, 0x41)]);
  const id3v1 = Buffer.concat([Buffer.from('TAG'), Buffer.alloc(125, 0x00)]);
  const taggedMp3 = Buffer.concat([id3v2, rawFrames, id3v1]);

  const audioSrv = http.createServer((_req, res) => {
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': String(taggedMp3.length)});
    res.end(taggedMp3);
  });
  await new Promise((r) => audioSrv.listen(0, '127.0.0.1', r));
  const audioUrl = 'http://127.0.0.1:' + audioSrv.address().port + '/tagged.mp3';

  const provider = {
    getTrack: (id) => ({id, title: 'Tagged ' + id, artists: [{id: 'a1', name: 'DJ'}], durationMs: 180000}),
    resolvePlayback: () => ({url: audioUrl, mimeType: 'audio/mpeg', format: 'mp3', bitrate: 320000}),
  };
  const services = createServices('rekordbox', {stateDir: path.join(dir, 'state'), providers: {amber: provider}});
  services.accounts.saveProvider('amber', {uid: '99', cookie: 'uin=99'});
  const handler = createSoundCloudGateway({services, providerName: 'amber', audioDir: path.join(dir, 'audio')});
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    await new Promise((r) => { audioSrv.close(r); audioSrv.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const rbHeaders = {'user-agent': 'rekordbox/7.2.14'};

  const playRes = await req(base + '/tracks/t-id3/play', {headers: rbHeaders});
  assert.equal(playRes.status, 200);
  const streamPath = new URL(playRes.body.media.http).pathname;
  const fullRes = await fetch(base + streamPath, {headers: rbHeaders});
  assert.equal(fullRes.status, 200);
  const out = Buffer.from(await fullRes.arrayBuffer());
  assert.notEqual(out.subarray(0, 3).toString('latin1'), 'ID3');
  assert.equal(out[0], 0xff);
  assert.equal(out[1] & 0xe0, 0xe0);
  assert.notEqual(out.subarray(out.length - 128, out.length - 125).toString('latin1'), 'TAG');
  assert.equal(inspectMp3(out)?.sampleRate, 48000);
});

test('Cross DJ SoundCloud 适配：直跳 URL Scheme、Go+ 权益、歌单顶层数组、me/stream、trending、.json 与 http_hq 渐进播放', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-sc-crossdj-'));
  const audioBytes = mp3(320, 44100);
  let downloads = 0;
  let ffmpegInvoked = 0;
  const audioSrv = http.createServer((_req, res) => {
    downloads++;
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': String(audioBytes.length)});
    res.end(audioBytes);
  });
  await new Promise((r) => audioSrv.listen(0, '127.0.0.1', r));
  const audioUrl = 'http://127.0.0.1:' + audioSrv.address().port + '/cross.mp3';

  const sampleTrack = {
    id: 'cdj-1', title: 'Cross Track',
    artists: [{id: 'a1', name: 'DJ Cross'}],
    album: {title: 'Club Pack', cover: 'https://p1.music.126.net/cover.jpg'},
    durationMs: 210000, bpm: 128, year: 2025,
  };
  const provider = {
    chartPlaylistId: 'chart-1',
    getTrack: (id) => ({...sampleTrack, id}),
    getUserPlaylists: () => ({items: [{id: 'pl-1', title: 'Cross Set', trackCount: 1, owned: true}], total: 1}),
    getPlaylist: (id) => {
      if (id === '999999') throw Object.assign(new Error('not found'), {code: 'NOT_FOUND', status: 404});
      return {id, title: 'Cross Set', trackCount: 1, owned: true};
    },
    getPlaylistTracks: (id) => {
      if (id === '999999') throw Object.assign(new Error('not found'), {code: 'NOT_FOUND', status: 404});
      return {items: [sampleTrack], total: 1};
    },
    getLikedTracks: () => ({items: [sampleTrack], total: 1}),
    searchTracks: () => ({items: [sampleTrack], total: 1}),
    resolvePlayback: () => ({url: audioUrl, mimeType: 'audio/mpeg', format: 'mp3', bitrate: 320000}),
  };
  const services = createServices('crossdj', {stateDir: path.join(dir, 'state'), providers: {amber: provider}});
  services.accounts.saveProvider('amber', {uid: '88', cookie: 'uin=88'});
  const handler = createSoundCloudGateway({
    services,
    providerName: 'amber',
    audioDir: path.join(dir, 'audio'),
    spawnImpl: scriptedSpawn(() => { ffmpegInvoked++; throw new Error('Cross DJ native MP3 should not invoke ffmpeg'); }),
  });
  const server = http.createServer((req, res) => {
    if (req.headers['x-test-client']) req._bridgeClient = req.headers['x-test-client'];
    return handler(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    await new Promise((r) => { audioSrv.close(r); audioSrv.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const cdjHeaders = {'x-test-client': 'crossdj', authorization: 'OAuth dj-music-bridge-soundcloud.crossdj'};

  // 1) /authorize with auth.mixvibes.com redirect directly 302s to Cross DJ custom URL scheme even with text/html Accept
  const state = encodeURIComponent('applicationID=com.mixvibes.CrossDJiPhone&applicationFriendlyName=CrossDJ&serviceName=SoundCloud Go+');
  const authRes = await fetch(base + '/authorize?client_id=hHcbbIzMmJe9TLOnrY8BAi66H2v3YMsN&redirect_uri=' + encodeURIComponent('https://auth.mixvibes.com/soundcloud/') + '&response_type=code&state=' + state, {
    redirect: 'manual',
    headers: {accept: 'text/html', 'x-test-client': 'crossdj'},
  });
  assert.equal(authRes.status, 302);
  assert.equal(authRes.headers.get('location'), 'com.mixvibes.CrossDJiPhone://auth/soundcloud/?code=dj-music-bridge-soundcloud.crossdj&serviceName=SoundCloudGo');

  // 2) /oauth/token exchanges authorization_code for .crossdj token
  const tokenRes = await req(base + '/oauth/token', {
    method: 'POST',
    headers: {'content-type': 'application/x-www-form-urlencoded', 'x-test-client': 'crossdj'},
    body: 'grant_type=authorization_code&code=dj-music-bridge-soundcloud.crossdj&client_id=hHcbbIzMmJe9TLOnrY8BAi66H2v3YMsN',
  });
  assert.equal(tokenRes.status, 200);
  assert.equal(tokenRes.body.access_token, 'dj-music-bridge-soundcloud.crossdj');

  // 3) /me includes likes_count and /me/features grants content_high_tier
  const meRes = await req(base + '/me', {headers: cdjHeaders});
  assert.equal(meRes.status, 200);
  assert.equal(typeof meRes.body.likes_count, 'number');
  const featRes = await req(base + '/me/features', {headers: cdjHeaders});
  assert.equal(featRes.status, 200);
  assert.equal(featRes.body.features.content_high_tier, true);

  // 4) /users/me/playlists returns collection; /playlists/soundcloud:playlists:<id>/tracks returns top-level array for Cross DJ
  const plsRes = await req(base + '/users/me/playlists?limit=50&offset=0', {headers: cdjHeaders});
  assert.equal(plsRes.status, 200);
  assert.equal(plsRes.body.collection.length, 1);
  const plNumId = plsRes.body.collection[0].id;

  const tracksArrRes = await req(base + '/playlists/soundcloud:playlists:' + plNumId + '/tracks?limit=50&offset=0', {headers: cdjHeaders});
  assert.equal(tracksArrRes.status, 200);
  assert.equal(Array.isArray(tracksArrRes.body), true);
  assert.equal(tracksArrRes.body.length, 1);
  assert.equal(tracksArrRes.body[0].title, 'Cross Track');
  assert.equal(tracksArrRes.body[0].release_year, 2025);
  const trackNumId = tracksArrRes.body[0].id;
  assert.equal(tracksArrRes.body[0].stream_url, 'https://api.soundcloud.com/tracks/' + trackNumId + '/stream');

  // Non-Cross DJ client still gets {collection: [...]} and /v2/ stream_url
  const otherClientRes = await req(base + '/playlists/soundcloud:playlists:' + plNumId + '/tracks?limit=50&offset=0', {headers: {'x-test-client': 'serato'}});
  assert.equal(otherClientRes.status, 200);
  assert.equal(Array.isArray(otherClientRes.body.collection), true);
  assert.equal(otherClientRes.body.collection[0].stream_url, 'https://api.soundcloud.com/v2/tracks/' + trackNumId + '/stream');

  // Missing playlist tracks returns [] for Cross DJ
  const missingPlRes = await req(base + '/playlists/soundcloud:playlists:999999/tracks', {headers: cdjHeaders});
  assert.equal(missingPlRes.status, 200);
  assert.deepEqual(missingPlRes.body, []);

  // 5) /me/stream wraps tracks in {collection: [{item: ...}]}
  const streamTabRes = await req(base + '/me/stream?limit=25&offset=0', {headers: cdjHeaders});
  assert.equal(streamTabRes.status, 200);
  assert.equal(streamTabRes.body.collection[0].item.title, 'Cross Track');

  // 6) /trending provides categories.music and /trending/music returns tracks
  const trendRes = await req(base + '/trending', {headers: cdjHeaders});
  assert.equal(trendRes.status, 200);
  assert.equal(Array.isArray(trendRes.body.categories?.music), true);
  const trendMusicRes = await req(base + '/trending/music?genres=Trending', {headers: cdjHeaders});
  assert.equal(trendMusicRes.status, 200);
  assert.equal(trendMusicRes.body.collection.length, 1);

  // 7) /tracks/<id>.json resolves numeric track ID
  const detailRes = await req(base + '/tracks/' + trackNumId + '.json', {headers: cdjHeaders});
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.id, trackNumId);

  // 8) /play prewarms progressive MP3 and populates both http and http_hq without invoking ffmpeg
  const playRes = await req(base + '/tracks/soundcloud:tracks:' + trackNumId + '/play', {headers: cdjHeaders});
  assert.equal(playRes.status, 200);
  assert.match(playRes.body.media.http_hq, /\/stream\.mp3$/);
  assert.equal(playRes.body.media.http, playRes.body.media.http_hq);
  assert.equal(downloads, 1);
  assert.equal(ffmpegInvoked, 0);

  const streamPath = new URL(playRes.body.media.http_hq).pathname;
  const rangeRes = await fetch(base + streamPath, {headers: {...cdjHeaders, range: 'bytes=0-127'}});
  assert.equal(rangeRes.status, 206);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), audioBytes.subarray(0, 128));
  assert.equal(downloads, 1);
});
