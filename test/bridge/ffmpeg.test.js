'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {resolveFfmpeg} = require('../../src/bridge/gateways/shared');

test('ffmpeg prefers explicit overrides, then the bundled tool, then development fallbacks', (t) => {
  const original = process.env.FFMPEG;
  const execPath = process.execPath;
  t.after(() => {
    process.execPath = execPath;
    if (original === undefined) delete process.env.FFMPEG;
    else process.env.FFMPEG = original;
  });
  const runtime = path.join(__dirname, 'Runtime');
  process.execPath = path.join(runtime, path.basename(execPath));
  const bundled = path.join(runtime, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const installed = new Set([bundled, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']);
  t.mock.method(fs, 'statSync', file => installed.has(file) ? {isFile: () => true} : undefined);
  t.mock.method(fs, 'existsSync', file => installed.has(file));

  process.env.FFMPEG = 'from-env';
  assert.equal(resolveFfmpeg('from-option'), 'from-option');
  assert.equal(resolveFfmpeg(), 'from-env');
  delete process.env.FFMPEG;
  assert.equal(resolveFfmpeg(), bundled);
  installed.delete(bundled);
  assert.equal(resolveFfmpeg(), '/opt/homebrew/bin/ffmpeg');
  installed.delete('/opt/homebrew/bin/ffmpeg');
  assert.equal(resolveFfmpeg(), '/usr/local/bin/ffmpeg');
  installed.clear();
  assert.equal(resolveFfmpeg(), 'ffmpeg');
});
