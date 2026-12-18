'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const KINDS = new Set(['hosts', 'ca', 'plugin', 'service', 'network', 'proxyBackup']);
const SCOPES = new Set(['session', 'installation']);
const OWNERSHIP = new Set(['created', 'modified', 'preexisting']);
const MODES = new Set(['native', 'managed', 'extension', 'unsupported']);
const OPEN_STATES = new Set(['planned', 'applying', 'active', 'restoring', 'recovery_required']);
const SENSITIVE_KEY = /cookie|token|password|secret|authorization|credential|private.?key|set-cookie/i;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const canonical = (v) => (v === null || typeof v !== 'object' ? JSON.stringify(v)
  : Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
    : '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}');
const same = (a, b) => canonical(a) === canonical(b);
const emptyReport = () => ({restored: [], unchanged: [], conflicts: [], failed: [], remaining: []});
const missingResource = (cur, res) => cur == null || (cur.exists === false && res.ownership === 'created');

function assertNoSecrets(value) {
  if (typeof value === 'string') {
    if (value.includes('-----BEGIN ') && value.includes('PRIVATE KEY')) throw Object.assign(new Error('回执不能保存机密'), {code: 'SECRET_REJECTED'});
    return;
  }
  if (Array.isArray(value)) { for (const item of value) assertNoSecrets(item); return; }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key)) throw Object.assign(new Error('回执不能保存机密'), {code: 'SECRET_REJECTED'});
    assertNoSecrets(item);
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function loadInstallationId(stateDir) {
  const file = path.join(stateDir, 'installation.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof parsed?.installationId === 'string') return parsed.installationId;
  } catch {}
  const installationId = randomUUID();
  fs.writeFileSync(file, JSON.stringify({schemaVersion: 1, installationId}), {mode: 0o600});
  return installationId;
}

function mergeReport(target, extra) {
  for (const key of Object.keys(target)) if (Array.isArray(extra[key])) target[key].push(...extra[key]);
}

