'use strict';

const {execFileSync} = require('node:child_process');
const {mkdirSync} = require('node:fs');
const {dirname} = require('node:path');
const {macHelperBinary} = require('./location');

if (process.platform !== 'darwin') {
  console.log('非 macOS 平台，跳过免密助手编译');
  process.exit(0);
}

const target = macHelperBinary();
mkdirSync(dirname(target), {recursive: true});
const env = {...process.env};
const flags = JSON.parse(execFileSync('go', ['env', '-json', 'CGO_CFLAGS', 'CGO_LDFLAGS'], {encoding: 'utf8'}));
for (const [key, value] of Object.entries(flags)) env[key] = value + ' -mmacosx-version-min=12.0';
execFileSync('go', ['build', '-ldflags', '-s -w', '-o', target, '.'], {cwd: __dirname, stdio: 'inherit', env});
console.log('已编译 macOS 免密助手：' + target);
