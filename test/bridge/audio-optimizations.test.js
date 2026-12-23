'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');

const {mp3, flac} = require('./fixtures/audio');
const {inspectAudio} = require('../../src/host/catalog/audio-file');
const {inspectMp3, parseMp3Header, stripMp3TagsBuffer} = require('../../src/host/catalog/mp3');
const {inspectAac} = require('../../src/bridge/gateways/aac-fmp4');
const {createServices} = require('../../src/bridge/service');
const {createTidalGateway} = require('../../src/bridge/gateways/tidal');
const {createSoundCloudGateway} = require('../../src/bridge/gateways/soundcloud');
const {createPlaybackTable} = require('../../src/host/catalog/playback');
const {createOnlineSource} = require('../../src/host/catalog/online-source');
const {createAudioSettingsStore} = require('../../src/host/catalog/audio-settings');
const ids = require('../../src/host/catalog/source-ids');

function makeBigMp3(bitrateKbps = 320, sampleRate = 44100, frames = 60) {
  const unit = mp3(bitrateKbps, sampleRate);
  const copies = Math.max(1, Math.ceil(frames / 8));
  return Buffer.concat(Array.from({length: copies}, () => unit));
}

function makeBigFlac(padBytes = 96 * 1024) {
  return Buffer.concat([flac, Buffer.alloc(padBytes, 0x5a)]);
}

test('inspectAudio 纯 JS 优先解析 FLAC 与 AAC-LC M4A，不拉起 ffprobe 子进程', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-pure-inspect-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const flacFile = path.join(dir, 'sample.flac');
  const aacFile = path.join(dir, 'sample.m4a');
  fs.writeFileSync(flacFile, flac);
  fs.copyFileSync(path.join(__dirname, 'fixtures/silence.m4a'), aacFile);

  // Point FFPROBE + PATH to non-existent directory so any accidental ffprobe spawn fails immediately
  const prevFfprobe = process.env.FFPROBE;
  const prevPath = process.env.PATH;
  process.env.FFPROBE = path.join(dir, 'missing-ffprobe');
  process.env.PATH = dir;
  t.after(() => {
    if (prevFfprobe === undefined) delete process.env.FFPROBE; else process.env.FFPROBE = prevFfprobe;
    if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
  });

  const flacInfo = await inspectAudio(flacFile, inspectAac);
  assert.equal(flacInfo.format, 'flac');
  assert.equal(flacInfo.lossless, true);
  assert.equal(flacInfo.sampleRate, 44100);

  const aacInfo = await inspectAudio(aacFile, inspectAac);
  assert.equal(aacInfo.format, 'm4a');
  assert.equal(aacInfo.codec, 'aac');
  assert.equal(aacInfo.profile, 'LC');
  assert.equal(aacInfo.sampleRate, 44100);
  assert.equal(aacInfo.lossless, false);
  assert.ok(aacInfo.bitrate > 0);
});

test('parseMp3Header 与 stripMp3TagsBuffer 准确校验码率、拒绝未知 VBR 并无损剥离多层 ID3 标签', () => {
  const cbr320 = makeBigMp3(320, 48000, 32);
  const id3v2a = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, ...Buffer.alloc(16, 0x41)]);
  const id3v2b = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x08, ...Buffer.alloc(8, 0x42)]);
  const id3v1 = Buffer.concat([Buffer.from('TAG'), Buffer.alloc(125, 0x00)]);
  const tagged = Buffer.concat([id3v2a, id3v2b, cbr320, id3v1]);

  // Prefix-only probe succeeds on first 16 KB
  const probed = parseMp3Header(tagged.subarray(0, 16384), tagged.length);
  assert.equal(probed.status, 'ok');
  assert.equal(probed.audio.format, 'mp3');
  assert.equal(probed.audio.sampleRate, 48000);
  assert.equal(probed.audio.bitrate, 320000);

  // Low bitrate 128 kbps detected accurately on prefix
  const cbr128 = makeBigMp3(128, 44100, 32);
  const low = parseMp3Header(cbr128.subarray(0, 8192), cbr128.length);
  assert.equal(low.status, 'ok');
  assert.equal(low.audio.bitrate, 128000);

  // Non-MP3 rejected cleanly
  assert.equal(parseMp3Header(flac, flac.length).status, 'not_mp3');

  // VBR without Xing header returns vbr_unknown so caller safely falls back to full inspectMp3
  const mixedVbr = Buffer.concat([mp3(128, 44100).subarray(0, 417 * 2), mp3(320, 44100)]);
  assert.equal(parseMp3Header(mixedVbr, mixedVbr.length * 4).status, 'vbr_unknown');

  // Stacked ID3v2 + ID3v1 stripped cleanly in pure JS
  const stripped = stripMp3TagsBuffer(tagged);
  assert.ok(stripped);
  assert.deepEqual(stripped.buffer, cbr320);
  assert.equal(stripped.audio.sampleRate, 48000);
  assert.equal(stripped.audio.bitrate, 320000);
});

