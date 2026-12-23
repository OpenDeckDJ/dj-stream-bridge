'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {promisify} = require('node:util');
const {execFile} = require('node:child_process');
const {pipeline} = require('node:stream/promises');
const {Readable, Transform} = require('node:stream');
const {bundledMediaTool} = require('./media-tools');

const probe = promisify(execFile);
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const DEFAULT_IDLE_TIMEOUT_MS = 60000;

function timeoutError(message) {
  return Object.assign(new Error(message), {status: 502, code: 'UPSTREAM_TIMEOUT', timeout: true});
}

class IdleWatch extends Transform {
  constructor(onActive, onPause) {
    super();
    this._onActive = onActive;
    this._onPause = onPause;
  }

  _read(size) {
    this._onActive();
    super._read(size);
  }

  _transform(chunk, _enc, done) {
    if (this.push(chunk)) this._onActive();
    else this._onPause();
    done();
  }
}

function createAbortGuard(disconnectSignal, onTimeout) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  const disarm = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const arm = (ms) => {
    disarm();
    if (!(ms > 0) || controller.signal.aborted) return;
    timer = setTimeout(() => {
      if (disconnectSignal.aborted) return;
      timedOut = true;
      if (typeof onTimeout === 'function') onTimeout();
      controller.abort();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  };
  const onDisconnect = () => controller.abort();
  if (disconnectSignal.aborted) controller.abort();
  else disconnectSignal.addEventListener('abort', onDisconnect, {once: true});
  return {
    signal: controller.signal,
    arm,
    disarm,
    isTimedOut: () => timedOut,
    dispose: () => {
      disarm();
      disconnectSignal.removeEventListener('abort', onDisconnect);
    },
  };
}

function mediaError(status) {
  if (status === 401 || status === 403) {
    return Object.assign(new Error('媒体服务器拒绝读取这首曲目'), {status: 403});
  }
  if (status === 429) {
    return Object.assign(new Error('媒体服务器暂时限制请求频率'), {status: 429});
  }
  return new Error('音源暂时不可用');
}

function byteRange(value, length) {
  if (value === undefined) return {start: 0, end: length - 1};
  const m = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, length - Number(m[2]));
  const end = !m[1] || !m[2] ? length - 1 : Math.min(Number(m[2]), length - 1);
  return Number.isSafeInteger(start) && start <= end && start < length ? {start, end} : null;
}

