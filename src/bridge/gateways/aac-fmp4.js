'use strict';

// 单音轨、未加密的 AAC-LC M4A。只读索引和当前分段，压缩帧原样写入桌面 HLS 缓存。
const fs = require('node:fs');
const {gaplessTiming} = require('../../host/catalog/audio-file');
const {pipeline} = require('node:stream/promises');

const ROLL = 0x726f6c6c;
const MAX_INDEX = 8 * 1024 * 1024;
const MAX_FRAGMENT = 384 * 1024;

function check(ok, reason) {
  if (!ok) throw Object.assign(new Error('M4A: ' + reason), {code: 'UNSUPPORTED_TYPE'});
}

function box(type, ...parts) {
  const length = parts.reduce((n, p) => n + (typeof p === 'number' ? 4 : p.length), 8);
  const out = Buffer.alloc(length);
  out.writeUInt32BE(length);
  out.write(type, 4, 'latin1');
  let pos = 8;
  for (const part of parts) {
    if (typeof part === 'number') pos = out.writeUInt32BE(part, pos);
    else pos += part.copy(out, pos);
  }
  return out;
}

async function read(file, offset, length) {
  const data = Buffer.allocUnsafe(length);
  const {bytesRead} = await file.read(data, 0, length, offset);
  if (bytesRead !== length) throw Object.assign(new Error('M4A 文件不完整'), {code: 'INCOMPLETE_AUDIO'});
  return data;
}

function child(parent, name, min, start = 8, optional = false) {
  let result;
  for (let p = start; p < parent.length;) {
    check(p + 8 <= parent.length, 'short box');
    const size = parent.readUInt32BE(p);
    const tag = parent.toString('latin1', p + 4, p + 8);
    check(size >= 8 && p + size <= parent.length, 'invalid box size');
    check(!['sinf', 'enca', 'pssh', 'senc', 'saiz', 'saio', 'mvex', 'ctts'].includes(tag), 'protected or unsupported track');
    if (tag === 'sgpd' || tag === 'sbgp') check(size >= 16 && parent.readUInt32BE(p + 12) === ROLL, 'unsupported sample group');
    if (tag === name) {
      check(!result && size >= min, 'invalid ' + name);
      result = parent.subarray(p, p + size);
    }
    p += size;
  }
  check(result || optional, 'missing ' + name);
  return result;
}

function table(stbl, name, step) {
  const data = child(stbl, name, 16);
  check(data.readUInt32BE(12) > 0 && 16 + data.readUInt32BE(12) * step === data.length, 'invalid ' + name);
  return data;
}

function checkConfig(esds, rate) {
  // ES_Descriptor → DecoderConfigDescriptor → AudioSpecificConfig.
  let pos = 12, end = esds.length;
  function descriptor(id, min) {
    check(esds[pos++] === id, 'invalid descriptor');
    let n = 0, bytes = 0;
    do {
      check(pos < end && ++bytes <= 4, 'short descriptor');
      n = n * 128 + (esds[pos] & 127);
    } while (esds[pos++] & 128);
    check(n >= min && pos + n <= end, 'invalid descriptor size');
    end = pos + n;
  }
  descriptor(3, 3);
  check(!(esds[pos + 2] & 0xe0), 'unsupported ES options');
  pos += 3;
  descriptor(4, 13);
  check(esds[pos] === 0x40 && (esds[pos + 1] >> 2) === 5, 'expected MPEG-4 audio');
  pos += 13;
  descriptor(5, 2);
  const config = esds.readUInt16BE(pos);
  const channels = (config >> 3) & 15;
  const hz = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  check((config >> 11) === 2 && !(config & 7) && (channels === 1 || channels === 2)
    && hz[(config >> 7) & 15] === rate, 'expected AAC-LC with 1024-sample frames');
  // FFmpeg 写出的 0x2b7 同步扩展在这里显式关闭 SBR。
  check(end === pos + 2 || (end === pos + 5 && esds.readUIntBE(pos + 2, 3) === 0x56e500), 'unsupported AAC extension');
  return channels;
}