function createRecoveryEngine({stateDir, handlers = {}, pid = process.pid, startedAt = new Date().toISOString(), isAlive = pidAlive, mode = 'native'} = {}) {
  if (!stateDir) throw new Error('缺少 stateDir');
  if (!MODES.has(mode)) throw new Error('未知集成模式');
  fs.mkdirSync(stateDir, {recursive: true, mode: 0o700});
  const dir = path.join(stateDir, 'receipts');
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const installationId = loadInstallationId(stateDir);
  let chain = Promise.resolve(), sessionReceipt = null;

  function register(kind, handler) {
    if (!KINDS.has(kind) || !handler) throw new Error('未知资源类型');
    handlers[kind] = handler;
  }

  async function withLock(fn) {
    const lockFile = path.join(stateDir, 'recovery.lock');
    for (let i = 0; i < 40; i += 1) {
      let fd;
      try { fd = fs.openSync(lockFile, 'wx', 0o600); }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let owner = 0;
        try { owner = Number(fs.readFileSync(lockFile, 'utf8')); } catch {}
        if (!isAlive(owner)) fs.rmSync(lockFile, {force: true});
        else await delay(25);
        continue;
      }
      fs.writeFileSync(fd, String(pid));
      fs.closeSync(fd);
      try { return await fn(); } finally { fs.rmSync(lockFile, {force: true}); }
    }
    throw Object.assign(new Error('恢复操作正在进行'), {status: 409, code: 'LOCK_HELD'});
  }

  const enqueue = (fn) => { const run = chain.then(() => withLock(fn)); chain = run.then(() => {}, () => {}); return run; };

  async function writeAtomic(file, data) {
    const tmp = file + '.tmp', handle = await fsp.open(tmp, 'w', 0o600);
    try { await handle.writeFile(JSON.stringify(data)); await handle.sync(); }
    catch (e) { await handle.close().catch(() => {}); await fsp.rm(tmp, {force: true}).catch(() => {}); throw e; }
    await handle.close();
    await fsp.rename(tmp, file);
    const parent = await fsp.open(path.dirname(file), 'r');
    try { await parent.sync(); } catch {} finally { await parent.close(); }
  }

  function readFile(file) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    try { const r = JSON.parse(raw); r.file = file; return r; }
    catch { return {schemaVersion: 0, state: 'recovery_required', resources: [], file, corrupt: true}; }
  }

  const listReceipts = () => fs.readdirSync(dir).filter((n) => n.endsWith('.json'))
    .map((n) => readFile(path.join(dir, n))).filter(Boolean)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const view = (r) => { if (!r) return null; const c = {...r, resources: r.resources.map((i) => ({...i}))}; delete c.file; delete c.corrupt; return c; };

  async function persist(receipt) {
    assertNoSecrets(receipt);
    receipt.updatedAt = new Date().toISOString();
    receipt.revision = (receipt.revision || 0) + 1;
    const file = receipt.file || path.join(dir, receipt.sessionId + '.json');
    const copy = {...receipt};
    delete copy.file; delete copy.corrupt;
    await writeAtomic(file, copy);
    receipt.file = file;
    return receipt;
  }

  function rollup(receipt) {
    const states = receipt.resources.map((i) => i.state);
    if (states.some((s) => s === 'failed' || s === 'conflict')) return 'recovery_required';
    if (states.every((s) => s === 'restored' || s === 'unchanged')) return 'restored';
    return states.some((s) => ['applied', 'applying', 'planned', 'restoring'].includes(s)) ? 'active' : 'recovery_required';
  }

  async function restoreReceipt(receipt, options = {}) {
    const report = emptyReport();
    if (!receipt || receipt.corrupt || receipt.schemaVersion !== 1) {
      report.failed.push(receipt?.sessionId || 'corrupt');
      if (receipt && !receipt.corrupt) { receipt.state = 'recovery_required'; await persist(receipt); }
      return report;
    }
    receipt.state = 'restoring';
    await persist(receipt);
    const mark = async (res, state, bucket, errorCode) => {
      res.state = state;
      if (errorCode) res.errorCode = errorCode;
      report[bucket].push(res.operationId);
      await persist(receipt);
    };
    for (const resource of [...receipt.resources].sort((a, b) => b.sequence - a.sequence)) {
      const incomplete = ['planned', 'applying', 'restoring'].includes(resource.state);
      if ((options.scope && resource.scope !== options.scope)
          || (options.kinds && !options.kinds.includes(resource.kind))
          || (options.orphan && resource.scope !== 'session' && !incomplete)) {
        report.remaining.push(resource.operationId);
        continue;
      }
      if (resource.state === 'restored' || resource.state === 'unchanged') {
        report[resource.state].push(resource.operationId);
        continue;
      }
      const handler = handlers[resource.kind];
      if (!handler || typeof handler.read !== 'function' || typeof handler.restore !== 'function') {
        await mark(resource, 'failed', 'failed', 'HANDLER_MISSING');
        continue;
      }
      let current;
      try { current = await handler.read(resource); }
      catch (e) {
        if (e.code === 'ENOENT' || e.missing) current = {exists: false};
        else { await mark(resource, 'failed', 'failed', e.code || 'READ_FAILED'); continue; }
      }
      if (missingResource(current, resource)) { await mark(resource, 'restored', 'restored'); continue; }
      if (same(current, resource.before)) {
        const st = resource.ownership === 'preexisting' ? 'unchanged' : 'restored';
        await mark(resource, st, st);
        continue;
      }
      if (resource.ownership === 'preexisting' || !same(current, resource.expected)) {
        await mark(resource, 'conflict', 'conflicts', 'CONFLICT');
        continue;
      }
      resource.state = 'restoring';
      await persist(receipt);
      try {
        await handler.restore(resource);
        const after = await handler.read(resource);
        if (missingResource(after, resource) || same(after, resource.before)) await mark(resource, 'restored', 'restored');
        else await mark(resource, 'failed', 'failed', 'RESTORE_MISMATCH');
      } catch (e) { await mark(resource, 'failed', 'failed', e.code || 'RESTORE_FAILED'); }
    }
    receipt.state = rollup(receipt);
    await persist(receipt);
    return report;
  }

  function foreignOwner() {
    for (const r of listReceipts()) {
      if (!r.owner || r.corrupt || !OPEN_STATES.has(r.state) || r.owner.pid === pid) continue;
      if (isAlive(r.owner.pid)) return {ok: false, status: 409, code: 'INSTANCE_ACTIVE', message: '已有本机实例正在运行，未改动它的系统设置'};
    }
    return null;
  }

  async function applyLocked(spec, applyFn) {
    if (!spec || typeof spec !== 'object' || !KINDS.has(spec.kind) || !SCOPES.has(spec.scope) || !OWNERSHIP.has(spec.ownership) || typeof spec.resourceId !== 'string' || !spec.resourceId) {
      throw new Error('资源描述无效');
    }
    if (typeof applyFn !== 'function') throw new Error('缺少应用函数');
    assertNoSecrets(spec.before); assertNoSecrets(spec.expected);
    const blocked = foreignOwner();
    if (blocked) return blocked;
    if (!sessionReceipt) {
      const now = new Date().toISOString();
      sessionReceipt = {schemaVersion: 1, installationId, sessionId: randomUUID(), revision: 0, state: 'planned', createdAt: now, updatedAt: now, owner: {pid, startedAt, bootId: startedAt}, mode, resources: []};
    }
    const resource = {
      operationId: spec.operationId || randomUUID(), sequence: sessionReceipt.resources.length + 1,
      kind: spec.kind, scope: spec.scope, ownership: spec.ownership, state: 'planned',
      resourceId: spec.resourceId, before: spec.before ?? null, expected: spec.expected ?? null,
      backupPath: spec.backupPath || null, errorCode: null,
    };
    sessionReceipt.resources.push(resource);
    sessionReceipt.state = 'planned';
    await persist(sessionReceipt);
    resource.state = 'applying';
    sessionReceipt.state = 'applying';
    await persist(sessionReceipt);
    try {
      const produced = await applyFn(resource);
      if (produced && Object.hasOwn(produced, 'expected')) { assertNoSecrets(produced.expected); resource.expected = produced.expected; }
      const handler = handlers[spec.kind];
      const actual = typeof handler?.read === 'function' ? await handler.read(resource) : resource.expected;
      if (!same(actual, resource.expected)) {
        resource.state = 'failed'; resource.errorCode = 'VERIFY_FAILED'; sessionReceipt.state = 'recovery_required';
      } else {
        resource.state = 'applied'; sessionReceipt.state = 'active';
      }
    } catch (e) {
      resource.state = 'failed'; resource.errorCode = e.code || 'APPLY_FAILED'; sessionReceipt.state = 'recovery_required';
      await persist(sessionReceipt);
      throw e;
    }
    await persist(sessionReceipt);
    return {ok: resource.state === 'applied', receipt: view(sessionReceipt), resource: {...resource}};
  }

  return {
    register,
    apply: (spec, applyFn) => enqueue(() => applyLocked(spec, applyFn)),
    restore: (receipt, options) => enqueue(async () => {
      const target = receipt ? (receipt.file ? receipt : (receipt.sessionId ? listReceipts().find((i) => i.sessionId === receipt.sessionId) || null : null)) : null;
      const report = emptyReport();
      for (const item of receipt ? [target] : listReceipts()) if (item) mergeReport(report, await restoreReceipt(item, options || {}));
      return report;
    }),
    recoverOrphans: () => enqueue(async () => {
      const blocked = foreignOwner();
      if (blocked) return blocked;
      const recovered = [], report = emptyReport();
      for (const r of listReceipts()) {
        if (r.state === 'restored' || r.owner?.pid === pid) continue;
        mergeReport(report, await restoreReceipt(r, {orphan: true}));
        recovered.push(r.sessionId || r.file);
      }
      return {ok: report.failed.length === 0, recovered, report};
    }),
    uninstall: ({removeUserData = false} = {}) => enqueue(async () => {
      const report = emptyReport();
      for (const r of listReceipts()) {
        if (r.state === 'restored') continue;
        mergeReport(report, await restoreReceipt(r, {scope: 'session'}));
        mergeReport(report, await restoreReceipt(r, {scope: 'installation'}));
      }
      if (removeUserData) await fsp.rm(path.join(stateDir, 'userdata'), {recursive: true, force: true});
      return {ok: report.failed.length === 0 && report.conflicts.length === 0, report};
    }),
    receipts: () => listReceipts().map(view),
    current: () => view(sessionReceipt),
  };
}

module.exports = {createRecoveryEngine};
