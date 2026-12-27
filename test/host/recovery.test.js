'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {
  createRecoveryEngine,
  hasActiveSessionWork,
  inspectLiveProcess,
  parsePsCommLine,
  parseTasklistCsv,
} = require('../../src/host/system/recovery');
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

test('会话恢复后遗留安装期回执会释放归属，不误报 INSTANCE_ACTIVE 且仍可卸载', async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const dir = path.join(root, 'files');
  fs.mkdirSync(dir);

  const first = createRecoveryEngine({
    stateDir: root,
    handlers: fileHandlers(dir),
    pid: 51001,
    isAlive: () => true,
    mode: 'managed',
  });
  await writeResource(first, dir, 'installed-plugin', 'installation', 'INST');
  await writeResource(first, dir, 'session-service', 'session', 'SESS');
  const stopReport = await first.restore(null, {scope: 'session'});
  assert.equal(stopReport.restored.length, 1);
  assert.equal(stopReport.remaining.length, 1);
  assert.equal(fs.existsSync(path.join(dir, 'session-service')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'installed-plugin'), 'utf8'), 'INST');

  const saved = first.receipts()[0];
  assert.equal(saved.state, 'active');
  assert.equal(saved.owner.released, true);
  assert.equal(hasActiveSessionWork(saved), false);

  // 同进程再次启动会话资源应重新声明归属，不会回退到释放前的旧状态
  const restartedSame = await writeResource(first, dir, 'session-again', 'session', 'AGAIN');
  assert.equal(restartedSame.ok, true);
  assert.equal(first.current().owner.released, false);
  assert.equal(first.current().resources.find((r) => r.resourceId === 'session-service').state, 'restored');
  assert.equal(hasActiveSessionWork(first.current()), true);
  await first.restore(null, {scope: 'session'});
  assert.equal(first.current().owner.released, true);
  assert.equal(fs.existsSync(path.join(dir, 'session-again')), false);

  const second = createRecoveryEngine({
    stateDir: root,
    handlers: fileHandlers(dir),
    pid: 51002,
    isAlive: () => true,
    mode: 'managed',
  });
  const recovered = await second.recoverOrphans();
  assert.equal(recovered.ok, true);
  assert.deepEqual(recovered.recovered, []);

  const applied = await writeResource(second, dir, 'next-session', 'session', 'NEXT');
  assert.equal(applied.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'next-session'), 'utf8'), 'NEXT');

  const uninstalled = await second.uninstall();
  assert.equal(uninstalled.ok, true);
  assert.equal(fs.existsSync(path.join(dir, 'installed-plugin')), false);
  assert.equal(fs.existsSync(path.join(dir, 'next-session')), false);
});

test('兼容旧版未释放归属的安装期回执，启动自愈且保留卸载能力', async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const dir = path.join(root, 'files');
  const receiptDir = path.join(root, 'receipts');
  fs.mkdirSync(dir, {recursive: true});
  fs.mkdirSync(receiptDir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'legacy-ca'), 'CERT');

  const legacyReceipt = {
    schemaVersion: 1,
    installationId: 'legacy-install-id',
    sessionId: 'legacy-v123',
    revision: 4,
    state: 'active',
    createdAt: '2026-12-26T10:00:00.000Z',
    updatedAt: '2026-12-26T10:05:00.000Z',
    owner: {pid: 52001, startedAt: '2026-12-26T10:00:00.000Z', bootId: '2026-12-26T10:00:00.000Z'},
    mode: 'managed',
    resources: [
      {
        operationId: 'op-install',
        sequence: 1,
        kind: 'plugin',
        scope: 'installation',
        ownership: 'created',
        state: 'applied',
        resourceId: 'legacy-ca',
        before: {exists: false},
        expected: {exists: true, body: 'CERT'},
        backupPath: null,
        errorCode: null,
      },
      {
        operationId: 'op-session',
        sequence: 2,
        kind: 'service',
        scope: 'session',
        ownership: 'created',
        state: 'restored',
        resourceId: 'legacy-hosts',
        before: {exists: false},
        expected: {exists: true, body: 'HOSTS'},
        backupPath: null,
        errorCode: null,
      },
    ],
  };
  fs.writeFileSync(path.join(receiptDir, 'legacy-v123.json'), JSON.stringify(legacyReceipt));

  const engine = createRecoveryEngine({
    stateDir: root,
    handlers: fileHandlers(dir),
    pid: 52002,
    isAlive: () => true,
    mode: 'managed',
  });
  const recovered = await engine.recoverOrphans();
  assert.equal(recovered.ok, true);
  assert.deepEqual(recovered.recovered, []);
  assert.equal(engine.receipts()[0].owner.released, true);

  const uninstalled = await engine.uninstall();
  assert.equal(uninstalled.ok, true);
  assert.equal(fs.existsSync(path.join(dir, 'legacy-ca')), false);
});

