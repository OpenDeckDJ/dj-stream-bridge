'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const {test} = require('node:test');
const {slotHandler} = require('../../src/host/slots');
const {createPlaybackTable} = require('../../src/host/catalog/playback');
const ids = require('../../src/host/catalog/source-ids');

function mp3(kbps = 320, hz = 44100, frames = 12) {
  const length = Math.floor(144000 * kbps / hz);
  const header = ({128: 9, 192: 11, 320: 14}[kbps] << 4) | (hz === 48000 ? 4 : 0);
  const data = Buffer.alloc(length * frames);
  for (let offset = 0; offset < data.length; offset += length) {
    data.writeUInt16BE(0xfffb, offset);
    data[offset + 2] = header;
  }
  return data;
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
    server.closeAllConnections?.();
  }));
  return {server, port: server.address().port, url: 'http://127.0.0.1:' + server.address().port};
}

async function serve(t, options) {
  const playback = options.playback || createPlaybackTable(options.playbackOptions);
  const handler = slotHandler(options.client || 'djay', options.slots, options.plugins, null, {
    account: options.account, bindings: options.bindings, playback, mediaOptions: options.mediaOptions,
  });
  const srv = await listen(t, handler);
  t.after(() => playback.close());
  return {...srv, playback, base: srv.url + '/v1/slots'};
}

test('stream-url propagates auth state, hides upstream URL, and audio honors GET/HEAD/Range/416', async (t) => {
  const bytes = Buffer.from('0123456789');
  const seen = [];
  let signed = true;
  const media = await listen(t, (req, res) => {
    if (req.headers.range === 'bytes=0-3') {
      res.writeHead(206, {'Content-Type': 'audio/mpeg', 'Content-Length': '4', 'Content-Range': 'bytes 0-3/10', 'Accept-Ranges': 'bytes'});
      return req.method === 'HEAD' ? res.end() : res.end(bytes.subarray(0, 4));
    }
    if (req.headers.range === 'bytes=40-50') {
      res.writeHead(416, {'Content-Range': 'bytes */10', 'Content-Length': '0'});
      return res.end();
    }
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': '10', 'Accept-Ranges': 'bytes'});
    return req.method === 'HEAD' ? res.end() : res.end(bytes);
  });
  const provider = {
    searchTracks: () => ({items: [], total: 0}),
    resolvePlayback(id, opts) { seen.push(opts.authenticated); return {url: media.url + '/secret/' + id, mimeType: 'audio/mpeg'}; },
  };
  const {port, base} = await serve(t, {
    plugins: new Map([['amber', {provider, chartId: null}]]),
    slots: new Map([['one', 'amber']]),
    account: () => (signed ? {uid: '7'} : null),
  });
  const uid = ids.uniqueId('one', 'amber', '42');
  const stream = await (await fetch(base + '/one/stream-url?uniqueId=' + encodeURIComponent(uid))).json();
  signed = false;
  await fetch(base + '/one/stream-url?uniqueId=' + encodeURIComponent(uid));
  assert.deepEqual(seen, [true, false]);
  assert.equal(stream.url.startsWith('http://127.0.0.1:' + port + '/v1/audio/'), true);
  assert.equal(stream.url.includes('/secret/'), false);

  const head = await fetch(stream.url, {method: 'HEAD'});
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const partial = await fetch(stream.url, {headers: {Range: 'bytes=0-3'}});
  assert.equal(partial.status, 206);
  assert.equal(await partial.text(), '0123');
  assert.equal((await fetch(stream.url, {headers: {Range: 'bytes=40-50'}})).status, 416);
});

