'use strict';

const fs = require('node:fs');
const path = require('node:path');

// 与 silence.m4a 一样，silence.flac 来自 anullsrc=r=44100:cl=stereo。
const flac = fs.readFileSync(path.join(__dirname, 'silence.flac'));
const aac = fs.readFileSync(path.join(__dirname, 'silence.m4a'));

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

module.exports = {mp3, flac, aac};