function parseTrack(moov, mdat) {
  const mvhd = child(moov, 'mvhd', 108);
  const trak = child(moov, 'trak', 8);
  const tkhd = child(trak, 'tkhd', 92);
  const mdia = child(trak, 'mdia', 8);
  const mdhd = child(mdia, 'mdhd', 32);
  const hdlr = child(mdia, 'hdlr', 32);
  const minf = child(mdia, 'minf', 8);
  const stbl = child(minf, 'stbl', 8);
  const stsd = child(stbl, 'stsd', 16);
  const mp4a = child(stsd, 'mp4a', 36, 16);
  const trackId = tkhd.readUInt32BE(20), rate = mdhd.readUInt32BE(20);
  check(!mvhd[8] && !tkhd[8] && !mdhd[8] && trackId && hdlr.toString('latin1', 16, 20) === 'soun'
    && stsd.readUInt32BE(12) === 1 && stsd.length === mp4a.length + 16 && !mp4a.readUInt16BE(16), 'expected a single audio track');
  const dref = child(child(minf, 'dinf', 8), 'dref', 16);
  check(dref.length === 28 && dref.readUInt32BE(12) === 1 && child(dref, 'url ', 12, 16).readUInt32BE(8) === 1
    && mp4a.readUInt16BE(14) === 1, 'external data reference');
  check(rate && rate === mp4a.readUInt16BE(32), 'unsupported timescale');
  const channels = checkConfig(child(mp4a, 'esds', 16, 36), rate);

  const stsz = child(stbl, 'stsz', 20);
  const count = stsz.readUInt32BE(16), fixedSize = stsz.readUInt32BE(12);
  check(count && count <= 0x400000 && stsz.length === (fixedSize ? 20 : 20 + count * 4), 'invalid sample sizes');
  const frameSize = index => fixedSize || stsz.readUInt32BE(20 + index * 4);
  const stts = table(stbl, 'stts', 8);
  const runs = stts.readUInt32BE(12), last = stts.readUInt32BE(stts.length - 4);
  check((runs === 1 || (runs === 2 && stts.readUInt32BE(24) === 1 && stts.readUInt32BE(20) === 1024))
    && stts.readUInt32BE(16) + runs - 1 === count && last > 0 && last <= 1024
    && (runs === 2 || count === 1 || last === 1024), 'unsupported frame durations');

  // 保留编码器的起始填充帧。tfdt 采用解码时间，播放清单按编辑后的时间计长。
  let edts = child(trak, 'edts', 8, 8, true);
  const ticks = (count - 1) * 1024 + last, scale = mvhd.readUInt32BE(20);
  let priming = 0, padding = 0;
  if (edts) {
    const elst = child(edts, 'elst', 28);
    check(elst.length === 28 && !elst[8] && elst.readUInt32BE(12) === 1 && elst.readUInt32BE(24) === 0x10000, 'unsupported edit list');
    priming = elst.readUInt32BE(20);
    check(scale && ticks > priming && Math.abs((ticks - priming) * scale / rate - elst.readUInt32BE(16)) <= 1, 'unsupported edit duration');
  } else {
    // Apple 编码器也会把有效区间放在 iTunSMPB 中。已有编辑列表时不重复扣除。
    const udta = child(moov, 'udta', 8, 8, true);
    const at = udta?.indexOf('iTunSMPB');
    if (at >= 8 && udta.toString('latin1', at - 8, at - 4) === 'name' && udta.toString('latin1', at + 12, at + 16) === 'data') {
      const timing = gaplessTiming(udta.toString('latin1', at + 24, at + 68), ticks);
      if (timing && scale) {
        ({priming, padding} = timing);
        edts = box('edts', box('elst', 0, 1, Math.round(timing.duration * scale / rate), priming, 0x10000));
      }
    }
  }

  const stco = table(stbl, 'stco', 4), stsc = table(stbl, 'stsc', 12);
  const start = stco.readUInt32BE(16);
  check(start >= mdat.start, 'invalid first sample');
  let map = 16, perChunk = 0, sample = 0, offset = start;
  for (let c = 1; c <= stco.readUInt32BE(12); c++) {
    check(stco.readUInt32BE(12 + c * 4) === offset, 'noncontiguous audio');
    if (map < stsc.length && stsc.readUInt32BE(map) === c) {
      perChunk = stsc.readUInt32BE(map + 4);
      check(stsc.readUInt32BE(map + 8) === 1, 'unexpected sample description');
      map += 12;
    }
    check(perChunk && sample + perChunk <= count, 'invalid chunk size');
    for (let n = 0; n < perChunk; n++) {
      const size = frameSize(sample++);
      check(size && size <= 65535, 'invalid frame size');
      offset += size;
    }
  }
  check(map === stsc.length && sample === count && offset <= mdat.end, 'inconsistent sample tables');

  // RFC 8216 §3.3。roll 分组和每段的 sbgp 让 Apple 解码器按原有编辑列表预滚。
  mvhd.writeUInt32BE(0, 24);
  tkhd.writeUInt32BE(0, 28);
  mdhd.writeUInt32BE(0, 24);
  const init = Buffer.concat([
    box('ftyp', 0x69736f36, 0, 0x69736f36, 0x6d703431),
    box('moov', mvhd, box('trak', tkhd, edts || Buffer.alloc(0), box('mdia', mdhd, hdlr,
      box('minf', box('smhd', 0, 0), box('dinf', dref),
        box('stbl', stsd, box('stts', 0, 0), box('stsc', 0, 0), box('stsz', 0, 0, 0), box('stco', 0, 0),
          box('sgpd', 0x01000000, ROLL, 2, 1, Buffer.from([255, 255])))))),
    box('mvex', box('trex', 0, trackId, 1, 1024, 0, 0))),
  ]);
  const bitrate = Math.round((offset - start) * 8 * rate / ticks);
  // 尾部填充可能跨过整帧。trun 和 EXTINF 共享同一结束采样点。
  const end = ticks - padding, kept = Math.ceil(end / 1024);
  return {init, rate, trackId, count: kept, frameSize, start, last: end - (kept - 1) * 1024, priming, bitrate, channels};
}

