'use strict';

const path = require('node:path');

function peerBinary(platform = process.platform, arch = process.arch) {
  if (!['darwin', 'win32'].includes(platform) || !['arm64', 'x64'].includes(arch)) {
    throw new Error('曲库路由支持 macOS 和 Windows 的 x64 / arm64 版本');
  }
  return path.join(__dirname, 'bin', platform + '-' + arch, platform === 'win32' ? 'routepeer.exe' : 'routepeer');
}

module.exports = {peerBinary};
