'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomBytes} = require('node:crypto');
const {profiles} = require('./router');

const SLOT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{1,31}$/;
const FIELDS = new Set(['client', 'executable', 'slots']);
const encodePart = (v) => Buffer.from(String(v), 'utf8').toString('base64url');
const bindingIdFor = (slot, provider) => 'b1.' + encodePart(slot) + '.' + encodePart(provider);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const conflict = () => Object.assign(new Error('曲库绑定已变化'), {status: 409, code: 'binding_conflict'});

function slotOrder(left, right) {
  const rank = (s) => (s === 'one' ? 0 : s === 'two' ? 1 : 2);
  return (rank(left) - rank(right)) || (left < right ? -1 : left > right ? 1 : 0);
}

function validateBindings(bindings) {
  if (!Array.isArray(bindings)) throw new Error('bindings.json 需要应用配置数组');
  const seen = new Set(), rows = [];
  for (const row of bindings) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('应用配置必须是对象');
    for (const key of Object.keys(row)) if (!FIELDS.has(key)) throw new Error('未知的配置字段：' + key);
    const {client, executable, slots} = row;
    if (typeof client !== 'string' || !client || !profiles.has(client)) throw new Error('未知的应用配置：' + client);
    if (seen.has(client)) throw new Error('重复的应用配置：' + client);
    seen.add(client);
    if (Object.hasOwn(row, 'executable') && (typeof executable !== 'string' || !executable.length || !path.isAbsolute(executable))) {
      throw new Error(client + ' 需要可执行文件绝对路径');
    }
    if (!slots || typeof slots !== 'object' || Array.isArray(slots)) throw new Error(client + ' 缺少 slots 对象');
    const normalized = {};
    for (const [slot, name] of Object.entries(slots)) {
      if (!SLOT_NAME.test(slot) || name === 'null' || name === '' || !(name === null || (typeof name === 'string' && PLUGIN_NAME.test(name)))) {
        throw new Error(client + ' 的插槽或插件标识无效');
      }
      normalized[slot] = name;
    }
    rows.push(Object.hasOwn(row, 'executable') ? {client, executable, slots: normalized} : {client, slots: normalized});
  }
  return rows;
}

function readBindings(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') throw Object.assign(new Error('绑定文件不存在'), {code: 'ENOENT'}); throw e; }
  try { return validateBindings(JSON.parse(raw)); }
  catch (e) { if (e instanceof SyntaxError) throw Object.assign(new Error('绑定文件不是完整的 JSON'), {code: 'INVALID_JSON'}); throw e; }
}

function emptySnapshot() {
  return Object.freeze({
    revision: 0, list: () => Object.freeze([]), get: () => null,
    hasClient: () => false, clientForExecutable: () => null,
  });
}

function publishSnapshot(rows, executables, revision, slotRevisions = new Map()) {
  const registered = new Set(), listed = new Map(), index = new Map();
  for (const row of rows) {
    registered.add(row.client);
    const slots = Object.keys(row.slots).filter((s) => row.slots[s] !== null).sort(slotOrder).map((slot) => {
      const gen = slotRevisions.get(row.client + '\0' + slot);
      return Object.freeze({slot, provider: row.slots[slot], bindingId: bindingIdFor(slot, row.slots[slot]), bindingRevision: gen ? gen.revision : 1});
    });
    listed.set(row.client, Object.freeze(slots));
    for (const item of slots) index.set(row.client + '\0' + item.slot, item);
  }
  const files = new Map(executables || []);
  return Object.freeze({
    revision,
    list: (client) => (registered.has(client) ? (listed.get(client) || Object.freeze([])) : Object.freeze([])),
    get: (client, slot) => (registered.has(client) ? (index.get(client + '\0' + slot) || null) : null),
    hasClient: (client) => registered.has(client),
    clientForExecutable: (file) => (typeof file === 'string' && files.has(file) ? files.get(file) : null),
  });
}

