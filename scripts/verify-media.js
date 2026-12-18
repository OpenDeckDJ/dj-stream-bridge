#!/usr/bin/env node
'use strict';

const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function writeTone(file) {
  // 11 秒单声道 PCM，覆盖声道转换和 10 秒 HLS 分段边界。
  const rate = 48000, samples = rate * 11;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < samples; i++) {
    wav.writeInt16LE(Math.round(12000 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2);
  }
  fs.writeFileSync(file, wav);
}

function verify(runtime, cwd) {
  const binary = (name) => path.join(runtime, process.platform === 'win32' ? name + '.exe' : name);
  const ffmpeg = binary('ffmpeg'), ffprobe = binary('ffprobe');
  const run = (file, args) => execFileSync(file, args, {
    cwd, env: {PATH: runtime}, encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 30000,
  });
  for (const file of [ffmpeg, ffprobe]) {
    if (!fs.statSync(file, {throwIfNoEntry: false})?.isFile()) throw new Error('缺少媒体工具 ' + file);
    const version = run(file, ['-version']);
    const flags = version.match(/--enable-(?:gpl|nonfree|version3)\b/g);
    if (flags) throw new Error(file + ' 禁止使用 ' + flags.join(' '));
    const license = run(file, ['-hide_banner', '-L']).replace(/\s+/g, ' ');
    if (!version.includes('configuration:') ||
        !/GNU Lesser General Public License.*version 2\.1 of the License, or \(at your option\) any later version/.test(license)) {
      throw new Error(file + ' 需要 LGPL 2.1 or later 构建');
    }
  }

  function probe(file, codec, container, rate, channels) {
    const report = JSON.parse(run(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-count_packets',
      '-show_entries', 'stream=codec_name,sample_rate,channels,nb_read_packets:format=format_name', '-of', 'json', file]));
    const audio = report.streams[0];
    if (audio?.codec_name !== codec || Number(audio.sample_rate) !== rate || audio.channels !== channels ||
        !(Number(audio.nb_read_packets) > 0) || !report.format.format_name.split(',').includes(container)) {
      throw new Error(`${file} 预期 ${container}/${codec} ${rate} Hz ${channels} 声道，实测 ${JSON.stringify(report)}`);
    }
  }

  writeTone(path.join(cwd, 'tone.wav'));
  for (const codec of ['mp3', 'flac']) {
    const source = 'source.' + codec;
    run(ffmpeg, ['-v', 'error', '-i', 'tone.wav', '-c:a', codec === 'mp3' ? 'libmp3lame' : 'flac', source]);
    probe(source, codec, codec, 48000, 1);

    const input = ['-v', 'error', '-i', source, '-vn', '-ar', '44100', '-ac', '2'];
    const mp3 = codec + '.mp3', m4a = codec + '.m4a';
    run(ffmpeg, [...input, '-c:a', 'libmp3lame', '-b:a', '320k', '-f', 'mp3', mp3]);
    probe(mp3, 'mp3', 'mp3', 44100, 2);
    run(ffmpeg, [...input, '-c:a', 'aac', '-b:a', '320k', '-movflags', '+faststart', '-f', 'mp4', m4a]);
    probe(m4a, 'aac', 'mp4', 44100, 2);

    const playlist = codec + '.m3u8', segment = codec + '.m4s';
    run(ffmpeg, [...input, '-c:a', 'aac', '-b:a', '256k', '-f', 'hls',
      '-hls_time', '10', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
      '-hls_flags', 'single_file', '-hls_list_size', '0', '-hls_segment_filename', segment, playlist]);
    const lines = fs.readFileSync(path.join(cwd, playlist), 'utf8').trim().split(/\r?\n/);
    const uris = lines.filter((line) => line && !line.startsWith('#'));
    if (!lines.some((line) => line.startsWith(`#EXT-X-MAP:URI="${segment}",BYTERANGE=`)) ||
        uris.length < 2 || uris.some((uri) => uri !== segment) ||
        lines.filter((line) => line.startsWith('#EXT-X-BYTERANGE:')).length !== uris.length ||
        lines.at(-1) !== '#EXT-X-ENDLIST') {
      throw new Error(playlist + ' 预期为 single_file fMP4，初始化段和媒体段需共用 ' + segment);
    }
    probe(segment, 'aac', 'mp4', 44100, 2);
  }
}

try {
  if (process.argv.length !== 3 || !process.argv[2]) throw new Error('用法：node scripts/verify-media.js <runtimeDirectory>');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-verify-media-'));
  try {
    verify(path.resolve(process.argv[2]), cwd);
  } finally {
    fs.rmSync(cwd, {recursive: true, force: true});
  }
  console.log('媒体工具验证通过：LGPL 2.1+，48 kHz MP3/FLAC → 44.1 kHz 双声道 MP3、AAC M4A、HLS single_file fMP4');
} catch (error) {
  console.error('媒体工具验证失败：' + error.message);
  process.exitCode = 1;
}
