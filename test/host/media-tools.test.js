'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {bundledMediaTool} = require('../../src/host/catalog/media-tools');

test('media tools are resolved independently beside the runtime executable', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'DJ Runtime-'));
  const execPath = process.execPath;
  t.after(() => {
    process.execPath = execPath;
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const suffix = process.platform === 'win32' ? '.exe' : '';
  process.execPath = path.join(dir, 'node' + suffix);
  const probe = path.join(dir, 'ffprobe' + suffix);
  const encoder = path.join(dir, 'ffmpeg' + suffix);
  fs.writeFileSync(probe, '');
  assert.equal(bundledMediaTool('ffprobe'), probe);
  assert.equal(bundledMediaTool('ffmpeg'), null);
  fs.writeFileSync(encoder, '');
  assert.equal(bundledMediaTool('ffmpeg'), encoder);
});
