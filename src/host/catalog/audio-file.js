'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {pipeline} = require('node:stream/promises');
const {Readable} = require('node:stream');
const {fileURLToPath} = require('node:url');
const {bundledMediaTool} = require('./media-tools');
const {assertBitrate} = require('./audio-settings');
const {inspectMp3, parseMp3Header} = require('./mp3');

const probe = promisify(execFile);
const INPUT_FORMATS = 'mp3,flac,mov,aac,ogg,wav,aiff,matroska,ape,asf,mpegts';
const fileInput = ['-protocol_whitelist', 'file', '-format_whitelist', INPUT_FORMATS];
const unsupported = () => Object.assign(new Error('未识别到可播放的音频'), {code: 'UNSUPPORTED_TYPE'});
const incomplete = () => Object.assign(new Error('音源不完整'), {code: 'INCOMPLETE_AUDIO'});
const isLc = audio => audio.codec === 'aac' && audio.profile === 'LC' && audio.channels <= 2;

function gaplessTiming(tag, ticks) {
  const fields = /^\s*[0-9a-f]{8} ([0-9a-f]{8}) ([0-9a-f]{8}) ([0-9a-f]{16})/i.exec(tag);
  if (!fields) return null;
  const [priming, padding, duration] = fields.slice(1).map(value => parseInt(value, 16));
  return duration > 0 && priming + padding + duration === ticks ? {priming, padding, duration} : null;
}

function parseFlacHeader(buf, totalBytes) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return {status: 'need_more'};
  if (buf.toString('latin1', 0, 4) !== 'fLaC') return {status: 'not_flac'};
  if (buf.length < 42) return {status: 'need_more'};
  if ((buf[4] & 127) !== 0 || buf.readUIntBE(5, 3) !== 34) return {status: 'invalid'};
  const sampleRate = buf.readUIntBE(18, 3) >> 4;
  const channels = (buf[20] >> 1 & 7) + 1;
  const samples = (buf[21] & 15) * 2 ** 32 + buf.readUInt32BE(22);
  let pos = 42, last = buf[4] & 128;
  while (!last) {
    if (pos + 4 > buf.length) return pos > 4 * 1024 * 1024 ? {status: 'too_large'} : {status: 'need_more'};
    last = buf[pos] & 128;
    pos += 4 + buf.readUIntBE(pos + 1, 3);
    if (pos > 4 * 1024 * 1024) return {status: 'too_large'};
  }
  if (pos + 6 > buf.length) return {status: 'need_more'};
  if (!samples || !sampleRate || (buf.readUInt16BE(pos) & 0xfffe) !== 0xfff8) return {status: 'invalid'};
  if (!(Number.isFinite(totalBytes) && totalBytes > pos)) return {status: 'invalid'};
  const duration = samples / sampleRate;
  return {
    status: 'ok',
    audio: {
      format: 'flac', codec: 'flac', mimeType: 'audio/flac', lossless: true, sampleRate, channels,
      bitrate: Math.round((totalBytes - pos) * 8 / duration), duration,
    },
  };
}

async function inspectFlac(file) {
  const input = await fs.promises.open(file, 'r');
  try {
    const header = Buffer.alloc(42);
    if ((await input.read(header, 0, 42, 0)).bytesRead !== 42 || (header[4] & 127) !== 0 || header.readUIntBE(5, 3) !== 34) throw unsupported();
    const sampleRate = header.readUIntBE(18, 3) >> 4;
    const channels = (header[20] >> 1 & 7) + 1;
    const samples = (header[21] & 15) * 2 ** 32 + header.readUInt32BE(22);
    let pos = 42, last = header[4] & 128;
    while (!last) {
      if ((await input.read(header, 0, 4, pos)).bytesRead !== 4) throw incomplete();
      last = header[0] & 128;
      pos += 4 + header.readUIntBE(1, 3);
    }
    if (!samples || !sampleRate || (await input.read(header, 0, 6, pos)).bytesRead !== 6 ||
      (header.readUInt16BE() & 0xfffe) !== 0xfff8) throw unsupported();
    const duration = samples / sampleRate;
    return {format: 'flac', codec: 'flac', mimeType: 'audio/flac', lossless: true, sampleRate, channels,
      bitrate: Math.round(((await input.stat()).size - pos) * 8 / duration), duration};
  } finally { await input.close(); }
}

