'use strict';

const MPEG1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function id3Length(buf) {
  if (buf.length < 10 || buf.toString('latin1', 0, 3) !== 'ID3') return 0;
  const footer = buf[3] === 4 && (buf[5] & 0x10) ? 10 : 0;
  return 10 + footer + ((buf[6] & 127) << 21 | (buf[7] & 127) << 14 | (buf[8] & 127) << 7 | (buf[9] & 127));
}

function frame(buf, pos) {
  if (pos + 4 > buf.length || buf[pos] !== 0xff || (buf[pos + 1] & 0xe6) !== 0xe2) return null;
  const version = buf[pos + 1] >> 3 & 3, index = buf[pos + 2] >> 4;
  const bitrate = (version === 3 ? MPEG1 : MPEG2)[index] * 1000;
  const sampleRate = [44100, 48000, 32000][buf[pos + 2] >> 2 & 3] / [4, 0, 2, 1][version];
  if (version === 1 || !bitrate || !sampleRate) return null;
  const samples = version === 3 ? 1152 : 576;
  const length = Math.floor(samples * bitrate / (8 * sampleRate)) + (buf[pos + 2] >> 1 & 1);
  const channels = (buf[pos + 3] >> 6) === 3 ? 1 : 2;
  return {bitrate, sampleRate, samples, length, channels};
}

// Xing/Info 占用一个非音频帧。LAME 和 Lavc 紧随索引记录编码延迟与尾部填充。
function gapless(buf, start, first) {
  const mono = first.channels === 1;
  const off = start + 4 + (first.samples === 1152 ? (mono ? 17 : 32) : (mono ? 9 : 17));
  if (off + 8 > start + first.length || !['Xing', 'Info'].includes(buf.toString('latin1', off, off + 4))) return null;
  const flags = buf.readUInt32BE(off + 4);
  const encoder = off + 8 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
  const trim = encoder + 24 <= start + first.length && /^(LAME|Lavc|Lavf)/.test(buf.toString('latin1', encoder, encoder + 4))
    ? buf.readUIntBE(encoder + 21, 3) : 0;
  return {frames: flags & 1 ? buf.readUInt32BE(off + 8) : 0, padding: (trim >> 12) + (trim & 4095)};
}

function inspectMp3(buf) {
  let pos = id3Length(buf);
  const first = frame(buf, pos);
  if (!first || pos + first.length > buf.length) return null;
  const index = gapless(buf, pos, first);
  if (index) pos += first.length;
  let count = 0, sum = 0;
  for (;;) {
    const current = frame(buf, pos);
    if (!current) break;
    if (current.sampleRate !== first.sampleRate || pos + current.length > buf.length) return null;
    pos += current.length;
    sum += current.bitrate;
    count++;
  }
  const samples = count * first.samples - (index?.padding || 0);
  if (count < 2 || samples <= 0 || (index?.frames && index.frames !== count)) return null;
  return {format: 'mp3', mimeType: 'audio/mpeg', codec: 'mp3', channels: first.channels,
    sampleRate: first.sampleRate, bitrate: Math.round(sum / count), duration: samples / first.sampleRate};
}

const MIN_PROBE_FRAMES = 8;
const MAX_ID3_PROBE = 4 * 1024 * 1024;

function parseMp3Header(buf, totalBytes) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return {status: 'need_more'};
  const isId3 = buf.toString('latin1', 0, 3) === 'ID3';
  const isSync = buf[0] === 0xff && (buf[1] & 0xe6) === 0xe2;
  if (!isId3 && !isSync) return {status: 'not_mp3'};
  let pos = 0;
  while (pos + 10 <= buf.length && buf.toString('latin1', pos, pos + 3) === 'ID3') {
    const tagLen = id3Length(buf.subarray(pos));
    if (tagLen <= 0) return {status: 'invalid'};
    pos += tagLen;
    if (pos > MAX_ID3_PROBE) return {status: 'too_large'};
  }
  if (pos + 16 > buf.length) return {status: 'need_more'};
  const first = frame(buf, pos);
  if (!first) return {status: 'invalid'};
  if (pos + first.length > buf.length) return {status: 'need_more'};
  const index = gapless(buf, pos, first);
  if (index) pos += first.length;
  const audioStart = pos;
  let count = 0;
  let firstRate = 0;
  let allSameBitrate = true;
  while (count < MIN_PROBE_FRAMES) {
    if (pos + 4 > buf.length) {
      if (Number.isFinite(totalBytes) && buf.length >= totalBytes && count >= 2) break;
      return {status: 'need_more'};
    }
    const cur = frame(buf, pos);
    if (!cur) {
      if (Number.isFinite(totalBytes) && buf.length >= totalBytes && count >= 2) break;
      return {status: 'invalid'};
    }
    if (cur.sampleRate !== first.sampleRate) return {status: 'invalid'};
    if (pos + cur.length > buf.length) {
      if (Number.isFinite(totalBytes) && buf.length >= totalBytes && count >= 2) break;
      return {status: 'need_more'};
    }
    if (!firstRate) firstRate = cur.bitrate;
    else if (cur.bitrate !== firstRate) allSameBitrate = false;
    pos += cur.length;
    count += 1;
  }
  if (count < 2 || !firstRate) return {status: 'invalid'};
  if (!(Number.isFinite(totalBytes) && totalBytes > audioStart)) return {status: 'invalid'};
  const audioBytes = totalBytes - audioStart;
  let duration, bitrate;
  if (index?.frames > 0) {
    const samples = index.frames * first.samples - (index.padding || 0);
    if (samples <= 0) return {status: 'invalid'};
    duration = samples / first.sampleRate;
    bitrate = Math.round(audioBytes * 8 / duration);
  } else if (allSameBitrate) {
    bitrate = firstRate;
    duration = (audioBytes * 8) / bitrate;
  } else {
    return {status: 'vbr_unknown'};
  }
  if (!(bitrate > 0 && duration > 0)) return {status: 'invalid'};
  return {
    status: 'ok',
    audio: {
      format: 'mp3', mimeType: 'audio/mpeg', codec: 'mp3', lossless: false,
      channels: first.channels, sampleRate: first.sampleRate, bitrate, duration,
    },
  };
}

function stripMp3TagsBuffer(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  let start = 0;
  while (start + 10 <= buf.length && buf.toString('latin1', start, start + 3) === 'ID3') {
    const tagLen = id3Length(buf.subarray(start));
    if (tagLen <= 0 || start + tagLen > buf.length) return null;
    start += tagLen;
  }
  let end = buf.length;
  if (end - start >= 128 && buf.toString('latin1', end - 128, end - 125) === 'TAG') end -= 128;
  if (end <= start) return null;
  const stripped = start === 0 && end === buf.length ? buf : buf.subarray(start, end);
  if (stripped.length < 4 || stripped[0] !== 0xff || (stripped[1] & 0xe6) !== 0xe2) return null;
  const audio = inspectMp3(stripped);
  if (!audio) return null;
  return {buffer: stripped, audio};
}

module.exports = {inspectMp3, parseMp3Header, stripMp3TagsBuffer};