test('VirtualDJ OnlineSource 渐进式头校验 + 边下边传：上游未传完即返回 /v1/audio 且落盘复用与低码率拦截均生效', async (t) => {
  const payload = makeBigFlac(128 * 1024);
  const lowMp3 = makeBigMp3(128, 44100, 32);
  let gate = Promise.withResolvers();
  let mode = 'flac';
  let upstreamHits = 0;

  const origin = http.createServer(async (req, res) => {
    upstreamHits += 1;
    const data = mode === 'flac' ? payload : lowMp3;
    res.writeHead(200, {'Content-Type': mode === 'flac' ? 'audio/flac' : 'audio/mpeg', 'Content-Length': String(data.length)});
    // Send first 16 KB immediately, hold the rest until gate resolves
    res.write(data.subarray(0, 16384));
    try {
      await gate.promise;
      if (!res.destroyed) res.end(data.subarray(16384));
    } catch {
      res.destroy();
    }
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { origin.close(r); origin.closeAllConnections?.(); }));

  const audioSettings = createAudioSettingsStore();
  const playback = createPlaybackTable();
  const online = createOnlineSource({audioSettings});
  const provider = {
    searchTracks: () => ({items: [], total: 0}),
    resolvePlayback: async () => ({
      url: 'http://127.0.0.1:' + origin.address().port + '/' + mode,
      mimeType: mode === 'flac' ? 'audio/flac' : 'audio/mpeg',
      format: mode,
      bitrate: 900000,
    }),
  };

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1:' + srv.address().port);
    const json = (status, body) => {
      res.writeHead(status, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(body));
    };
    try {
      if (url.pathname.startsWith('/v1/audio/')) {
        await online.audio({req, res, url, client: 'virtualdj', playback});
        return;
      }
      const handled = await online.route({
        req, res, url, json, client: 'virtualdj', slot: 'one', providerName: 'demo',
        provider, playback, route: url.pathname,
      });
      if (!handled) json(404, {error: 'not found'});
    } catch (err) {
      if (!res.headersSent) json(err.status || 502, {error: err.message, code: err.code});
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(async () => {
    gate.resolve();
    playback.close();
    await new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); });
  });

  const base = 'http://127.0.0.1:' + srv.address().port;
  const uid = ids.uniqueId('one', 'demo', 't-live-1');

  // 1) /stream-url MUST return 200 BEFORE upstream finishes sending remaining bytes!
  const streamMetaRes = await fetch(base + '/stream-url?uniqueId=' + encodeURIComponent(uid));
  assert.equal(streamMetaRes.status, 200);
  const streamMeta = await streamMetaRes.json();
  assert.equal(streamMeta.mimeType, 'audio/flac');

  // 2) Start streaming /v1/audio/<id> live, then release upstream gate
  const audioPromise = fetch(streamMeta.url).then(async (r) => ({status: r.status, type: r.headers.get('content-type'), buf: Buffer.from(await r.arrayBuffer())}));
  await new Promise((r) => setTimeout(r, 40));
  gate.resolve();
  const streamed = await audioPromise;
  assert.equal(streamed.status, 200);
  assert.equal(streamed.type, 'audio/flac');
  assert.deepEqual(streamed.buf, payload);
  assert.equal(upstreamHits, 1);

  // 3) Second Range request hits the committed disk file cleanly without hitting upstream again
  const rangeRes = await fetch(streamMeta.url, {headers: {Range: 'bytes=0-63'}});
  assert.equal(rangeRes.status, 206);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), payload.subarray(0, 64));
  assert.equal(upstreamHits, 1);

  // 4) Low-bitrate 128k MP3 is rejected immediately on header probe while upstream is still paused
  mode = 'mp3';
  gate = Promise.withResolvers();
  const rejected = await fetch(base + '/stream-url?uniqueId=' + encodeURIComponent(ids.uniqueId('one', 'demo', 't-low')));
  assert.equal(rejected.status, 403);
  gate.resolve();
});

