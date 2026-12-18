'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {createRecoveryEngine} = require('../../src/host/system/recovery');
const {createPlatformIntegration} = require('../../src/host/system/integration');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dj-recovery-'));
}

function fileHandlers(dir, log = []) {
  const handler = {
    async read(resource) {
      const file = path.join(dir, resource.resourceId);
      if (!fs.existsSync(file)) return {exists: false};
      return {exists: true, body: fs.readFileSync(file, 'utf8')};
    },
    async restore(resource) {
      log.push(resource.resourceId);
      const file = path.join(dir, resource.resourceId);
      if (!resource.before || resource.before.exists === false) fs.rmSync(file, {force: true});
      else fs.writeFileSync(file, resource.before.body);
    },
  };
  return {service: handler, plugin: handler};
}

function spec(resourceId, scope, ownership, before, expected) {
  return {kind: scope === 'installation' ? 'plugin' : 'service', scope, ownership, resourceId, before, expected};
}

async function writeResource(engine, dir, resourceId, scope, body) {
  return engine.apply(
    spec(resourceId, scope, 'created', {exists: false}, {exists: true, body}),
    async () => fs.writeFileSync(path.join(dir, resourceId), body),
  );
}

test('原子回执可在临时文件损坏后读取，并按相反顺序恢复', async () => {
  const root = tempDir();
  const dir = path.join(root, 'files');
  fs.mkdirSync(dir);
  const log = [];
  const engine = createRecoveryEngine({stateDir: root, handlers: fileHandlers(dir, log), mode: 'managed'});
  await writeResource(engine, dir, 'first', 'session', 'A');
  await writeResource(engine, dir, 'second', 'session', 'B');
  const receiptDir = path.join(root, 'receipts');
  const names = fs.readdirSync(receiptDir).filter((name) => name.endsWith('.json'));
  assert.equal(names.length, 1);
  assert.equal(fs.readdirSync(receiptDir).some((name) => name.endsWith('.tmp')), false);
  const saved = JSON.parse(fs.readFileSync(path.join(receiptDir, names[0]), 'utf8'));
  assert.deepEqual(saved.resources.map((item) => item.sequence), [1, 2]);
  fs.writeFileSync(path.join(receiptDir, names[0] + '.tmp'), '{');
  const reloaded = createRecoveryEngine({stateDir: root, handlers: fileHandlers(dir, log), mode: 'managed'});
  assert.equal(reloaded.receipts()[0].resources.length, 2);
  const report = await engine.restore();
  assert.deepEqual(log, ['second', 'first']);
  assert.deepEqual(report.restored.length, 2);
  assert.equal(fs.existsSync(path.join(dir, 'first')), false);
  assert.equal(fs.existsSync(path.join(dir, 'second')), false);
  assert.equal(engine.receipts()[0].state, 'restored');
});

test('VirtualDJ 跨启动连续升级保留各版备份，卸载时从最新版本逐级还原', async (t) => {
  const rootDir = tempDir(), stateDir = path.join(rootDir, 'recovery');
  t.after(() => fs.rmSync(rootDir, {recursive: true, force: true}));
  t.mock.method(os, 'homedir', () => rootDir);
  const base = path.join(rootDir, 'native', 'virtualdj', 'build');
  const file = process.platform === 'win32' ? path.join(base, 'DJMusicBridge.dll')
    : path.join(base, 'DJMusicBridge.bundle', 'Contents', 'MacOS', 'DJMusicBridge');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const start = () => createPlatformIntegration({rootDir, stateDir, recovery: createRecoveryEngine({stateDir})});
  for (const version of ['1.0.0', '1.0.1', '1.0.2']) {
    fs.writeFileSync(file, version);
    const installed = await start().installVirtualDJPlugin();
    assert.equal(installed.status, 'pass');
    const dir = path.join(stateDir, 'receipts');
    // 强制文件名按从旧到新排列，避免随机文件名掩盖还原顺序问题。
    fs.renameSync(path.join(dir, installed.receipt + '.json'), path.join(dir, version + '.json'));
  }
  const steps = createRecoveryEngine({stateDir}).receipts().flatMap((r) => r.resources);
  assert.equal(new Set(steps.filter((s) => s.backupPath).map((s) => s.backupPath)).size, 2);
  const result = await start().uninstallVirtualDJPlugin();
  assert.equal(result.status, 'pass');
  assert.equal(result.report.restored.length, 3);
  assert.equal(result.plugin.state, 'missing');
});

test('预存资源和回执之外的文件在恢复时保持原样', async () => {
  const root = tempDir();
  const dir = path.join(root, 'files');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'kept'), 'original');
  fs.writeFileSync(path.join(dir, 'neighbor'), 'user');
  const log = [];
  const engine = createRecoveryEngine({stateDir: root, handlers: fileHandlers(dir, log), mode: 'native'});
  await engine.apply(spec('kept', 'installation', 'preexisting', {exists: true, body: 'original'}, {exists: true, body: 'original'}), async () => {});
  await engine.restore();
  assert.deepEqual(log, []);
  assert.equal(fs.readFileSync(path.join(dir, 'kept'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(dir, 'neighbor'), 'utf8'), 'user');
  assert.equal(engine.receipts()[0].resources[0].state, 'unchanged');
});

