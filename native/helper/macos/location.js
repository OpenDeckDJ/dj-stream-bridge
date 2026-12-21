'use strict';

const path = require('node:path');

const root = path.resolve(__dirname, '..', '..', '..');

function macHelperBinary(platform = process.platform, arch = process.arch) {
  if (platform !== 'darwin') return null;
  return path.join(root, 'native', 'helper', 'macos', 'bin', `${platform}-${arch}`, 'dj-music-bridge-helper');
}

module.exports = {macHelperBinary};