test('TIDAL 网关直通 MP3 边下边传 + playbackinfopostpaywall 去重 catalog.track 查询', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-tidal-live-mp3-'));
  const bigMp3 = makeBigMp3(320, 44100, 120);
  const gate = Promise.withResolvers();
  let getTrackCalls = 0;

  const origin = http.createServer(async (_req, res) => {
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': String(bigMp3.length)});
    res.write(bigMp3.subarray(0, 16384));
    await gate.promise;
    if (!res.destroyed) res.end(bigMp3.subarray(16384));
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  const audioUrl = 'http://127.0.0.1:' + origin.address().port + '/song.mp3';

  const provider = {
    authKind: 'session',
    searchTracks: () => ({
      items: [{provider: 'amber', id: 'raw-42', title: 'Live MP3', artists: [{id: 'a1', name: 'DJ'}], album: {id: 'al1', title: 'Alb'}, durationMs: 180000}],
      total: 1,
    }),
    getTrack: (id) => {
      getTrackCalls += 1;
      return {provider: 'amber', id, title: 'Live MP3', artists: [{id: 'a1', name: 'DJ'}], album: {id: 'al1', title: 'Alb'}, durationMs: 180000};
    },
    resolvePlayback: () => ({url: audioUrl, mimeType: 'audio/mpeg', format: 'mp3', bitrate: 320000}),
  };
  const services = createServices('generic', {stateDir: path.join(dir, 'state'), providers: {amber: provider}});
  services.accounts.save({uid: '42', cookie: 'session=ok'});
  services.audioSettings.save({quality: 'exhigh', allowLowBitrate: false});
  const srv = http.createServer(createTidalGateway({services, providerName: 'amber', audioDir: path.join(dir, 'audio')}));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(async () => {
    gate.resolve();
    await new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); });
    await new Promise((r) => { origin.close(r); origin.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const base = 'http://127.0.0.1:' + srv.address().port;
  const search = await (await fetch(base + '/v1/search/tracks?query=live')).json();
  const tid = search.items[0].id;
  const infoRes = await fetch(base + '/v1/tracks/' + tid + '/playbackinfopostpaywall?audioquality=HIGH', {
    headers: {'User-Agent': 'djay Pro/6.0'},
  });
  assert.equal(infoRes.status, 200);
  // Deduplicated: catalog.track called ONCE instead of twice
  assert.equal(getTrackCalls, 1);
  const info = await infoRes.json();
  const manifest = JSON.parse(Buffer.from(info.manifest, 'base64').toString('utf8'));
  assert.equal(manifest.mimeType, 'audio/mpeg');
  const streamPath = new URL(manifest.urls[0]).pathname;

  // Stream live while releasing upstream
  const streamPromise = fetch(base + streamPath, {headers: {'User-Agent': 'djay Pro/6.0'}})
    .then(async (r) => ({status: r.status, buf: Buffer.from(await r.arrayBuffer())}));
  await new Promise((r) => setTimeout(r, 40));
  gate.resolve();
  const streamed = await streamPromise;
  assert.equal(streamed.status, 200);
  assert.deepEqual(streamed.buf, bigMp3);
});

test('SoundCloud rekordbox 带 ID3v2/ID3v1 的 MP3 走纯 JS 零 FFmpeg 剥离且保留 48 kHz', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-sc-pure-strip-'));
  const rawFrames = mp3(320, 48000);
  const id3v2 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, ...Buffer.alloc(16, 0x41)]);
  const id3v1 = Buffer.concat([Buffer.from('TAG'), Buffer.alloc(125, 0x00)]);
  const taggedMp3 = Buffer.concat([id3v2, rawFrames, id3v1]);

  const audioSrv = http.createServer((_req, res) => {
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': String(taggedMp3.length)});
    res.end(taggedMp3);
  });
  await new Promise((r) => audioSrv.listen(0, '127.0.0.1', r));
  const audioUrl = 'http://127.0.0.1:' + audioSrv.address().port + '/tagged48.mp3';

  let ffmpegCalls = 0;
  let getTrackCalls = 0;
  const provider = {
    getTrack: (id) => {
      getTrackCalls += 1;
      return {id, title: 'Tagged ' + id, artists: [{id: 'a1', name: 'DJ'}], durationMs: 180000};
    },
    resolvePlayback: () => ({url: audioUrl, mimeType: 'audio/mpeg', format: 'mp3', bitrate: 320000}),
  };
  const services = createServices('rekordbox', {stateDir: path.join(dir, 'state'), providers: {amber: provider}});
  services.accounts.saveProvider('amber', {uid: '99', cookie: 'uin=99'});
  services.unavailablePolicy.save({autoMatch: true});

  const failingSpawn = () => {
    ffmpegCalls += 1;
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    process.nextTick(() => child.emit('error', new Error('ffmpeg should not be called for clean ID3 strip')));
    return child;
  };
  const srv = http.createServer(createSoundCloudGateway({
    services, providerName: 'amber', audioDir: path.join(dir, 'audio'), spawnImpl: failingSpawn,
  }));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); });
    await new Promise((r) => { audioSrv.close(r); audioSrv.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const base = 'http://127.0.0.1:' + srv.address().port;
  const rbHeaders = {'user-agent': 'rekordbox/7.2.14'};
  const playRes = await fetch(base + '/tracks/t-pure/play', {headers: rbHeaders});
  assert.equal(playRes.status, 200);
  assert.equal(ffmpegCalls, 0);
  // /play deduplicates inspectTrackAvailability even with autoMatch enabled
  assert.equal(getTrackCalls, 1);

  const playJson = await playRes.json();
  const streamPath = new URL(playJson.media.http).pathname;
  const fullRes = await fetch(base + streamPath, {headers: rbHeaders});
  assert.equal(fullRes.status, 200);
  const out = Buffer.from(await fullRes.arrayBuffer());
  assert.deepEqual(out, rawFrames);
  assert.equal(inspectMp3(out)?.sampleRate, 48000);
  assert.equal(ffmpegCalls, 0);
});