test('进程身份核验放行重启前遗留、PID 复用与不可核验 EPERM，仅拦截真实存活实例', async (t) => {
  const baseTime = Date.parse('2026-12-27T04:00:00.000Z');

  async function seedOrphan(name, ownerOverrides = {}) {
    const root = tempDir();
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const dir = path.join(root, 'files');
    const receiptDir = path.join(root, 'receipts');
    fs.mkdirSync(dir, {recursive: true});
    fs.mkdirSync(receiptDir, {recursive: true});
    fs.writeFileSync(path.join(dir, name), 'LOCKED');
    fs.writeFileSync(path.join(receiptDir, `${name}.json`), JSON.stringify({
      schemaVersion: 1,
      installationId: 'inst-1',
      sessionId: name,
      revision: 3,
      state: 'active',
      createdAt: new Date(baseTime).toISOString(),
      updatedAt: new Date(baseTime).toISOString(),
      owner: {
        pid: 60001,
        startedAt: new Date(baseTime).toISOString(),
        processStartedAt: new Date(baseTime).toISOString(),
        execName: 'node.exe',
        scriptHint: 'cli.js',
        bootId: new Date(baseTime).toISOString(),
        released: false,
        ...ownerOverrides,
      },
      mode: 'managed',
      resources: [{
        operationId: 'op-1',
        sequence: 1,
        kind: 'service',
        scope: 'session',
        ownership: 'created',
        state: 'applied',
        resourceId: name,
        before: {exists: false},
        expected: {exists: true, body: 'LOCKED'},
        backupPath: null,
        errorCode: null,
      }],
    }));
    return {root, dir};
  }

  // 1. 重启前遗留回执且无法查询进程详情
  {
    const {root, dir} = await seedOrphan('pre-reboot');
    const engine = createRecoveryEngine({
      stateDir: root,
      handlers: fileHandlers(dir),
      pid: 60002,
      killProbe: () => 'alive',
      inspectProcess: () => null,
      getBootTimeMs: () => baseTime + 600_000,
      mode: 'managed',
    });
    const res = await engine.recoverOrphans();
    assert.equal(res.ok, true);
    assert.equal(res.recovered.length, 1);
    assert.equal(fs.existsSync(path.join(dir, 'pre-reboot')), false);
    assert.equal(engine.receipts()[0].owner.released, true);
  }

  // 2. PID 被系统进程复用（EPERM + svchost.exe）
  {
    const {root, dir} = await seedOrphan('reused-system');
    const engine = createRecoveryEngine({
      stateDir: root,
      handlers: fileHandlers(dir),
      pid: 60002,
      killProbe: () => 'eperm',
      inspectProcess: () => ({exists: true, name: 'svchost.exe', cmd: '', startedAtMs: baseTime}),
      getBootTimeMs: () => baseTime - 600_000,
      mode: 'managed',
    });
    const res = await engine.recoverOrphans();
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'reused-system')), false);
  }

  // 3. PID 被其他 node 脚本复用
  {
    const {root, dir} = await seedOrphan('reused-other-node');
    const engine = createRecoveryEngine({
      stateDir: root,
      handlers: fileHandlers(dir),
      pid: 60002,
      killProbe: () => 'alive',
      inspectProcess: () => ({exists: true, name: 'node.exe', cmd: 'node.exe other-worker.js', startedAtMs: baseTime}),
      getBootTimeMs: () => baseTime - 600_000,
      mode: 'managed',
    });
    const res = await engine.recoverOrphans();
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'reused-other-node')), false);
  }

  // 4. PID 被稍晚启动的同类进程复用（启动时间相差超过容差）
  {
    const {root, dir} = await seedOrphan('reused-later-node');
    const engine = createRecoveryEngine({
      stateDir: root,
      handlers: fileHandlers(dir),
      pid: 60002,
      killProbe: () => 'alive',
      inspectProcess: () => ({exists: true, name: 'node.exe', cmd: 'node.exe cli.js panel', startedAtMs: baseTime + 600_000}),
      getBootTimeMs: () => baseTime - 600_000,
      mode: 'managed',
    });
    const res = await engine.recoverOrphans();
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'reused-later-node')), false);
  }

  // 5. EPERM 且系统未能返回进程身份时不误判存活
  {
    const {root, dir} = await seedOrphan('unverified-eperm');
    const engine = createRecoveryEngine({
      stateDir: root,
      handlers: fileHandlers(dir),
      pid: 60002,
      killProbe: () => 'eperm',
      inspectProcess: () => null,
      getBootTimeMs: () => baseTime - 600_000,
      mode: 'managed',
    });
    const res = await engine.recoverOrphans();
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'unverified-eperm')), false);
  }

  // 6. 真实同身份活跃实例（含管理员提权隐藏命令行但进程名与启动时间匹配）仍返回 409 INSTANCE_ACTIVE
  for (const scenario of [
    {label: 'normal-live', probe: 'alive', info: {exists: true, name: 'node.exe', cmd: '"C:\\App\\node.exe" "C:\\App\\cli.js" panel', startedAtMs: baseTime + 2000}},
    {label: 'elevated-live', probe: 'eperm', info: {exists: true, name: 'node.exe', cmd: '', startedAtMs: baseTime + 2000}},
  ]) {
    const {root, dir} = await seedOrphan(scenario.label);
    const engine = createRecoveryEngine({
      stateDir: root,
      handlers: fileHandlers(dir),
      pid: 60002,
      killProbe: () => scenario.probe,
      inspectProcess: () => scenario.info,
      getBootTimeMs: () => baseTime - 600_000,
      mode: 'managed',
    });
    const blocked = await engine.recoverOrphans();
    assert.equal(blocked.status, 409);
    assert.equal(blocked.code, 'INSTANCE_ACTIVE');
    assert.equal(blocked.ownerPid, 60001);
    assert.match(blocked.message, /60001/);
    assert.equal(fs.readFileSync(path.join(dir, scenario.label), 'utf8'), 'LOCKED');
  }
});