async function inspectAudio(file, inspectAac) {
  const input = await fs.promises.open(file, 'r');
  const head = Buffer.alloc(12);
  try {
    if ((await input.read(head, 0, head.length, 0)).bytesRead !== head.length) throw incomplete();
    if (head.toString('latin1', 0, 3) === 'ID3' || (head[0] === 0xff && (head[1] & 0xe6) === 0xe2)) {
      const mp3 = inspectMp3(await input.readFile());
      if (mp3) return mp3;
    }
  } finally { await input.close(); }

  // 纯 JS 优先解析 FLAC 与标准 AAC-LC M4A，省去每次拉起 ffprobe 子进程的开销（失败再回退 ffprobe）。
  if (head.toString('latin1', 0, 4) === 'fLaC') {
    try { return await inspectFlac(file); } catch {}
  }
  if (inspectAac && head.toString('latin1', 4, 8) === 'ftyp') {
    try {
      const aac = await inspectAac(file);
      if (aac && aac.bitrate > 0) return {lossless: false, priming: 0, ...aac};
    } catch {}
  }

  let result;
  try {
    result = await probe(bundledMediaTool('ffprobe') || 'ffprobe', ['-v', 'error', ...fileInput,
      '-select_streams', 'a:0', '-read_intervals', '%+#16', '-count_frames', '-show_entries',
      'stream=codec_name,profile,sample_rate,channels,bit_rate,duration,nb_read_frames,nb_frames,time_base:format=format_name,bit_rate,duration:format_tags=iTunSMPB',
      '-of', 'json', file], {timeout: 8000, windowsHide: true});
  } catch (error) {
    if (error.code === 'ENOENT' && inspectAac && head.toString('latin1', 4, 8) === 'ftyp') return inspectAac(file);
    if (error.code === 'ENOENT' && head.toString('latin1', 0, 4) === 'fLaC') return inspectFlac(file);
    if (typeof error.code === 'number') throw unsupported();
    throw error;
  }
  const {streams, format} = JSON.parse(result.stdout);
  const stream = streams[0];
  if (!(Number(stream?.nb_read_frames) > 0 && Number(stream.sample_rate) > 0 && stream.channels > 0)) throw unsupported();
  const codec = stream.codec_name;
  const container = format.format_name.split(',')[0];
  if (container === 'mp3' && codec === 'mp3') throw incomplete();
  const type = container === 'mov' ? 'm4a' : container;
  const mimeType = {m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac', wav: 'audio/wav',
    ogg: 'audio/ogg', aiff: 'audio/aiff'}[type] || 'application/octet-stream';
  const lossless = ['flac', 'alac', 'ape', 'wmalossless'].includes(codec) || codec.startsWith('pcm_');
  const bitrate = Number(stream.bit_rate) || Number(format.bit_rate);
  if (!lossless && !(bitrate > 0)) throw unsupported();
  const sampleRate = Number(stream.sample_rate);
  const timing = codec === 'aac' && container === 'mov' && gaplessTiming(format.tags?.iTunSMPB, Number(stream.nb_frames) * 1024);
  const clock = timing && Number(stream.time_base.split('/')[1]);
  return {format: type, mimeType, codec, profile: stream.profile, sampleRate, channels: stream.channels, bitrate, lossless,
    duration: clock ? timing.duration / clock : Number(stream.duration || format.duration),
    priming: clock ? timing.priming / clock : 0};
}

function resolveLocalAudioPath(source) {
  if (!source || typeof source !== 'object' || source.trial) return null;
  let candidate = null;
  if (typeof source.localFile === 'string' && source.localFile.trim()) {
    candidate = source.localFile.trim();
  } else if (typeof source.url === 'string' && /^file:\/\//i.test(source.url.trim())) {
    try { candidate = fileURLToPath(source.url.trim()); } catch { return null; }
  }
  if (!candidate || !path.isAbsolute(candidate) || candidate.includes('\0')) return null;
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile() || stat.size <= 0) return null;
    return {file: candidate, size: stat.size};
  } catch {
    return null;
  }
}