test('stream-url and ranges share the verified audio, then a new load checks the same URL again', async (t) => {
  const high = mp3(320), low = mp3(128);
  let calls = 0;
  const media = await listen(t, (_req, res) => {
    res.writeHead(200, {'Content-Type': 'audio/flac'});
    res.end(++calls === 1 ? high : low);
  });
  const provider = {
    searchTracks: () => ({items: [], total: 0}),
    resolvePlayback: () => ({url: media.url + '/same.flac', bitrate: 320000, mimeType: 'audio/flac'}),
  };
  const {base, playback} = await serve(t, {
    plugins: new Map([['amber', {provider}]]), slots: new Map([['one', 'amber']]),
  });
  const entry = base + '/one/stream-url?uniqueId=' + encodeURIComponent(ids.uniqueId('one', 'amber', '42'));
  const stream = await (await fetch(entry)).json();
  assert.equal(stream.mimeType, 'audio/mpeg');
  const head = await fetch(stream.url, {method: 'HEAD'});
  assert.equal(Number(head.headers.get('content-length')), high.length);
  const partial = await fetch(stream.url, {headers: {Range: 'bytes=0-7'}});
  assert.equal(partial.status, 206);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), high.subarray(0, 8));
  assert.deepEqual(Buffer.from(await (await fetch(stream.url)).arrayBuffer()), high);
  assert.equal(calls, 1);
  assert.equal((await fetch(entry)).status, 403);
  assert.equal(calls, 2);
  const record = playback.acquire(new URL(stream.url).pathname.split('/').at(-1));
  playback.release(record.id);
  playback.close();
  assert.equal(fs.existsSync(record.audioFile), false);
});

test('playback instances isolate clients, survive slot hot-swap, and expire cleanly when idle', async (t) => {
  const playback = createPlaybackTable({idleMs: 25});
  const media = await listen(t, (_req, res) => { res.writeHead(200, {'Content-Type': 'audio/mpeg'}); res.end('amber-audio'); });
  let activeProvider = 'amber';
  const bindings = {
    current() {
      const item = {slot: 'one', provider: activeProvider, bindingId: ids.bindingId('one', activeProvider), bindingRevision: 1};
      return {list: () => [item], get: (_c, s) => (s === 'one' ? item : null)};
    },
  };
  const plugins = new Map([
    ['amber', {provider: {searchTracks: () => ({items: [], total: 0}), resolvePlayback: () => ({url: media.url + '/a'})}}],
    ['cobalt', {provider: {searchTracks: () => ({items: [], total: 0}), resolvePlayback: () => ({url: media.url + '/b'})}}],
  ]);
  const appA = await serve(t, {client: 'djay', plugins, bindings, playback});
  const appB = await serve(t, {client: 'serato', plugins, bindings, playback});

  const stream = await (await fetch(appA.base + '/one/stream-url?uniqueId=' + encodeURIComponent(ids.uniqueId('one', 'amber', '1')))).json();
  const audioPath = new URL(stream.url).pathname;
  // Cross-client probe returns 403 and does not extend TTL.
  assert.equal((await fetch(appB.url + audioPath)).status, 403);
  // Hot-swap slot to cobalt -> existing playback instance still plays original amber audio.
  activeProvider = 'cobalt';
  assert.equal(await (await fetch(stream.url)).text(), 'amber-audio');
  // Idle past TTL -> 404.
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await fetch(stream.url)).status, 404);
});

test('continuous audio stream outlives connect timeout, and client abort closes upstream', async (t) => {
  let upstreamClosed;
  const closed = new Promise((r) => { upstreamClosed = r; });
  let slowMode = true;
  const media = await listen(t, (_req, res) => {
    res.writeHead(200, {'Content-Type': 'audio/mpeg'});
    res.write('chunk1');
    res.on('close', upstreamClosed);
    if (slowMode) {
      setTimeout(() => { if (!res.destroyed) { res.write('chunk2'); res.end(); } }, 90);
    }
  });
  const provider = {searchTracks: () => ({items: [], total: 0}), resolvePlayback: () => ({url: media.url + '/s'})};
  const {base} = await serve(t, {
    plugins: new Map([['amber', {provider}]]),
    slots: new Map([['one', 'amber']]),
    mediaOptions: {connectTimeoutMs: 50, idleTimeoutMs: 200},
  });
  const stream = await (await fetch(base + '/one/stream-url?uniqueId=' + encodeURIComponent(ids.uniqueId('one', 'amber', '1')))).json();
  assert.equal(await (await fetch(stream.url)).text(), 'chunk1chunk2');

  slowMode = false;
  const stream2 = await (await fetch(base + '/one/stream-url?uniqueId=' + encodeURIComponent(ids.uniqueId('one', 'amber', '2')))).json();
  const ac = new AbortController();
  const res = await fetch(stream2.url, {signal: ac.signal});
  const reader = res.body.getReader();
  await reader.read();
  ac.abort();
  await closed;
});
