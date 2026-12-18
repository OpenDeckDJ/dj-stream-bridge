'use strict';

const {execFileSync} = require('node:child_process');
const {mkdirSync} = require('node:fs');
const {dirname} = require('node:path');
const {peerBinary} = require('./location');

const target = peerBinary();
mkdirSync(dirname(target), {recursive: true});
const env = {...process.env};
if (process.platform === 'darwin') {
  // Keep both cached cgo objects and the final link at the app's deployment target.
  const flags = JSON.parse(execFileSync('go', ['env', '-json', 'CGO_CFLAGS', 'CGO_LDFLAGS'], {encoding: 'utf8'}));
  for (const [key, value] of Object.entries(flags)) env[key] = value + ' -mmacosx-version-min=12.0';
}
execFileSync('go', ['build', '-o', target, '.'], {cwd: __dirname, stdio: 'inherit', env});
console.log('已编译 ' + target);
