'use strict';

const fs = require('node:fs');
const {execFile, spawn} = require('node:child_process');
const {promisify} = require('node:util');
const {fileInput, isLc} = require('../../host/catalog/audio-file');
const {detectAacEncoder} = require('./shared');

const convert = promisify(execFile);

function createEncoder(ffmpeg, observeFfmpeg, spawnImpl) {
  return async function encode(audio, format, output) {
    const args = ['-nostdin', '-y', '-loglevel', 'error', ...fileInput];
    const maxRate = format === 'hls' ? 256000 : 320000;
    const bitrate = audio.lossless ? maxRate : Math.min(maxRate, Math.max(format === 'mp3' ? 32000 : 16000, Math.round(audio.bitrate / 1000) * 1000));
    const copy = format === 'mp3-copy' || ((format === 'm4a' || format === 'hls') && isLc(audio));
    // macOS 的系统解码器可按 HE-AAC 的实际输出采样率处理 SBR 和起始延迟。
    const pcm = process.platform === 'darwin' && audio.format === 'm4a' && /^HE-AAC/.test(audio.profile)
      ? audio.file + '.wav' : null;
    if (!pcm && !copy && audio.priming) args.push('-flags2', '+skip_manual', '-copyts');
    args.push('-i', pcm || audio.file, '-map', '0:a:0', '-map_metadata', '-1', '-vn');
    if (!pcm && !copy && audio.priming) args.push('-ss', audio.priming.toFixed(9));
    if (!copy && audio.format === 'm4a' && audio.duration > 0) args.push('-t', audio.duration.toFixed(9));
    if (format === 'mp3-copy') {
      // 无损清理封装：剥离 ID3v2/ID3v1/APIC 标签并规范化首帧 Xing/Info 头，零重编码，避免 Windows rekordbox libmpg123 拒收。
      args.push('-c:a', 'copy', '-id3v2_version', '0', '-write_id3v1', '0', '-f', 'mp3');
    } else if (format === 'mp3') {
      args.push('-threads', '0', '-ar', '44100', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', String(bitrate), '-id3v2_version', '0', '-write_id3v1', '0', '-f', 'mp3');
    } else if (format === 'flac') args.push('-threads', '0', '-c:a', 'flac');
    else if (copy) args.push('-c:a', 'copy', '-bsf:a', 'aac_adtstoasc');
    else {
      const aacCodec = spawnImpl ? 'aac' : detectAacEncoder(ffmpeg);
      if (aacCodec !== 'aac_at') args.push('-threads', '0');
      args.push('-ac', '2', '-c:a', aacCodec);
      // FFmpeg 9+ 的 AudioToolbox aac_at 不再接受字符串型 -profile:a aac_low，默认即输出 AAC-LC。
      if (aacCodec !== 'aac_at') args.push('-profile:a', 'aac_low');
      args.push('-b:a', String(bitrate));
    }
    if (format === 'm4a') args.push('-movflags', '+faststart');
    if (format === 'm4a' || format === 'hls') args.push('-movie_timescale', String(audio.sampleRate), '-f', 'mp4');
    else if (format !== 'mp3' && format !== 'mp3-copy') args.push('-f', format);
    args.push(output);
    const details = {format: format === 'mp3-copy' ? 'mp3' : format, bitrate: format === 'flac' ? undefined : copy ? audio.bitrate : bitrate,
      sampleRate: format === 'mp3' ? 44100 : audio.sampleRate};
    try {
      if (pcm) await convert('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEF32@' + audio.sampleRate, audio.file, pcm], {timeout: 120000});
      await new Promise((resolve, reject) => {
        const ff = observeFfmpeg(details, () => (spawnImpl || spawn)(ffmpeg, args, {windowsHide: true, stdio: ['ignore', 'ignore', 'pipe']}),
          copy ? 'remux' : 'transcode');
        ff.stderr.on('data', () => {});
        ff.once('error', reject);
        ff.once('close', code => code === 0 ? resolve() : reject(new Error('音频转换失败（ffmpeg ' + code + '）')));
      });
    } finally { if (pcm) await fs.promises.rm(pcm, {force: true}); }
  };
}

module.exports = {createEncoder};