function serveLocalFile(req, res, file, contentType) {
  const length = fs.statSync(file).size;
  const range = byteRange(req.headers.range, length);
  if (!range) {
    res.writeHead(416, {'Content-Range': 'bytes */' + length, 'Cache-Control': 'no-store'});
    return res.end();
  }
  const headers = {
    'Content-Type': contentType, 'Accept-Ranges': 'bytes',
    'Content-Length': range.end - range.start + 1, 'Cache-Control': 'no-store',
  };
  if (req.headers.range !== undefined) headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + length;
  res.writeHead(req.headers.range !== undefined ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();
  const input = fs.createReadStream(file, {start: range.start, end: range.end});
  return pipeline(input, res).catch((error) => {
    input.destroy();
    if (!res.closed && !res.destroyed && !res.writableEnded) throw error;
  });
}

async function sendTrial(source, req, res, disconnectSignal, {connectTimeoutMs, idleTimeoutMs}) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dj-bridge-preview-'));
  const file = path.join(dir, 'preview');
  const guard = createAbortGuard(disconnectSignal);
  try {
    guard.arm(connectTimeoutMs);
    let upstream;
    try {
      upstream = await fetch(source.url, {signal: guard.signal});
    } catch (error) {
      if (guard.isTimedOut()) throw timeoutError('媒体服务器响应超时');
      throw error;
    }
    guard.disarm();
    if (upstream.status !== 200 || !upstream.body) {
      await upstream.body?.cancel();
      throw mediaError(upstream.status);
    }
    let length = 0;
    const bound = new Transform({transform(chunk, enc, done) {
      guard.arm(idleTimeoutMs);
      length += chunk.length;
      if (length > 32 * 1024 * 1024) return done(new Error('试听文件超出大小限制'));
      done(null, chunk);
    }});
    guard.arm(idleTimeoutMs);
    try {
      await pipeline(Readable.fromWeb(upstream.body), bound, fs.createWriteStream(file, {mode: 0o600}), {signal: guard.signal});
    } catch (error) {
      if (guard.isTimedOut()) throw timeoutError('媒体传输超时');
      throw error;
    }
    guard.disarm();
    const {stdout} = await probe(bundledMediaTool('ffprobe') || 'ffprobe', ['-v', 'error', '-protocol_whitelist', 'file',
      '-format_whitelist', 'mp3,flac,mov,aac,ogg,wav', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', file], {signal: disconnectSignal, timeout: 8000, windowsHide: true});
    const seconds = Number(stdout.trim());
    if (!(seconds > 0 && seconds <= source.trial.end - source.trial.start)) {
      throw Object.assign(new Error('音频长度与平台授权的试听区间不符'), {status: 403});
    }
    const range = byteRange(req.headers.range, length);
    if (!range) {
      res.writeHead(416, {'Content-Range': 'bytes */' + length});
      return res.end();
    }
    const partial = req.headers.range !== undefined;
    const headers = {'Content-Type': source.mimeType || 'application/octet-stream',
      'Accept-Ranges': 'bytes', 'Content-Length': range.end - range.start + 1};
    if (partial) headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + length;
    res.writeHead(partial ? 206 : 200, headers);
    if (req.method === 'HEAD') return res.end();
    await pipeline(fs.createReadStream(file, range), res, {signal: disconnectSignal});
  } finally {
    guard.dispose();
    await fs.promises.rm(dir, {force: true, recursive: true});
  }
}

async function sendAudio(source, req, res, options = {}) {
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const disconnect = new AbortController();
  let cause = null;
  const note = (next) => {
    if (!cause && next) cause = next;
  };
  const mark = (error) => {
    if (!cause) {
      if (req.aborted) note('client_abort');
      else note('upstream_error');
    }
    if (error && typeof error === 'object') error.mediaCause = cause;
    return error;
  };
  const onClose = () => {
    if (res.writableEnded) return;
    if (req.aborted) note('client_abort');
    else note('upstream_error');
    if (!disconnect.signal.aborted) disconnect.abort();
  };
  const onAbort = () => {
    note('client_abort');
    if (!disconnect.signal.aborted) disconnect.abort();
  };
  const destroyResponse = res.destroy;
  res.destroy = function destroy(error) {
    if (!req.aborted && !disconnect.signal.aborted && cause !== 'timeout' && cause !== 'client_abort') {
      note('upstream_error');
    }
    return destroyResponse.call(this, error);
  };
  res.once('close', onClose);
  req.once('aborted', onAbort);
  try {
    if (source.trial) {
      return await sendTrial(source, req, res, disconnect.signal, {connectTimeoutMs, idleTimeoutMs});
    }

    // 部分音频服务要求提供 User-Agent。
    const headers = {'Accept-Encoding': 'identity', 'User-Agent': 'Mozilla/5.0', Accept: '*/*'};
    if (req.headers.range) headers.Range = req.headers.range;
    const guard = createAbortGuard(disconnect.signal, () => note('timeout'));
    try {
      guard.arm(connectTimeoutMs);
      let upstream;
      try {
        upstream = await fetch(source.url, {method: req.method, headers, signal: guard.signal});
      } catch (error) {
        if (guard.isTimedOut()) throw mark(timeoutError('媒体服务器响应超时'));
        throw mark(error);
      }
      guard.disarm();
      if (![200, 206, 416].includes(upstream.status)) {
        await upstream.body?.cancel();
        throw mark(mediaError(upstream.status));
      }
      const HEADER_NAMES = [
        ['accept-ranges', 'Accept-Ranges'],
        ['content-length', 'Content-Length'],
        ['content-range', 'Content-Range'],
        ['content-type', 'Content-Type'],
      ];
      const outgoing = {};
      for (const [lower, canonical] of HEADER_NAMES) {
        if (upstream.headers.has(lower)) outgoing[canonical] = upstream.headers.get(lower);
      }
      // 显式指定或上游 CDN 返回通用/表单类型时，以曲库真实音频 MIME 为准（避免 FLAC 被上游标成 audio/mpeg 导致客户端拒收）。
      if (options.contentType) {
        outgoing['Content-Type'] = options.contentType;
      } else if (source.mimeType && /^application\/(?:x-www-form-urlencoded|octet-stream)(?:;|$)/i.test(outgoing['Content-Type'] || '')) {
        outgoing['Content-Type'] = source.mimeType;
      }
      if (!outgoing['Accept-Ranges'] && (upstream.status === 206 || outgoing['Content-Range'])) {
        outgoing['Accept-Ranges'] = 'bytes';
      }
      outgoing['Cache-Control'] = 'no-store';
      if (upstream.headers.has('content-encoding')) delete outgoing['Content-Length'];
      res.writeHead(upstream.status, outgoing);
      if (req.method === 'HEAD') {
        await upstream.body?.cancel();
        res.end();
        return;
      }
      if (upstream.body) {
        const watch = new IdleWatch(() => guard.arm(idleTimeoutMs), () => guard.disarm());
        guard.arm(idleTimeoutMs);
        try {
          await pipeline(Readable.fromWeb(upstream.body), watch, res, {signal: guard.signal});
        } catch (error) {
          if (cause === 'client_abort') {
            await upstream.body?.cancel().catch(() => {});
            throw mark(error);
          }
          if (guard.isTimedOut() || cause === 'timeout') throw mark(timeoutError('媒体传输超时'));
          note('upstream_error');
          throw mark(error);
        }
      } else {
        res.end();
      }
    } finally {
      guard.dispose();
    }
  } finally {
    res.removeListener('close', onClose);
    req.removeListener('aborted', onAbort);
  }
}

async function serveLiveStream(req, res, live, onError) {
  const fail = (err) => {
    if (typeof onError === 'function') return onError(err);
    throw err;
  };
  if (live.done) {
    if (live.error) return fail(live.error);
    if (live.readyFile) return serveLocalFile(req, res, live.readyFile, live.mimeType);
  }
  const chunks = live.chunks;
  if (!chunks) {
    if (live.readyFile) return serveLocalFile(req, res, live.readyFile, live.mimeType);
    return fail(live.error || Object.assign(new Error('音源暂时不可用'), {status: 502}));
  }
  const range = byteRange(req.headers.range, live.expectedBytes);
  if (!range) {
    res.writeHead(416, {'Content-Range': 'bytes */' + live.expectedBytes, 'Cache-Control': 'no-store'});
    return res.end();
  }
  const partial = req.headers.range !== undefined;
  const headers = {
    'Content-Type': live.mimeType, 'Accept-Ranges': 'bytes',
    'Content-Length': range.end - range.start + 1, 'Cache-Control': 'no-store',
  };
  if (partial) headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + live.expectedBytes;
  res.writeHead(partial ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();

  live.activeReaders += 1;
  try {
    let pos = range.start;
    const targetEnd = range.end + 1;
    let chunkIdx = 0;
    let chunkBase = 0;
    while (pos < targetEnd) {
      if (req.aborted || res.destroyed || res.closed) return;
      if (live.error) { res.destroy(live.error); return; }
      while (chunkIdx < chunks.length && pos < targetEnd) {
        const buf = chunks[chunkIdx];
        const chunkEnd = chunkBase + buf.length;
        if (chunkEnd <= pos) { chunkBase = chunkEnd; chunkIdx += 1; continue; }
        const sliceStart = Math.max(0, pos - chunkBase);
        const sliceEnd = Math.min(buf.length, targetEnd - chunkBase);
        const slice = (sliceStart === 0 && sliceEnd === buf.length) ? buf : buf.subarray(sliceStart, sliceEnd);
        pos += slice.length;
        if (sliceEnd === buf.length) { chunkBase = chunkEnd; chunkIdx += 1; }
        if (!res.write(slice)) {
          await new Promise((resolve) => {
            if (res.destroyed || res.closed) return resolve();
            const done = () => {
              res.removeListener('drain', done);
              res.removeListener('close', done);
              res.removeListener('error', done);
              resolve();
            };
            res.once('drain', done);
            res.once('close', done);
            res.once('error', done);
          });
          if (req.aborted || res.destroyed || res.closed) return;
        }
      }
      if (pos >= targetEnd) break;
      if (live.done) {
        if (live.error || pos < targetEnd) { res.destroy(live.error || new Error('incomplete live stream')); return; }
        break;
      }
      await live.waitForUpdate(res);
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  } finally {
    live.activeReaders = Math.max(0, live.activeReaders - 1);
    live.maybeReleaseBuffers();
  }
}

module.exports = {sendAudio, serveLocalFile, serveLiveStream, byteRange, DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS};
