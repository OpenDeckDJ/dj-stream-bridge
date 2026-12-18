'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {createHash} = require('node:crypto');
const {mp3, flac} = require('./fixtures/audio');
const {writeAacHls} = require('../../src/bridge/gateways/aac-fmp4');
const {markAudioCache} = require('../../src/bridge/gateways/shared');
const {createServices} = require('../../src/bridge/service');
const {createEntryHandler} = require('../../src/bridge/gateways/server');
const {readDiagnostics} = require('../../src/host/diagnostics');

// 11.25 s of stereo silence, encoded once with anullsrc=r=44100:cl=stereo, AAC-LC, +faststart.
// The tests run without ffmpeg, ffprobe, credentials or any external hosts.
const audio = fs.readFileSync(path.join(__dirname, 'fixtures/silence.m4a'));
const playlist = '/v2/tracks/7/p/local/hls.m3u8';

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-aac-'));
  const previous = process.env.FFMPEG;
  process.env.FFMPEG = path.join(dir, process.platform === 'win32' ? 'missing-ffmpeg.exe' : 'missing-ffmpeg');
  const input = {bytes: audio, format: 'm4a', bitrate: 256000, calls: [], downloads: 0};
  const origin = http.createServer(async (_req, res) => {
    input.downloads++;
    await input.hold;
    if (input.partial) res.writeHead(206, {'Content-Range': 'bytes 0-3/' + audio.length});
    res.end(_req.url === '/normal' ? input.normal : input.bytes);
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  const provider = {
    supportsAac: true,
    getTrack: id => ({id, title: 'Silence', artists: [], durationMs: 11250, availability: input.availability || 'full'}),
    resolvePlayback(id, options) {
      input.calls.push(options);
      if (input.error) throw input.error;
      return {url: 'http://127.0.0.1:' + origin.address().port + '/media', format: input.format,
        bitrate: input.bitrate, trial: input.trial};
    },
  };
  const services = createServices('serato', {stateDir: path.join(dir, 'state'), providers: {local: provider}});
  services.audioSettings.save({quality: 'exhigh', allowLowBitrate: true});
  const handler = createEntryHandler({services, soundcloudBindings: {serato: 'local'}, audioDir: dir, log: path.join(dir, 'gateway.log')});
  const server = http.createServer((req, res) => {
    req.headers.host = 'api-partners.soundcloud.com';
    return handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (previous === undefined) delete process.env.FFMPEG;
    else process.env.FFMPEG = previous;
    for (const s of [server, origin]) await new Promise(resolve => { s.close(resolve); s.closeAllConnections(); });
    services.close();
    await readDiagnostics(dir);
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const request = (url, range, method = 'GET') => {
    const target = new URL(url, 'https://api-partners.soundcloud.com');
    assert.equal(target.hostname, 'api-partners.soundcloud.com');
    return fetch('http://127.0.0.1:' + server.address().port + target.pathname + target.search, {
      method, headers: {'User-Agent': 'Serato DJ Pro', ...(range ? {Range: 'bytes=' + range} : {})},
    });
  };
  return {request, input, dir, services, provider, origin: 'http://127.0.0.1:' + origin.address().port};
}

test('Serato entry shares prewarm, preserves edit and roll groups, and serves seekable AAC ranges without FFmpeg', async t => {
  const {request, input, dir} = await fixture(t);
  const {promise, resolve} = Promise.withResolvers();
  input.hold = promise;
  const play = await (await request('/tracks/7/play')).json();
  assert.equal(new URL(play.media.hls).pathname, playlist);
  const pending = [request(play.media.hls), request(playlist)];
  resolve();
  const [first, second] = await Promise.all(pending);
  assert.equal(first.status, 200);
  const body = await first.text();
  assert.equal(await second.text(), body);
  assert.equal(input.downloads, 1);
  assert.ok(input.calls.every(options => options.preferAac && options.level === 'exhigh' && options.allowLow));
  assert.match(body, /^#EXTM3U\n/);
  assert.match(body, /#EXT-X-ENDLIST\n$/);
  const [, uri, initial] = /#EXT-X-MAP:URI="([^"]+)",BYTERANGE="(\d+)@0"/.exec(body);
  const parts = [...body.matchAll(/#EXTINF:([\d.]+),\n#EXT-X-BYTERANGE:(\d+)@(\d+)\n([^\n]+)/g)];
  assert.equal(parts.length, 2);
  assert.ok(Math.abs(parts.reduce((time, m) => time + Number(m[1]), 0) - 11.25) < 1 / 44100);
  const full = Buffer.from(await (await request(uri)).arrayBuffer());
  const head = await request(uri, null, 'HEAD');
  assert.equal(head.headers.get('content-length'), String(full.length));
  assert.equal(head.headers.get('content-type'), 'audio/mp4');
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  async function read(start, end) {
    const response = await request(uri, start + '-' + end);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + full.length);
    const data = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(data, full.subarray(start, end + 1));
    return data;
  }
  const init = await read(0, Number(initial) - 1);
  assert.equal(init.toString('ascii', 4, 8), 'ftyp');
  assert.equal(init.readUInt32BE(init.indexOf('elst') + 16), 1024);
  assert.equal(init.readInt16BE(init.indexOf('sgpd') + 20), -1);
  assert.equal(init.includes('mdat'), false);
  const frames = [];
  let end = full.length;
  for (const [, , length, offset, segment] of parts.reverse()) {
    assert.equal(segment, uri);
    assert.equal(+offset + +length, end);
    const data = await read(+offset, end - 1);
    assert.equal(data.toString('ascii', 4, 8), 'moof');
    const trun = data.indexOf('trun'), sbgp = data.indexOf('sbgp'), payload = data.indexOf('mdat') + 4;
    assert.equal(data.readUInt32BE(trun + 12), payload);
    assert.equal(data.toString('ascii', sbgp + 8, sbgp + 12), 'roll');
    assert.equal(data.readUInt32BE(sbgp + 16), data.readUInt32BE(trun + 8));
    frames.unshift(data.subarray(payload));
    end = +offset;
  }
  assert.equal(end, +initial);
  assert.deepEqual(Buffer.concat(frames), audio.subarray(audio.indexOf('mdat') + 4));
  await read(+parts[0][3] - 8, +parts[0][3] + 7);
  assert.equal((await request(uri, full.length + '-')).status, 416);
  assert.equal((await request(uri.replace('stream-aac.', 'stream.'))).status, 404);
  assert.equal(await (await request(playlist)).text(), body);
  assert.equal(input.downloads, 2);
  const events = await readDiagnostics(dir);
  assert.equal(events.filter(e => e.action === 'remux' && e.status === 'ok').length, 1);
  assert.ok(!events.some(e => e.action === 'transcode'));
});

test('Serato AAC fallback respects the configured bitrate, playback grant and current cache scope', async t => {
  const {request, input, services, dir, provider} = await fixture(t);
  services.audioSettings.save({allowLowBitrate: false});
  assert.equal((await request(playlist)).status, 502);
  assert.equal(input.downloads, 1);
  assert.ok((await readDiagnostics(dir)).some(e => e.code === 'PLAYBACK_LOW_BITRATE'));
  input.bitrate = null;
  assert.equal((await request(playlist)).status, 502);
  assert.equal(input.downloads, 2);
  input.bitrate = 256000;
  services.audioSettings.save({allowLowBitrate: true});
  input.format = 'aac';
  const body = await (await request(playlist)).text();
  const uri = /#EXT-X-MAP:URI="([^"]+)"/.exec(body)[1];
  input.trial = {start: 0, end: 5};
  assert.equal((await request(playlist)).status, 502);
  input.error = Object.assign(new Error('not granted'), {code: 'ACCESS_DENIED'});
  assert.equal((await request(playlist)).status, 502);
  input.error = input.trial = null;
  input.availability = 'unavailable';
  assert.equal((await request(playlist)).status, 403);
  assert.equal(input.downloads, 3);
  input.availability = 'full';
  services.audioSettings.save({quality: 'standard'});
  assert.equal((await request(uri)).status, 404);
  delete provider.supportsAac;
  assert.equal((await request(playlist)).status, 200);
  assert.equal(Object.hasOwn(input.calls.at(-1), 'preferAac'), false);
  assert.equal(input.downloads, 4);
});

async function prepareEncoded(dir, source) {
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, 'stream.m4s');
  const encoded = await writeAacHls(path.join(__dirname, 'fixtures/silence.m4a'), file, 'segment/stream.m4s');
  fs.writeFileSync(path.join(dir, 'index.m3u8'), encoded.manifest);
  markAudioCache(file, createHash('sha256').update(source).digest('hex'));
}

test('verified LC stays native with or without the encoder, regardless of the claimed format', async t => {
  const {request, input, dir} = await fixture(t);
  input.format = 'mp3';
  const native = await (await request(playlist)).text();
  const uri = /#EXT-X-MAP:URI="([^"]+)"/.exec(native)[1];
  assert.match(uri, /stream-aac\.m4s$/);
  fs.writeFileSync(process.env.FFMPEG, 'available', {mode: 0o700});
  assert.equal(await (await request(playlist)).text(), native);
  assert.equal(Object.hasOwn(input.calls.at(-1), 'preferAac'), false);
  assert.equal(await (await request(uri, '4-7')).text(), 'ftyp');
  assert.equal((await readDiagnostics(dir)).filter(e => e.action === 'remux' && e.status === 'ok').length, 1);
  fs.unlinkSync(process.env.FFMPEG);
  input.format = 'flac';
  assert.equal(await (await request(playlist)).text(), native);
});

test('Apple AAC gapless timing trims both complete and partial padding packets in the track and manifest', async t => {
  // 44,144 silent stereo samples at 44.1 kHz, encoded by afconvert -f m4af -d aac -b 128000.
  const input = fs.readFileSync(path.join(__dirname, 'fixtures/apple-lc.m4a'));
  const {dir} = await fixture(t);
  const file = path.join(dir, 'input.m4a'), output = path.join(dir, 'stream.m4s');
  const field = input.indexOf('iTunSMPB') + 24;
  assert.match(input.toString('ascii', field, field + 44), /00000840 00000350/);
  for (const padding of [848, 1024, 1407]) {
    const samples = 47104 - 2112 - padding;
    input.write(' ' + [0, 2112, padding, samples].map((n, i) => n.toString(16).padStart(i === 3 ? 16 : 8, '0')).join(' '), field);
    fs.writeFileSync(file, input);
    const {manifest} = await writeAacHls(file, output, 'stream.m4s');
    const bytes = fs.readFileSync(output);
    const priming = bytes.readUInt32BE(bytes.indexOf('elst') + 16);
    assert.equal(priming, 2112);
    const trun = bytes.indexOf('trun'), count = bytes.readUInt32BE(trun + 8);
    assert.equal(count, Math.ceil((samples + priming) / 1024));
    let duration = -priming;
    for (let i = 0; i < count; i++) duration += bytes.readUInt32BE(trun + 16 + 8 * i);
    assert.equal(duration, samples);
    assert.equal(Math.round(Number(/EXTINF:([\d.]+)/.exec(manifest)[1]) * 44100), samples);
  }
});

test('a cached conversion requires the same authorized media, account, policy and complete ranges', async t => {
  const {request, input, provider, dir, services, origin} = await fixture(t);
  services.audioSettings.save({allowLowBitrate: false});
  const folder = path.join(dir, 'sc-local', 'hls-fmp4', 'local', 'exhigh-guest', '7');
  input.normal = mp3();
  await prepareEncoded(folder, input.normal);
  const preferred = provider.resolvePlayback;
  const normal = {url: origin + '/normal', bitrate: 320000, format: 'mp3'};
  provider.resolvePlayback = (id, opts) => opts.preferAac ? preferred(id, opts) : normal;
  const res = await request(playlist);
  assert.equal(res.status, 200);
  const uri = /#EXT-X-MAP:URI="([^"]+)"/.exec(await res.text())[1];
  assert.equal(await (await request(uri, '4-7')).text(), 'ftyp');
  input.error = Object.assign(new Error('no grant'), {code: 'ACCESS_DENIED'});
  assert.equal((await request(playlist)).status, 502);
  assert.equal((await request(uri)).status, 404);
  input.error = null;
  input.trial = {start: 0, end: 5};
  assert.equal((await request(playlist)).status, 502);
  normal.trial = input.trial;
  input.trial = null;
  assert.equal((await request(playlist)).status, 502);
  normal.trial = null;
  input.normal = mp3(128);
  assert.equal((await request(playlist)).status, 502);
  input.normal = mp3(320, 48000);
  assert.equal((await request(playlist)).status, 502);
  input.normal = mp3();
  normal.bitrate = 128000;
  assert.equal((await request(playlist)).status, 200);
  fs.truncateSync(path.join(folder, 'stream.m4s'), 7);
  assert.equal((await request(playlist)).status, 502);
  await prepareEncoded(folder, input.normal);
  services.slotAccountPolicy = () => ({playbackProfile: {id: 'another'}, hasOverride: true, pbKey: 'another'});
  assert.equal((await request(playlist)).status, 502);
});

test('partial, mislabeled, non-LC, encrypted and inconsistent sources do not publish a playlist or poison retries', async t => {
  const {request, input, dir} = await fixture(t);
  const mutate = (tag, change) => {
    const copy = Buffer.from(audio);
    const at = copy.indexOf(tag);
    assert.ok(at > 0);
    change(copy, at);
    return copy;
  };
  for (input.bytes of [mp3(), flac]) assert.equal((await request(playlist)).status, 502);
  assert.equal(input.downloads, 2);
  input.partial = true;
  input.bytes = audio.subarray(0, 4);
  assert.equal((await request(playlist)).status, 502);
  input.partial = false;
  for (const bytes of [Buffer.from('fLaC-not-an-mp4'), Buffer.from('ID3-not-an-mp4'), audio.subarray(0, -4),
    mutate('mp4a', (b, p) => b.write('enca', p)),
    mutate('stco', (b, p) => b.writeUInt32BE(1, p + 12)),
    mutate(Buffer.from([0x12, 0x10, 0x56, 0xe5, 0]), (b, p) => { b[p] = 0x2a; })]) {
    input.bytes = bytes;
    assert.equal((await request(playlist)).status, 502);
  }
  assert.deepEqual(fs.readdirSync(dir, {recursive: true}).filter(f => /\.m4s$|\.m3u8$|\.part|src-/.test(f)), []);
  input.bytes = audio;
  assert.equal((await request(playlist)).status, 200);
});