test('手工修改与回执都不一致时保留现场并记为冲突', async () => {
  const root = tempDir();
  const dir = path.join(root, 'files');
  fs.mkdirSync(dir);
  const log = [];
  const engine = createRecoveryEngine({stateDir: root, handlers: fileHandlers(dir, log), mode: 'managed'});
  await writeResource(engine, dir, 'owned', 'session', 'owned');
  fs.writeFileSync(path.join(dir, 'owned'), 'edited');
  const report = await engine.restore();
  assert.deepEqual(log, []);
  assert.deepEqual(report.conflicts.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'owned'), 'utf8'), 'edited');
  assert.equal(engine.receipts()[0].state, 'recovery_required');
  await engine.restore();
  assert.equal(fs.readFileSync(path.join(dir, 'owned'), 'utf8'), 'edited');
});

test('孤立回执在原进程退出后自动恢复，存活实例返回 INSTANCE_ACTIVE', async () => {
  const root = tempDir();
  const deadDir = path.join(root, 'dead');
  const liveDir = path.join(root, 'live');
  fs.mkdirSync(path.join(deadDir, 'files'), {recursive: true});
  fs.mkdirSync(path.join(liveDir, 'files'), {recursive: true});
  const alive = (pid) => pid === 424242;
  const dead = createRecoveryEngine({
    stateDir: deadDir,
    handlers: fileHandlers(path.join(deadDir, 'files')),
    pid: 100,
    isAlive: alive,
    mode: 'managed',
  });
  await writeResource(dead, path.join(deadDir, 'files'), 'orphan', 'session', 'OLD');
  const restarted = createRecoveryEngine({
    stateDir: deadDir,
    handlers: fileHandlers(path.join(deadDir, 'files')),
    pid: process.pid,
    isAlive: alive,
    mode: 'managed',
  });
  const recovered = await restarted.recoverOrphans();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.recovered.length, 1);
  assert.equal(fs.existsSync(path.join(deadDir, 'files', 'orphan')), false);

  const live = createRecoveryEngine({
    stateDir: liveDir,
    handlers: fileHandlers(path.join(liveDir, 'files')),
    pid: 424242,
    isAlive: alive,
    mode: 'managed',
  });
  await writeResource(live, path.join(liveDir, 'files'), 'busy', 'session', 'LIVE');
  const other = createRecoveryEngine({
    stateDir: liveDir,
    handlers: fileHandlers(path.join(liveDir, 'files')),
    pid: process.pid,
    isAlive: alive,
    mode: 'managed',
  });
  const blocked = await other.recoverOrphans();
  assert.equal(blocked.status, 409);
  assert.equal(blocked.code, 'INSTANCE_ACTIVE');
  assert.equal(fs.readFileSync(path.join(liveDir, 'files', 'busy'), 'utf8'), 'LIVE');
});

test('连续两次卸载都成功，且未选择清除的用户文件仍在', async () => {
  const root = tempDir();
  const dir = path.join(root, 'files');
  fs.mkdirSync(dir);
  const engine = createRecoveryEngine({stateDir: root, handlers: fileHandlers(dir), mode: 'managed'});
  await writeResource(engine, dir, 'session-file', 'session', 'S');
  await writeResource(engine, dir, 'installed-file', 'installation', 'I');
  fs.writeFileSync(path.join(root, 'user-note.txt'), 'keep');
  const first = await engine.uninstall({removeUserData: false});
  assert.equal(first.ok, true);
  assert.equal(fs.existsSync(path.join(dir, 'session-file')), false);
  assert.equal(fs.existsSync(path.join(dir, 'installed-file')), false);
  assert.equal(fs.readFileSync(path.join(root, 'user-note.txt'), 'utf8'), 'keep');
  const second = await engine.uninstall({removeUserData: false});
  assert.equal(second.ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'user-note.txt'), 'utf8'), 'keep');
});

test('回执拒绝保存登录机密，并且不会把机密写入磁盘', async () => {
  const root = tempDir();
  const engine = createRecoveryEngine({stateDir: root, handlers: fileHandlers(root), mode: 'native'});
  const sentinel = 'SESSION_COOKIE_VALUE';
  await assert.rejects(
    () => engine.apply(spec('secret', 'session', 'created', {cookie: sentinel}, {exists: false}), async () => {}),
    (error) => error.code === 'SECRET_REJECTED',
  );
  const dumped = fs.readdirSync(root, {recursive: true}).filter((name) => String(name).endsWith('.json'));
  for (const name of dumped) {
    assert.equal(fs.readFileSync(path.join(root, String(name)), 'utf8').includes(sentinel), false);
  }
});