async function hashFileSha256(file) {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(file);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

// 下载、检查和交付使用同一份字节。签名地址、文件名及插件声明的档位均不参与媒体判定。
async function withAudioFile(source, {dir, level, allowLow, record, inspectAac}, use) {
  const local = resolveLocalAudioPath(source);
  if (!local && (!/^https?:\/\//i.test(source?.url || '') || source.trial)) {
    const error = Object.assign(new Error('没有可播放的完整音源'), {status: 403, code: 'PLAYBACK_UNAVAILABLE'});
    record?.('source', 'failed', {quality: level, allowLow, error});
    throw error;
  }
  const file = path.join(dir, randomUUID() + '.source.part');
  const started = Date.now();
  let response, audio, action = local ? 'source' : 'download';
  try {
    if (local) {
      // 复制到临时缓存文件（APFS 上 COPYFILE_FICLONE 零拷贝），绝不改动或删除用户原始本地文件。
      await fs.promises.copyFile(local.file, file, fs.constants.COPYFILE_FICLONE);
      const bytes = fs.statSync(file).size;
      if (!bytes) throw incomplete();
      const fingerprint = await hashFileSha256(file);
      audio = await inspectAudio(file, inspectAac);
      action = 'bitrate';
      assertBitrate(audio, {allowLow});
      record?.('source', 'ok', {started, quality: level, allowLow, audio, bytes});
      action = null;
      return await use({...audio, file, bytes, fingerprint});
    }
    response = await fetch(source.url, {
      headers: {'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 'Accept-Encoding': 'identity'},
      signal: AbortSignal.timeout(120_000),
    });
    const range = response.headers.get('content-range');
    const full = /^bytes 0-(\d+)\/(\d+)$/i.exec(range || '');
    if (!response.body || ![200, 206].includes(response.status)) {
      await response.body?.cancel();
      throw Object.assign(new Error('音源暂时不可用'), {status: [401, 403, 429].includes(response.status) ? response.status : 502});
    }
    if ((range || response.status === 206) && (!full || Number(full[1]) + 1 !== Number(full[2]))) {
      await response.body.cancel();
      throw incomplete();
    }
    const expected = full ? Number(full[2]) : Number(response.headers.get('content-length'));
    const sink = fs.createWriteStream(file, {mode: 0o600});
    // 同一地址可能换档。用本次媒体内容匹配缓存，命中可省去整首转码。
    const hash = createHash('sha256');
    const input = Readable.fromWeb(response.body);
    input.on('data', chunk => hash.update(chunk));
    await pipeline(input, sink);
    const bytes = sink.bytesWritten;
    if (!bytes || (expected && !response.headers.has('content-encoding') && bytes !== expected)) throw incomplete();
    record?.('download', 'ok', {started, httpStatus: response.status, bytes});
    action = 'source';
    audio = await inspectAudio(file, inspectAac);
    action = 'bitrate';
    assertBitrate(audio, {allowLow});
    record?.('source', 'ok', {started, quality: level, allowLow, audio, bytes});
    action = null;
    return await use({...audio, file, bytes, fingerprint: hash.digest('hex')});
  } catch (error) {
    if (action) record?.(error.path === file && action === 'download' ? 'cache_write' : action, 'failed',
      {started, quality: level, allowLow, audio, error, httpStatus: action === 'download' ? response?.status : undefined});
    throw error;
  } finally { await fs.promises.rm(file, {force: true}); }
}

function writeChunk(sink, chunk, getErr) {
  const err = getErr();
  if (err) return Promise.reject(err);
  if (sink.write(chunk)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = () => { sink.removeListener('error', onError); resolve(); };
    const onError = (e) => { sink.removeListener('drain', onDrain); reject(e); };
    sink.once('drain', onDrain);
    sink.once('error', onError);
  });
}

function finishSink(sink, getErr) {
  const err = getErr();
  if (err) return Promise.reject(err);
  return new Promise((resolve, reject) => {
    const onFinish = () => { sink.removeListener('error', onError); resolve(); };
    const onError = (e) => { sink.removeListener('finish', onFinish); reject(e); };
    sink.once('finish', onFinish);
    sink.once('error', onError);
    sink.end();
  });
}

function probeLiveHeader(buf, totalBytes) {
  const flac = parseFlacHeader(buf, totalBytes);
  if (flac.status === 'ok' || flac.status === 'need_more') return flac;
  const mp3 = parseMp3Header(buf, totalBytes);
  if (mp3.status === 'ok' || mp3.status === 'need_more') return mp3;
  return {status: 'skip'};
}

async function withLiveAudioFile(source, {dir, allowLow}, use) {
  if (!/^https?:\/\//i.test(source?.url || '') || source.trial) {
    throw Object.assign(new Error('没有可播放的完整音源'), {status: 403, code: 'PLAYBACK_UNAVAILABLE'});
  }
  const partFile = path.join(dir, randomUUID() + '.source.part');
  const abortCtrl = new AbortController();
  const timeoutTimer = setTimeout(() => abortCtrl.abort(), 120_000);
  timeoutTimer.unref?.();
  let sink = null, sinkError = null, handoffToLive = false;
  const getSinkErr = () => sinkError;
  try {
    const response = await fetch(source.url, {
      headers: {'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 'Accept-Encoding': 'identity'},
      signal: abortCtrl.signal,
    });
    const range = response.headers.get('content-range');
    const full = /^bytes 0-(\d+)\/(\d+)$/i.exec(range || '');
    if (!response.body || ![200, 206].includes(response.status)) {
      await response.body?.cancel();
      throw Object.assign(new Error('音源暂时不可用'), {status: [401, 403, 429].includes(response.status) ? response.status : 502});
    }
    if ((range || response.status === 206) && (!full || Number(full[1]) + 1 !== Number(full[2]))) {
      await response.body?.cancel();
      throw incomplete();
    }
    const hasEncoding = response.headers.has('content-encoding');
    const expected = full ? Number(full[2]) : Number(response.headers.get('content-length'));
    const knownExpected = !hasEncoding && Number.isFinite(expected) && expected > 0 ? expected : 0;

    sink = fs.createWriteStream(partFile, {mode: 0o600});
    sink.on('error', (e) => { if (!sinkError) sinkError = e; });
    const reader = response.body.getReader();
    const headChunks = [];
    let bytesLoaded = 0;
    let probeDone = !knownExpected;
    let liveAudio = null;

    while (true) {
      const step = await reader.read();
      if (step.done) break;
      const buf = Buffer.from(step.value.buffer, step.value.byteOffset, step.value.byteLength);
      if (!buf.length) continue;
      bytesLoaded += buf.length;
      await writeChunk(sink, buf, getSinkErr);
      if (!probeDone) {
        headChunks.push(buf);
        const merged = headChunks.length === 1 ? headChunks[0] : Buffer.concat(headChunks);
        const probed = probeLiveHeader(merged, knownExpected);
        if (probed.status === 'ok') {
          probeDone = true;
          assertBitrate(probed.audio, {allowLow});
          if (bytesLoaded < knownExpected) {
            liveAudio = probed.audio;
            break;
          }
          headChunks.length = 0;
        } else if (probed.status !== 'need_more') {
          probeDone = true;
          headChunks.length = 0;
        }
      }
    }

    if (liveAudio) {
      const finalFile = partFile.replace(/\.part$/, '');
      const live = {
        mimeType: liveAudio.mimeType,
        expectedBytes: knownExpected,
        chunks: headChunks,
        bytesLoaded,
        done: false,
        error: null,
        readyFile: null,
        cancelled: false,
        activeReaders: 0,
        waiters: new Set(),
        onCommit: null,
        abort() {
          this.cancelled = true;
          clearTimeout(timeoutTimer);
          abortCtrl.abort();
          this.notify();
        },
        notify() {
          for (const fn of this.waiters) fn();
          this.waiters.clear();
        },
        maybeReleaseBuffers() {
          if (this.done && this.activeReaders <= 0) this.chunks = null;
        },
        waitForUpdate(res) {
          return new Promise((resolve) => {
            if (this.done || this.error || res.destroyed || res.closed) return resolve();
            const wake = () => {
              this.waiters.delete(wake);
              res.removeListener('close', wake);
              resolve();
            };
            this.waiters.add(wake);
            res.once('close', wake);
          });
        },
      };
      const verified = {
        ...source, format: liveAudio.format, mimeType: liveAudio.mimeType,
        sampleRate: liveAudio.sampleRate, bitrate: liveAudio.bitrate, size: knownExpected,
      };
      const result = await use(verified, null, live);
      handoffToLive = true;
      (async () => {
        try {
          while (!live.cancelled) {
            const step = await reader.read();
            if (step.done) break;
            const buf = Buffer.from(step.value.buffer, step.value.byteOffset, step.value.byteLength);
            if (!buf.length) continue;
            bytesLoaded += buf.length;
            await writeChunk(sink, buf, getSinkErr);
            if (live.chunks) live.chunks.push(buf);
            live.bytesLoaded = bytesLoaded;
            live.notify();
          }
          if (live.cancelled) {
            try { sink?.destroy(); } catch {}
            fs.rmSync(partFile, {force: true});
            live.done = true;
            live.notify();
            live.maybeReleaseBuffers();
            return;
          }
          await finishSink(sink, getSinkErr);
          if (bytesLoaded !== knownExpected) throw incomplete();
          fs.renameSync(partFile, finalFile);
          live.readyFile = finalFile;
          if (typeof live.onCommit === 'function') live.onCommit(finalFile);
          live.done = true;
          live.notify();
          live.maybeReleaseBuffers();
        } catch (err) {
          try { sink?.destroy(); } catch {}
          fs.rmSync(partFile, {force: true});
          live.error = err;
          live.done = true;
          live.notify();
          live.maybeReleaseBuffers();
        } finally {
          clearTimeout(timeoutTimer);
        }
      })();
      return result;
    }

    await finishSink(sink, getSinkErr);
    clearTimeout(timeoutTimer);
    if (!bytesLoaded || (expected && !hasEncoding && bytesLoaded !== expected)) throw incomplete();
    const audio = await inspectAudio(partFile);
    assertBitrate(audio, {allowLow});
    return await use({
      ...source, format: audio.format, mimeType: audio.mimeType, sampleRate: audio.sampleRate, bitrate: audio.bitrate, size: bytesLoaded,
    }, partFile, null);
  } catch (error) {
    clearTimeout(timeoutTimer);
    try { sink?.destroy(); } catch {}
    throw error;
  } finally {
    if (!handoffToLive) await fs.promises.rm(partFile, {force: true});
  }
}

// 曲库的文件音源带有 bitrate 字段，可为 null。本地文件音源同样经过完整性与码率校验后通过临时克隆交付。
async function verifiedPlayback(source, settings, use, {allowLive = false} = {}) {
  const local = resolveLocalAudioPath(source);
  if (local) {
    return withAudioFile(source, {dir: os.tmpdir(), allowLow: settings.allowLow()}, (audio) => use({
      ...source, url: source.url || ('http://127.0.0.1/local/' + encodeURIComponent(path.basename(local.file))),
      format: audio.format, mimeType: audio.mimeType, sampleRate: audio.sampleRate, bitrate: audio.bitrate, size: audio.bytes,
    }, audio.file, null));
  }
  if (!source?.url || source.trial || !Object.hasOwn(source, 'bitrate')) return use(source);
  if (allowLive) return withLiveAudioFile(source, {dir: os.tmpdir(), allowLow: settings.allowLow()}, use);
  return withAudioFile(source, {dir: os.tmpdir(), allowLow: settings.allowLow()}, audio => use({
    ...source, format: audio.format, mimeType: audio.mimeType, sampleRate: audio.sampleRate, bitrate: audio.bitrate, size: audio.bytes,
  }, audio.file));
}

module.exports = {
  withAudioFile, inspectAudio, parseFlacHeader, parseMp3Header,
  fileInput, isLc, gaplessTiming, verifiedPlayback, resolveLocalAudioPath, hashFileSha256,
};