test('陈旧 recovery.lock 被无关进程复用 PID 时自动清理，不再误报 LOCK_HELD', async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.writeFileSync(path.join(root, 'recovery.lock'), '61001');

  const engine = createRecoveryEngine({
    stateDir: root,
    handlers: fileHandlers(root),
    pid: 61002,
    killProbe: () => 'eperm',
    inspectProcess: () => ({exists: true, name: 'svchost.exe', cmd: '', startedAtMs: Date.now()}),
    mode: 'managed',
  });
  const res = await engine.recoverOrphans();
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(path.join(root, 'recovery.lock')), false);
});

test('解析器与当前宿主 inspectLiveProcess 能准确识别带空格路径及本机 node 进程', () => {
  const psParsed = parsePsCommLine('Sun Dec 27 05:56:06 2026     /Applications/DJ Streaming Bridge.app/Contents/Runtime/node');
  assert.equal(psParsed.name, 'node');
  assert.equal(psParsed.startedAtMs, Date.parse('Sun Dec 27 05:56:06 2026 UTC'));

  const csvHit = parseTasklistCsv('"node.exe","12345","Console","1","45,120 K"\r\n', 12345);
  assert.deepEqual(csvHit, {exists: true, name: 'node.exe', cmd: '', startedAtMs: null});
  assert.deepEqual(parseTasklistCsv('INFO: No tasks are running.\r\n', 12345), {exists: false});

  const selfInfo = inspectLiveProcess(process.pid);
  assert.equal(selfInfo?.exists, true, JSON.stringify(selfInfo));
  const expectedExec = path.basename(process.execPath).toLowerCase().replace(/\.exe$/, '');
  const actualExec = path.basename(selfInfo.name).toLowerCase().replace(/\.exe$/, '');
  assert.equal(actualExec, expectedExec, JSON.stringify(selfInfo));
  assert.equal(typeof selfInfo.startedAtMs === 'number' && Number.isFinite(selfInfo.startedAtMs), true, JSON.stringify(selfInfo));
  const approxStart = Date.now() - Math.floor(process.uptime() * 1000);
  assert.ok(Math.abs(selfInfo.startedAtMs - approxStart) < 120_000, JSON.stringify({selfInfo, approxStart}));
});
