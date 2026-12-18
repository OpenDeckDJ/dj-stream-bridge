'use strict';

const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {createPluginLoader} = require('../../src/host');
const {installPluginBuffer} = require('../../src/host/plugins');

function source(version) {
  return 'module.exports = {name: "amber", createProvider() { return {searchTracks() { return ' + version + '; }}; }};';
}

function fixture(t, name = 'amber.js') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-install-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, name), source(1));
  const install = version => installPluginBuffer(dir, {fileName: 'upload.js', content: source(version)});
  return {dir, install, target: path.join(dir, 'amber.js')};
}

test('在用插件遇到短暂占用时异步重试，同 ID 请求按顺序安装且相同内容只写一次', async t => {
  const {dir, install, target} = fixture(t);
  const loader = createPluginLoader({dir, transport: {}});
  t.after(() => loader.closePlugins());
  (await loader.prepare({rows: [{client: 'djay', slots: {one: 'amber'}}], paths: new Map(), phase: 'start'})).commit();
  const active = () => loader.plugins.current.get('amber').provider.searchTracks();
  const rename = fs.promises.rename;
  const attempts = [];
  let yielded = false;
  t.mock.method(fs.promises, 'rename', async (stage, file) => {
    assert.equal(file, target);
    assert.equal(active(), 1);
    assert.equal(fs.readFileSync(file, 'utf8'), source(attempts.length < 3 ? 1 : 2));
    attempts.push(fs.readFileSync(stage, 'utf8'));
    if (attempts.length === 1) {
      setImmediate(() => { yielded = true; });
      throw Object.assign(new Error(), {code: 'EPERM', syscall: 'rename'});
    }
    assert.equal(yielded, true);
    if (attempts.length === 2) throw Object.assign(new Error(), {code: 'EBUSY', syscall: 'rename'});
    return rename(stage, file);
  });
  const [first, duplicate, last] = await Promise.all([install(2), install(2), install(3)]);
  assert.equal(first.replaced, true);
  assert.equal(duplicate.unchanged, true);
  assert.equal(duplicate.replaced, false);
  assert.equal(last.replaced, true);
  assert.deepEqual(attempts, [source(2), source(2), source(2), source(3)]);
  assert.deepEqual(fs.readdirSync(dir), ['amber.js']);
  assert.equal(active(), 1);
  assert.equal(await loader.reloadPlugin('amber'), true);
  assert.equal(active(), 3);
});

test('持久占用时保留原件、清理暂存、隐藏路径，失败后同 ID 仍可继续安装', async t => {
  const {dir, install, target} = fixture(t);
  const rename = t.mock.method(fs.promises, 'rename', async stage => {
    throw Object.assign(new Error('EPERM: ' + stage + ' -> ' + target), {
      code: 'EPERM', syscall: 'rename', path: stage, dest: target,
    });
  });
  await assert.rejects(install(2), error => {
    assert.equal(error.code, 'EPERM');
    assert.equal(error.syscall, 'rename');
    assert.match(error.message, /占用.*已有插件保持不变.*权限.*重新拖入/);
    assert.ok(!error.message.includes(dir));
    assert.equal(error.path, undefined);
    assert.equal(error.dest, undefined);
    return true;
  });
  assert.equal(rename.mock.callCount(), 6);
  assert.equal(fs.readFileSync(target, 'utf8'), source(1));
  assert.deepEqual(fs.readdirSync(dir), ['amber.js']);
  assert.equal((await install(1)).unchanged, true);
  assert.equal(rename.mock.callCount(), 6);
  rename.mock.restore();
  assert.equal((await install(2)).replaced, true);
});

test('非占用错误立即返回，目标内容保持原样', async t => {
  const {install, target} = fixture(t);
  const rename = t.mock.method(fs.promises, 'rename', async () => {
    throw Object.assign(new Error(target), {code: 'ENOSPC', syscall: 'rename'});
  });
  await assert.rejects(install(2), {code: 'ENOSPC', syscall: 'rename', message: /磁盘空间/});
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(fs.readFileSync(target, 'utf8'), source(1));
});

test('校验失败不向面板暴露临时目录或加载堆栈', async t => {
  const {dir} = fixture(t);
  await assert.rejects(installPluginBuffer(dir, {content: 'require("./missing.js");'}), error => {
    assert.equal(error.code, 'MODULE_NOT_FOUND');
    assert.match(error.message, /检查语法和依赖/);
    assert.ok(!error.message.includes(dir));
    return true;
  });
  assert.deepEqual(fs.readdirSync(dir), ['amber.js']);
});

test('大小写不同的旧文件名不会导致新插件被当成副本删除', async t => {
  const {dir, install, target} = fixture(t, 'AmBeR.JS');
  assert.equal((await install(1)).unchanged, true);
  assert.equal((await install(2)).replaced, true);
  assert.equal(fs.readFileSync(target, 'utf8'), source(2));
  assert.deepEqual(fs.readdirSync(dir).map(file => file.toLowerCase()), ['amber.js']);
});

test('Windows 原生共享锁阻止替换，释放后可以更新', {skip: process.platform !== 'win32'}, async t => {
  const {dir, install, target} = fixture(t);
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference="Stop"; $f=[IO.File]::Open("amber.js","Open","Read","Read"); ' +
    'try { [Console]::WriteLine("ready"); [void][Console]::ReadLine() } finally { $f.Dispose() }',
  ], {cwd: dir, windowsHide: true, timeout: 15000});
  const exited = once(child, 'close');
  try {
    const [ready] = await Promise.race([once(child.stdout, 'data'), exited]);
    assert.equal(String(ready).trim(), 'ready');
    assert.equal((await install(1)).unchanged, true);
    await assert.rejects(install(2), {code: /^(EPERM|EBUSY|EACCES)$/, syscall: 'rename'});
    assert.equal(fs.readFileSync(target, 'utf8'), source(1));
  } finally {
    child.stdin.end('\n');
    await exited;
  }
  assert.equal((await install(2)).replaced, true);
  assert.equal(fs.readFileSync(target, 'utf8'), source(2));
});