async function readTrack(file) {
  const {size} = await file.stat();
  let moov, mdat;
  for (let pos = 0; pos < size;) {
    const head = await read(file, pos, 8);
    const n = head.readUInt32BE(), tag = head.toString('latin1', 4);
    check(n >= 8 && pos + n <= size && (pos || tag === 'ftyp'), 'invalid top-level box');
    check(tag !== 'pssh' && tag !== 'moof', 'protected or fragmented media');
    if (tag === 'mdat') {
      check(!mdat, 'multiple media boxes');
      mdat = {start: pos + 8, end: pos + n};
    } else if (tag === 'moov') {
      check(!moov && n <= MAX_INDEX, 'invalid movie index');
      moov = await read(file, pos, n);
    }
    pos += n;
  }
  check(moov && mdat, 'missing movie or media');
  return parseTrack(moov, mdat);
}

async function inspectAac(input) {
  const file = await fs.promises.open(input, 'r');
  try {
    const {rate, bitrate, count, last, priming, channels} = await readTrack(file);
    return {format: 'm4a', mimeType: 'audio/mp4', codec: 'aac', profile: 'LC', sampleRate: rate, bitrate, channels,
      duration: ((count - 1) * 1024 + last - priming) / rate};
  } finally { await file.close(); }
}

async function writeAacHls(input, output, uri) {
  const file = await fs.promises.open(input, 'r');
  try {
    const {init, rate, trackId, count, frameSize, start, last, priming, bitrate} = await readTrack(file);
    const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:10', '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-MAP:URI="' + uri + '",BYTERANGE="' + init.length + '@0"'];
    async function* fragments() {
      yield init;
      const target = Math.floor(rate * 10 / 1024);
      let sample = 0, source = start, offset = init.length, seq = 1;
      while (sample < count) {
        const first = sample;
        const entries = Buffer.allocUnsafe(target * 8);
        let bytes = 0, tail = 1024;
        while (sample < count && sample - first < target) {
          const size = frameSize(sample);
          if (bytes + size > MAX_FRAGMENT) break;
          tail = sample === count - 1 ? last : 1024;
          entries.writeUInt32BE(tail, (sample - first) * 8);
          entries.writeUInt32BE(size, (sample - first) * 8 + 4);
          bytes += size;
          sample++;
        }
        const frames = sample - first;
        const duration = ((frames - 1) * 1024 + tail - (first ? 0 : priming)) / rate;
        check(duration > 0, 'edit exceeds first fragment');
        // moof (含 sbgp) 和 mdat 的固定头共 124 字节，trun 每帧再占 8 字节。
        const header = 124 + frames * 8;
        const moof = box('moof', box('mfhd', 0, seq++),
          box('traf', box('tfhd', 0x020000, trackId), box('tfdt', 0x01000000, 0, first * 1024),
            box('trun', 0x301, frames, header, entries.subarray(0, frames * 8)), box('sbgp', 0, ROLL, 1, frames, 1)));
        const mdat = box('mdat');
        mdat.writeUInt32BE(bytes + 8);
        yield moof;
        yield mdat;
        yield await read(file, source, bytes);
        lines.push('#EXTINF:' + duration.toFixed(9) + ',', '#EXT-X-BYTERANGE:' + (header + bytes) + '@' + offset, uri);
        source += bytes;
        offset += header + bytes;
      }
    }
    await pipeline(fragments(), fs.createWriteStream(output, {mode: 0o600}));
    return {manifest: lines.join('\n') + '\n#EXT-X-ENDLIST\n', bitrate, sampleRate: rate,
      duration: ((count - 1) * 1024 + last - priming) / rate};
  } finally { await file.close(); }
}

module.exports = {inspectAac, writeAacHls};
