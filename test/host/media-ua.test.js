'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {sendAudio} = require('../../src/host/catalog/media');

test('audio relay sends a browser user agent upstream and forwards ranges', async () => {
  let seen = null;
  const upstream = http.createServer((req, res) => {
    seen = req.headers;
    res.writeHead(206, {'Content-Type': 'audio/mpeg', 'Content-Length': 2,
      'Content-Range': 'bytes 0-1/4'});
    res.end(Buffer.from('ab'));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + upstream.address().port + '/a.mp3';

  const server = http.createServer(async (req, res) => {
    try {
      const opts = req.url === '/override' ? {contentType: 'audio/flac'} : {};
      await sendAudio({url, mimeType: 'audio/flac'}, req, res, opts);
    } catch (error) {
      res.writeHead(502); res.end(String(error.message));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/', {headers: {range: 'bytes=0-1'}});
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-type'), 'audio/mpeg');
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from('ab'));
    assert.match(seen['user-agent'], /Mozilla/);
    assert.equal(seen.range, 'bytes=0-1');

    const overridden = await fetch('http://127.0.0.1:' + server.address().port + '/override', {headers: {range: 'bytes=0-1'}});
    assert.equal(overridden.status, 206);
    assert.equal(overridden.headers.get('content-type'), 'audio/flac');
    assert.deepEqual(Buffer.from(await overridden.arrayBuffer()), Buffer.from('ab'));
  } finally {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
    await new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections?.(); });
  }
});
