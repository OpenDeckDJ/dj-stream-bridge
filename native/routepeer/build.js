'use strict';

const {execFileSync} = require('node:child_process');
const {mkdirSync} = require('node:fs');
const {dirname} = require('node:path');
const {peerBinary} = require('./location');

const target = peerBinary();
mkdirSync(dirname(target), {recursive: true});
execFileSync('go', ['build', '-o', target, '.'], {cwd: __dirname, stdio: 'inherit'});
console.log('已编译 ' + target);
