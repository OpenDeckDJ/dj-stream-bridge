'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {createBindingStore, readBindings, resolveBindingPaths, validateBindings} = require('../../src/host/bindings');

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-bindings-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

function write(root, value) {
  const file = path.join(root, 'bindings.json');
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function replace(file, value) {
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

function mapPaths(rows) {
  const paths = new Map();
  const seen = new Set();
  for (const row of rows) {
    const key = row.executable || ('auto:' + row.client);
    if (seen.has(key)) throw new Error('同一个可执行文件只能登记一次');
    seen.add(key);
    paths.set(key, row.client);
  }
  return paths;
}

function storeFor(t, rows, options = {}) {
  const root = directory(t);
  const file = write(root, rows);
  const store = createBindingStore({
    file,
    resolvePaths: options.resolvePaths || mapPaths,
    prepare: options.prepare,
    debounceMs: options.debounceMs ?? 150,
    watch: options.watch === true,
  });
  t.after(() => store.close());
  return {root, file, store};
}

test('A01 合法配置按 one、two 和自定义槽位解析', async (t) => {
  const {store} = storeFor(t, [{
    client: 'djay',
    executable: '/Applications/Example.app/Contents/MacOS/Example',
    slots: {extra: 'blue', two: 'blue', one: 'amber', spare: null},
  }]);
  const snapshot = await store.reload();
  assert.equal(snapshot.revision, 1);
  assert.deepEqual(snapshot.list('djay').map((item) => [item.slot, item.provider]), [
    ['one', 'amber'],
    ['two', 'blue'],
    ['extra', 'blue'],
  ]);
  assert.equal(snapshot.get('djay', 'one').bindingId, 'b1.b25l.YW1iZXI');
  assert.equal(snapshot.get('djay', 'spare'), null);
  assert.equal(snapshot.hasClient('djay'), true);
  assert.equal(snapshot.hasClient('serato'), false);
  assert.equal(snapshot.clientForExecutable('/Applications/Example.app/Contents/MacOS/Example'), 'djay');
  assert.equal(Object.isFrozen(snapshot.list('djay')), true);
});

test('启动时跳过的曲库保留原选择，重新加载后才进入活动路由', async (t) => {
  const {store} = storeFor(t, [{client: 'virtualdj', slots: {one: 'blue', two: null}}], {
    prepare: ({rows, phase}) => ({rows: phase === 'start' ? [] : rows}),
  });
  const first = await store.reload();
  assert.equal(first.hasClient('virtualdj'), false);
  assert.deepEqual(store.unloaded(), [{client: 'virtualdj', slot: 'one', provider: 'blue'}]);
  await store.upsertClientSlots({client: 'virtualdj', slots: {one: 'blue'}, expectedRevision: first.revision});
  assert.deepEqual(store.unloaded(), []);
  assert.equal(store.current().get('virtualdj', 'one').provider, 'blue');
});

test('A02 缺失必填字段时配置失败', () => {
  assert.throws(() => validateBindings({client: 'djay'}), /应用配置数组/);
  assert.throws(() => validateBindings([null]), /必须是对象/);
  assert.throws(() => validateBindings([{slots: {}}]), /未知的应用配置/);
  assert.throws(() => validateBindings([{client: 'djay'}]), /缺少 slots/);
  assert.throws(() => validateBindings([{client: 'djay', slots: []}]), /缺少 slots/);
});

test('A03 重复客户端时配置失败', () => {
  assert.throws(() => validateBindings([
    {client: 'djay', slots: {}},
    {client: 'djay', slots: {one: null}},
  ]), /重复的应用配置/);
});

test('A04 非法路径和非法插件名时配置失败', () => {
  assert.throws(() => validateBindings([{client: 'djay', executable: 'plugins/amber.js', slots: {}}]), /绝对路径/);
  assert.throws(() => validateBindings([{client: 'djay', executable: '', slots: {}}]), /绝对路径/);
  assert.throws(() => validateBindings([{client: 'djay', slots: {one: '../outside'}}]), /标识无效/);
  assert.throws(() => validateBindings([{client: 'djay', slots: {one: 'null'}}]), /标识无效/);
  assert.throws(() => validateBindings([{client: 'djay', slots: {one: ''}}]), /标识无效/);
  assert.throws(() => validateBindings([{client: 'djay', slots: {'Bad': 'amber'}}]), /标识无效/);
  assert.throws(() => validateBindings([{client: 'djay', slots: {}, extra: true}]), /未知的配置字段/);
  assert.throws(() => validateBindings([{client: 'missing-app', slots: {}}]), /未知的应用配置/);
});

test('A05 同一真实可执行文件重复登记时配置失败', async (t) => {
  const root = directory(t);
  let left, right;
  if (process.platform === 'win32') {
    const leftDir = path.join(root, 'left-dir');
    const rightDir = path.join(root, 'right-dir');
    fs.symlinkSync(path.dirname(process.execPath), leftDir, 'junction');
    fs.symlinkSync(path.dirname(process.execPath), rightDir, 'junction');
    left = path.join(leftDir, path.basename(process.execPath));
    right = path.join(rightDir, path.basename(process.execPath));
  } else {
    left = path.join(root, 'left');
    right = path.join(root, 'right');
    fs.symlinkSync(process.execPath, left);
    fs.symlinkSync(process.execPath, right);
  }
  const file = write(root, [
    {client: 'djay', executable: left, slots: {one: 'amber'}},
    {client: 'serato', executable: right, slots: {one: 'blue'}},
  ]);
  const store = createBindingStore({file, resolvePaths: resolveBindingPaths, prepare: async ({rows}) => ({rows})});
  t.after(() => store.close());
  await assert.rejects(store.reload(), /只能登记一次/);
  assert.equal(store.current().revision, 0);
});

test('A15 不完整 JSON 与暂时缺失的文件保留旧快照和 revision', async (t) => {
  const {file, store} = storeFor(t, [{client: 'djay', executable: '/bin/djay', slots: {one: 'amber'}}]);
  const first = await store.reload();
  replace(file, '{');
  const kept = await store.reload();
  assert.equal(kept, first);
  assert.equal(kept.revision, 1);
  assert.equal(kept.get('djay', 'one').provider, 'amber');
  fs.rmSync(file);
  const missing = await store.reload();
  assert.equal(missing.revision, 1);
  assert.equal(missing.get('djay', 'one').provider, 'amber');
});

test('A16 新插件初始化失败时保留旧快照和 revision', async (t) => {
  const {file, store} = storeFor(t, [{client: 'djay', executable: '/bin/djay', slots: {one: 'amber'}}], {
    prepare: async ({rows}) => {
      if (rows.some((row) => row.slots.one === 'blue')) {
        throw Object.assign(new Error('初始化失败'), {code: 'PLUGIN_INVALID', client: 'djay', slot: 'one', plugin: 'blue'});
      }
      return {rows};
    },
  });
  const first = await store.reload();
  replace(file, [{client: 'djay', executable: '/bin/djay', slots: {one: 'blue'}}]);
  const kept = await store.reload();
  assert.equal(kept.revision, first.revision);
  assert.equal(kept.get('djay', 'one').provider, 'amber');
});

test('A17 合法空配置会发布空槽位并保留已登记客户端', async (t) => {
  const {file, store} = storeFor(t, [{client: 'djay', executable: '/bin/djay', slots: {one: 'amber'}}]);
  await store.reload();
  replace(file, [{client: 'djay', executable: '/bin/djay', slots: {}}]);
  const cleared = await store.reload();
  assert.equal(cleared.revision, 2);
  assert.equal(cleared.hasClient('djay'), true);
  assert.deepEqual(cleared.list('djay'), []);
  replace(file, []);
  const empty = await store.reload();
  assert.equal(empty.hasClient('djay'), false);
  assert.equal(empty.revision, 3);
});

test('prepare 阻塞期间改写磁盘后最终快照自动推进到新版本', async (t) => {
  const root = directory(t);
  const file = write(root, [{client: 'djay', executable: '/bin/djay', slots: {one: 'aa'}}]);
  let release = () => {};
  let entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const store = createBindingStore({
    file,
    resolvePaths: mapPaths,
    prepare: async ({rows}) => {
      if (rows.some((row) => row.slots.one === 'aa')) {
        entered();
        await new Promise((resolve) => { release = resolve; });
      }
      return {rows};
    },
  });
  t.after(() => store.close());
  const pending = store.reload();
  await waiting;
  replace(file, [{client: 'djay', executable: '/bin/djay', slots: {one: 'bb', spare: null}}]);
  release();
  await pending;
  assert.equal(store.current().get('djay', 'one').provider, 'bb');
  assert.equal(store.current().get('djay', 'spare'), null);
});

test('重载进行中的新写入会在当前事务结束后再读一次', async (t) => {
  const root = directory(t);
  const file = write(root, [{client: 'djay', executable: '/bin/djay', slots: {one: 'amber'}}]);
  let release = () => {};
  let hold = false;
  let entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const store = createBindingStore({
    file,
    resolvePaths: mapPaths,
    prepare: async ({rows}) => {
      if (hold && rows.some((row) => row.slots.one === 'blue')) {
        entered();
        await new Promise((resolve) => { release = resolve; });
      }
      return {rows};
    },
  });
  t.after(() => store.close());
  await store.reload();
  hold = true;
  replace(file, [{client: 'djay', executable: '/bin/djay', slots: {one: 'blue'}}]);
  const pending = store.reload();
  await waiting;
  replace(file, [{client: 'djay', executable: '/bin/djay', slots: {one: 'amber', two: 'blue'}}]);
  const followed = store.reload();
  release();
  await pending;
  await followed;
  assert.deepEqual(store.current().list('djay').map((item) => item.slot), ['one', 'two']);
  assert.equal(store.current().get('djay', 'two').provider, 'blue');
});

test('目录监听会合并短时间通知并发布新快照', async (t) => {
  const root = directory(t);
  const file = write(root, [{client: 'serato', executable: '/bin/serato', slots: {one: 'amber'}}]);
  const store = createBindingStore({file, resolvePaths: mapPaths, debounceMs: 30, watch: true,
    prepare: async ({rows}) => ({rows})});
  t.after(() => store.close());
  await store.reload();
  replace(file, [{client: 'serato', executable: '/bin/serato', slots: {one: 'blue', two: null}}]);
  const deadline = Date.now() + 2500;
  let nudged = false;
  while (store.current().get('serato', 'one')?.provider !== 'blue') {
    if (!nudged && Date.now() + 1600 > deadline) {
      nudged = true;
      replace(file, [{client: 'serato', executable: '/bin/serato', slots: {one: 'blue', two: null}}]);
    }
    if (Date.now() > deadline) assert.fail('监听没有在去抖后发布新快照');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(store.current().revision, 2);
  assert.equal(store.current().get('serato', 'two'), null);
});

test('P1-03 删除槽位键后再绑定同一插件时 bindingRevision 递增', async (t) => {
  const {file, store} = storeFor(t, [{client: 'djay', slots: {one: 'amber'}}]);
  const first = await store.reload();
  const before = first.get('djay', 'one').bindingRevision;
  replace(file, [{client: 'djay', slots: {}}]);
  await store.reload();
  assert.equal(store.current().get('djay', 'one'), null);
  replace(file, [{client: 'djay', slots: {one: 'amber'}}]);
  const again = await store.reload();
  assert.equal(again.get('djay', 'one').provider, 'amber');
  assert.equal(again.get('djay', 'one').bindingRevision, before + 1);
});

test('readBindings 拒绝半截 JSON，空文件名以外的结构错误会带上原因', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-bindings-read-'));
  try {
    const file = path.join(root, 'bindings.json');
    fs.writeFileSync(file, '{');
    assert.throws(() => readBindings(file), {code: 'INVALID_JSON'});
    assert.throws(() => readBindings(path.join(root, 'missing.json')), {code: 'ENOENT'});
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