function resolveBindingPaths(rows, options = {}) {
  const {resolveRegistrations} = require('./system/installed-clients');
  const {registerClients} = require('./router');
  const args = [];
  for (const row of rows) { args.push(row.client); if (row.executable !== undefined) args.push(row.executable); }
  return args.length ? registerClients(resolveRegistrations(args, options)) : new Map();
}

function createBindingStore({file, prepare, resolvePaths = resolveBindingPaths, debounceMs = 150, watch = false} = {}) {
  if (!file) throw new Error('缺少绑定文件路径');
  let snapshot = emptySnapshot(), unloaded = [], closed = false, watcher = null, timer = null, running = null;
  let again = false, lastStamp = null, lastError = null, publishedBaseline = null, writeChain = Promise.resolve();
  const subscribers = new Set(), slotRevisions = new Map();

  const fail = (error) => console.error(['绑定重载失败', error.client, error.slot, error.plugin, error.code || error.name || 'ERROR']
    .filter(Boolean).join(' ') + '：' + (error.message || '未知错误'));
  const notify = (next) => { for (const fn of subscribers) { try { fn(next); } catch (e) { fail(e); } } };
  const stamp = () => {
    try { const s = fs.statSync(file); return s.mtimeMs + ':' + s.size; }
    catch (e) { return e.code === 'ENOENT' ? 'missing' : 'error'; }
  };

  function advance(rows) {
    const seen = new Set();
    for (const row of rows) {
      for (const [slot, name] of Object.entries(row.slots)) {
        const key = row.client + '\0' + slot, prev = slotRevisions.get(key);
        seen.add(key);
        if (name === null) {
          if (prev && !prev.absent) slotRevisions.set(key, {provider: prev.provider, revision: prev.revision, absent: true});
        } else if (!prev) {
          slotRevisions.set(key, {provider: name, revision: 1, absent: false});
        } else if (prev.absent || prev.provider !== name) {
          slotRevisions.set(key, {provider: name, revision: prev.revision + 1, absent: false});
        }
      }
    }
    for (const [key, prev] of [...slotRevisions.entries()]) {
      if (!seen.has(key) && !prev.absent) slotRevisions.set(key, {provider: prev.provider, revision: prev.revision, absent: true});
    }
  }

  async function dispose(resources) {
    for (const r of resources.reverse()) {
      try { if (typeof r?.close === 'function') await r.close(); else if (typeof r?.dispose === 'function') await r.dispose(); } catch {}
    }
  }

  function finishCandidate(candidateStamp) {
    lastStamp = candidateStamp;
    if (!closed && stamp() !== candidateStamp) again = true;
  }

  function settleFailure(error, candidateStamp, previous) {
    lastError = error;
    const changed = stamp() !== candidateStamp;
    if (previous.revision > 0) { fail(error); finishCandidate(candidateStamp); return snapshot; }
    if (changed) { finishCandidate(candidateStamp); return snapshot; }
    throw error;
  }

  async function doReload() {
    if (closed) return snapshot;
    lastError = null;
    const previous = snapshot, candidateStamp = stamp();
    let rows;
    try { rows = readBindings(file); }
    catch (e) { if (previous.revision === 0 && e.code === 'ENOENT') rows = []; else return settleFailure(e, candidateStamp, previous); }
    let paths = new Map();
    try { if (rows.length) paths = await resolvePaths(rows); }
    catch (e) { return settleFailure(e, candidateStamp, previous); }
    const created = [];
    let prepared = {rows};
    try {
      if (prepare) {
        prepared = await prepare({rows, paths, previous, phase: previous.revision === 0 ? 'start' : 'reload', track: (r) => created.push(r)}) || {rows};
      }
    } catch (e) { await dispose(created); return settleFailure(e, candidateStamp, previous); }
    if (closed) { await dispose(created); return previous; }
    try {
      const publishedRows = prepared.rows || rows;
      advance(publishedRows);
      const candidate = publishSnapshot(publishedRows, prepared.paths || paths, previous.revision + 1, slotRevisions);
      prepared.commit?.();
      snapshot = candidate;
      // Keep saved choices visible to the panel without registering unavailable providers.
      unloaded = rows.flatMap(({client, slots}) => Object.entries(slots)
        .filter(([slot, provider]) => provider && !candidate.get(client, slot))
        .map(([slot, provider]) => ({client, slot, provider})));
    } catch (e) { await dispose(created); return settleFailure(e, candidateStamp, previous); }
    if (stamp() === candidateStamp) {
      try { const bytes = fs.readFileSync(file); publishedBaseline = {hash: digest(bytes), bytes: Buffer.from(bytes)}; }
      catch (e) { if (e.code !== 'ENOENT') throw e; publishedBaseline = null; }
    }
    finishCandidate(candidateStamp);
    notify(snapshot);
    return snapshot;
  }

  function enqueue() {
    if (closed) return Promise.resolve(snapshot);
    if (running) { again = true; return running; }
    running = (async () => {
      try { do { again = false; await doReload(); } while (again && !closed); }
      finally { running = null; }
      return snapshot;
    })();
    return running;
  }

  function schedule() {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; enqueue().catch(fail); }, debounceMs);
    timer.unref?.();
  }

  function arm() {
    if (closed || watcher) return;
    const before = stamp();
    // Resolve Windows 8.3 short paths (e.g. ADMINI~1) before fs.watch to avoid libuv fs-event.c assertion.
    let watchDir = path.dirname(file);
    try { watchDir = fs.realpathSync.native(watchDir); } catch {}
    watcher = fs.watch(watchDir, () => { if (!closed && stamp() !== lastStamp) schedule(); });
    watcher.on('error', fail);
    watcher.unref?.();
    if ((lastStamp != null && stamp() !== lastStamp) || stamp() !== before) schedule();
  }
  if (watch) arm();

  async function replaceFile(payload) {
    const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '-' + randomBytes(4).toString('hex') + '.tmp');
    let handle;
    try {
      handle = await fs.promises.open(tmp, 'w', 0o600);
      await handle.writeFile(payload);
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.promises.rename(tmp, file);
    } catch (e) {
      if (handle) await handle.close().catch(() => {});
      await fs.promises.rm(tmp, {force: true}).catch(() => {});
      throw e;
    }
  }

  async function rollbackIfUnchanged(payload, original) {
    let disk;
    try { disk = await fs.promises.readFile(file); } catch { return; }
    if (!disk.equals(Buffer.from(payload))) return;
    await replaceFile(original);
    try { await enqueue(); } catch {}
  }

  const serialize = (fn) => {
    const run = writeChain.then(fn);
    writeChain = run.then(() => {}, () => {});
    return run;
  };

  async function writeSlotExclusive({client, slot, provider, expectedBindingId, expectedBindingRevision}) {
    if (closed) throw Object.assign(new Error('绑定存储已关闭'), {status: 503, code: 'upstream_error'});
    const current = snapshot.get(client, slot);
    if (!current || current.bindingId !== expectedBindingId || current.bindingRevision !== expectedBindingRevision) throw conflict();
    let disk, rows;
    try { disk = await fs.promises.readFile(file); } catch { throw conflict(); }
    if (!publishedBaseline || digest(disk) !== publishedBaseline.hash) throw conflict();
    try { rows = readBindings(file); } catch { throw conflict(); }
    const row = rows.find((i) => i.client === client);
    if (!row || !Object.hasOwn(row.slots, slot)) throw Object.assign(new Error('未绑定的曲库入口'), {status: 404, code: 'slot_not_found'});
    if (row.slots[slot] !== current.provider) throw conflict();
    const original = Buffer.from(disk);
    const next = rows.map((i) => (i.client === client ? {...i, slots: {...i.slots, [slot]: provider}} : i));
    const payload = Buffer.from(JSON.stringify(next, null, 2) + '\n');
    let againDisk;
    try { againDisk = await fs.promises.readFile(file); } catch { throw conflict(); }
    if (digest(againDisk) !== publishedBaseline.hash) throw conflict();
    await replaceFile(payload);
    try { await enqueue(); } catch (e) { await rollbackIfUnchanged(payload, original); throw e; }
    const pub = snapshot.get(client, slot);
    if (provider === null) {
      if (pub) { await rollbackIfUnchanged(payload, original); throw conflict(); }
      return {slot, bound: false};
    }
    if (!pub || pub.provider !== provider) { await rollbackIfUnchanged(payload, original); throw conflict(); }
    return {slot, bound: true, bindingId: pub.bindingId, bindingRevision: pub.bindingRevision};
  }

  async function upsertClientSlotsExclusive({client, slots, expectedRevision}) {
    if (closed) throw Object.assign(new Error('绑定存储已关闭'), {status: 503, code: 'upstream_error'});
    if (!profiles.has(client) || !slots || typeof slots !== 'object' || Array.isArray(slots)) {
      throw Object.assign(new Error('槽位目标无效'), {status: 422, code: 'BAD_PROVIDER'});
    }
    const entries = Object.entries(slots);
    if (!entries.length) throw Object.assign(new Error('缺少要保存的槽位'), {status: 422, code: 'BAD_PROVIDER'});
    for (const [slot, provider] of entries) {
      if (!SLOT_NAME.test(slot) || !(provider === null || (typeof provider === 'string' && PLUGIN_NAME.test(provider)))) {
        throw Object.assign(new Error('槽位目标无效'), {status: 422, code: 'BAD_PROVIDER'});
      }
    }
    if (Number.isInteger(expectedRevision) && snapshot.revision !== expectedRevision) {
      throw Object.assign(new Error('设置已更新，请刷新后重试'), {status: 409, code: 'REVISION_MISMATCH'});
    }
    let original = null, rows = [];
    try { original = await fs.promises.readFile(file); rows = readBindings(file); }
    catch (e) { if (e.code !== 'ENOENT') throw conflict(); }
    const existing = rows.find((i) => i.client === client);
    const mergedSlots = {...(existing ? existing.slots : {}), ...slots};
    const next = existing ? rows.map((i) => (i.client === client ? {...i, slots: mergedSlots} : i)) : [...rows, {client, slots: mergedSlots}];
    const payload = Buffer.from(JSON.stringify(next, null, 2) + '\n');
    await replaceFile(payload);
    const rollback = async () => {
      if (original) await rollbackIfUnchanged(payload, original);
      else { await fs.promises.rm(file, {force: true}).catch(() => {}); try { await enqueue(); } catch {} }
    };
    try { await enqueue(); } catch (e) { await rollback(); throw e; }
    for (const [slot, provider] of entries) {
      const pub = snapshot.get(client, slot);
      if (provider === null) {
        if (pub) { await rollback(); throw Object.assign(new Error(lastError?.message || '解除绑定未生效'), {status: 422, code: 'APPLY_FAILED'}); }
      } else if (!pub || pub.provider !== provider) {
        await rollback();
        throw Object.assign(new Error(lastError?.message || '插件加载失败，已还原原绑定'), {status: 422, code: lastError?.code || 'APPLY_FAILED'});
      }
    }
    return {revision: snapshot.revision, client, slots: mergedSlots};
  }

  return {
    get closed() { return closed; },
    current: () => snapshot,
    unloaded: () => unloaded,
    reload: () => enqueue(),
    watch: () => arm(),
    subscribe: (fn) => (subscribers.add(fn), () => subscribers.delete(fn)),
    writeSlot: (detail) => serialize(() => writeSlotExclusive(detail)),
    upsertClientSlots: (detail) => serialize(() => upsertClientSlotsExclusive(detail)),
    upsertSlot: ({client, slot, provider, expectedRevision}) => serialize(async () => {
      const res = await upsertClientSlotsExclusive({client, slots: {[slot]: provider}, expectedRevision});
      const pub = snapshot.get(client, slot);
      return provider === null
        ? {revision: res.revision, slot, bound: false}
        : {revision: res.revision, slot, bound: true, bindingId: pub.bindingId, bindingRevision: pub.bindingRevision};
    }),
    close() {
      closed = true; again = false;
      if (timer) { clearTimeout(timer); timer = null; }
      if (watcher) { watcher.close(); watcher = null; }
    },
  };
}

module.exports = {readBindings, validateBindings, createBindingStore, resolveBindingPaths};
