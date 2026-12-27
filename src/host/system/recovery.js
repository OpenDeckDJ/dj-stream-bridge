'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');

const KINDS = new Set(['hosts', 'ca', 'plugin', 'service', 'network', 'proxyBackup']);
const SCOPES = new Set(['session', 'installation']);
const OWNERSHIP = new Set(['created', 'modified', 'preexisting']);
const MODES = new Set(['native', 'managed', 'extension', 'unsupported']);
const OPEN_STATES = new Set(['planned', 'applying', 'active', 'restoring', 'recovery_required']);
const IN_FLIGHT_STATES = new Set(['planned', 'applying', 'restoring']);
const TERMINAL_STATES = new Set(['restored', 'unchanged']);
const SENSITIVE_KEY = /cookie|token|password|secret|authorization|credential|private.?key|set-cookie/i;
const START_TIME_TOLERANCE_MS = 120_000;
const BOOT_TIME_TOLERANCE_MS = 120_000;
const LEGACY_CMD_HINTS = ['cli.js', 'dj-streaming-bridge', 'dj streaming bridge', 'dj music bridge', 'dj-stream-bridge'];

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

function normalizeExecName(name) {
  return path.basename(String(name || '').trim().replace(/^["']|["']$/g, ''))
    .toLowerCase()
    .replace(/\.exe$/i, '');
}

function defaultKillProbe(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'dead';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (e) {
    return e && e.code === 'EPERM' ? 'eperm' : 'dead';
  }
}

function defaultGetBootTimeMs() {
  const up = os.uptime();
  return Number.isFinite(up) ? Math.round(Date.now() - up * 1000) : null;
}

function parsePsCommLine(line) {
  const text = String(line || '').trim();
  if (!text) return null;
  const match = text.match(/^([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/);
  if (!match) return null;
  const parsedMs = Date.parse(match[1] + ' UTC');
  const comm = match[2].trim();
  return {
    name: path.basename(comm.replace(/^["']|["']$/g, '')),
    startedAtMs: Number.isFinite(parsedMs) ? parsedMs : null,
  };
}

function parseTasklistCsv(output, pid) {
  const lines = String(output || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const match = line.match(/^"([^"]+)","(\d+)"/);
    if (match && Number(match[2]) === pid) {
      return {exists: true, name: match[1], cmd: '', startedAtMs: null};
    }
  }
  return lines.length > 0 ? {exists: false} : null;
}

function inspectWindowsProcess(pid) {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const psExe = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const psScript = [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$r = $null',
    'try {',
    `  $s = [wmisearcher]"SELECT Name,CommandLine,CreationDate FROM Win32_Process WHERE ProcessId=${pid}"`,
    '  foreach ($p in $s.Get()) {',
    '    $ms = $null',
    '    if ($null -ne $p["CreationDate"]) {',
    '      $dt = [Management.ManagementDateTimeConverter]::ToDateTime([string]$p["CreationDate"])',
    '      $ms = ([DateTimeOffset]$dt).ToUnixTimeMilliseconds()',
    '    }',
    '    $r = @{ exists = $true; name = [string]$p["Name"]; cmd = [string]$p["CommandLine"]; startedAtMs = $ms }',
    '    break',
    '  }',
    '  if ($null -eq $r) { $r = @{ exists = $false } }',
    '} catch {',
    `  $p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue | Select-Object -First 1`,
    '  if ($null -eq $p) { $r = @{ exists = $false } }',
    '  else {',
    '    $ms = $null',
    '    if ($null -ne $p.CreationDate) { $ms = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }',
    '    $r = @{ exists = $true; name = [string]$p.Name; cmd = [string]$p.CommandLine; startedAtMs = $ms }',
    '  }',
    '}',
    '$r | ConvertTo-Json -Compress',
  ].join('\n');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  try {
    const stdout = execFileSync(
      fs.existsSync(psExe) ? psExe : 'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {encoding: 'utf8', timeout: 12000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']},
    ).trim();
    if (stdout) {
      const parsed = JSON.parse(stdout);
      if (parsed && typeof parsed.exists === 'boolean') {
        if (!parsed.exists) return {exists: false};
        return {
          exists: true,
          name: String(parsed.name || ''),
          cmd: String(parsed.cmd || ''),
          startedAtMs: typeof parsed.startedAtMs === 'number' && Number.isFinite(parsed.startedAtMs) ? parsed.startedAtMs : null,
        };
      }
    }
  } catch {}

  const tasklistExe = path.join(systemRoot, 'System32', 'tasklist.exe');
  try {
    const stdout = execFileSync(
      fs.existsSync(tasklistExe) ? tasklistExe : 'tasklist.exe',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      {encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']},
    );
    return parseTasklistCsv(stdout, pid);
  } catch {
    return null;
  }
}

function inspectPosixProcess(pid) {
  const env = {...process.env, LC_ALL: 'C', TZ: 'UTC'};
  let commOut;
  try {
    commOut = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'lstart=,comm='], {
      encoding: 'utf8', timeout: 2000, env, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (e) {
    const stderr = String(e?.stderr || '').trim();
    const stdout = String(e?.stdout || '').trim();
    if (e?.status === 1 && !stdout && !stderr) return {exists: false};
    return null;
  }
  if (!commOut) return {exists: false};
  const parsed = parsePsCommLine(commOut.split(/\r?\n/)[0]);
  if (!parsed) return null;
  let cmd = '';
  try {
    cmd = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'args='], {
      encoding: 'utf8', timeout: 2000, env, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().split(/\r?\n/)[0] || '';
  } catch {}
  return {exists: true, name: parsed.name, cmd, startedAtMs: parsed.startedAtMs};
}

function inspectLiveProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return {exists: false};
  return process.platform === 'win32' ? inspectWindowsProcess(pid) : inspectPosixProcess(pid);
}

function defaultIsOwnerAlive(owner, {
  inspectProcess = inspectLiveProcess,
  getBootTimeMs = defaultGetBootTimeMs,
  killProbe = defaultKillProbe,
} = {}) {
  if (!owner || owner.released === true) return false;
  const targetPid = Number(owner.pid);
  if (!Number.isInteger(targetPid) || targetPid <= 0) return false;

  const probe = killProbe(targetPid);
  if (probe === 'dead') return false;

  const ownerRefMs = Date.parse(owner.processStartedAt || owner.startedAt || '');
  let info = null;
  try {
    info = inspectProcess(targetPid);
  } catch {
    info = null;
  }

  if (info && info.exists === false) return false;

  if (info && info.exists === true) {
    const expectedExec = normalizeExecName(owner.execName || 'node');
    const actualExec = normalizeExecName(info.name);
    if (expectedExec && (!actualExec || actualExec !== expectedExec)) return false;

    const cmdLower = String(info.cmd || '').toLowerCase();
    if (cmdLower) {
      if (typeof owner.scriptHint === 'string') {
        if (owner.scriptHint && !cmdLower.includes(owner.scriptHint.toLowerCase())) return false;
      } else if (!LEGACY_CMD_HINTS.some((hint) => cmdLower.includes(hint))) {
        return false;
      }
    }

    if (typeof info.startedAtMs === 'number' && Number.isFinite(info.startedAtMs) && Number.isFinite(ownerRefMs)) {
      return Math.abs(info.startedAtMs - ownerRefMs) <= START_TIME_TOLERANCE_MS;
    }

    const currentBootMs = getBootTimeMs();
    if (Number.isFinite(ownerRefMs) && Number.isFinite(currentBootMs) && ownerRefMs < currentBootMs - BOOT_TIME_TOLERANCE_MS) {
      return false;
    }
    return true;
  }

  const currentBootMs = getBootTimeMs();
  if (Number.isFinite(ownerRefMs) && Number.isFinite(currentBootMs) && ownerRefMs < currentBootMs - BOOT_TIME_TOLERANCE_MS) {
    return false;
  }
  if (probe === 'eperm') return false;
  return true;
}

function hasActiveSessionWork(receipt) {
  if (!receipt || receipt.corrupt || !OPEN_STATES.has(receipt.state)) return false;
  const resources = Array.isArray(receipt.resources) ? receipt.resources : [];
  if (!resources.length) return IN_FLIGHT_STATES.has(receipt.state);
  return resources.some((res) => {
    if (!res) return false;
    if (IN_FLIGHT_STATES.has(res.state)) return true;
    return res.scope === 'session' && !TERMINAL_STATES.has(res.state);
  });
}

function shouldSkipResource(resource, options) {
  const incomplete = IN_FLIGHT_STATES.has(resource.state);
  return Boolean(
    (options.scope && resource.scope !== options.scope)
    || (options.kinds && !options.kinds.includes(resource.kind))
    || (options.orphan && resource.scope !== 'session' && !incomplete),
  );
}

function parseLockOwner(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
    return null;
  }
  const pid = Number(text);
  return Number.isInteger(pid) && pid > 0 ? {pid} : null;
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

function createRecoveryEngine({
  stateDir,
  handlers = {},
  pid = process.pid,
  startedAt,
  processStartedAt,
  isAlive,
  inspectProcess = inspectLiveProcess,
  getBootTimeMs = defaultGetBootTimeMs,
  killProbe = defaultKillProbe,
  mode = 'native',
} = {}) {
  if (!stateDir) throw new Error('缺少 stateDir');
  if (!MODES.has(mode)) throw new Error('未知集成模式');
  fs.mkdirSync(stateDir, {recursive: true, mode: 0o700});
  const dir = path.join(stateDir, 'receipts');
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const installationId = loadInstallationId(stateDir);
  const actualStartedAt = startedAt || new Date().toISOString();
  const actualProcessStartedAt = processStartedAt || (startedAt
    ? startedAt
    : new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString());
  const hasCustomIsAlive = typeof isAlive === 'function';
  let chain = Promise.resolve(), sessionReceipt = null;

  function makeOwner() {
    return {
      pid,
      startedAt: actualStartedAt,
      processStartedAt: actualProcessStartedAt,
      bootTimeMs: getBootTimeMs(),
      execName: path.basename(process.execPath || 'node'),
      scriptHint: path.basename(process.argv[1] || ''),
      bootId: actualStartedAt,
      released: false,
    };
  }

  function checkOwnerAlive(owner) {
    if (!owner || owner.released === true) return false;
    const targetPid = Number(owner.pid);
    if (!Number.isInteger(targetPid) || targetPid <= 0) return false;
    if (hasCustomIsAlive) return Boolean(isAlive(targetPid, owner));
    return defaultIsOwnerAlive(owner, {inspectProcess, getBootTimeMs, killProbe});
  }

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
        let raw = '';
        let emptyAgeMs = 0;
        try {
          raw = fs.readFileSync(lockFile, 'utf8');
          if (!raw.trim()) emptyAgeMs = Date.now() - fs.statSync(lockFile).mtimeMs;
        } catch {}
        const lockOwner = parseLockOwner(raw);
        if (!lockOwner) {
          if (raw.trim() || emptyAgeMs > 500 || i >= 10) fs.rmSync(lockFile, {force: true});
          else await delay(25);
        } else if (!checkOwnerAlive(lockOwner)) {
          fs.rmSync(lockFile, {force: true});
        } else {
          await delay(25);
        }
        continue;
      }
      fs.writeFileSync(fd, JSON.stringify(makeOwner()));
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

  function syncCurrentReceipt(receipt) {
    if (sessionReceipt && receipt && receipt.sessionId === sessionReceipt.sessionId) {
      sessionReceipt = receipt;
    }
  }

  async function restoreReceipt(receipt, options = {}) {
    const report = emptyReport();
    if (!receipt || receipt.corrupt || receipt.schemaVersion !== 1) {
      report.failed.push(receipt?.sessionId || 'corrupt');
      if (receipt && !receipt.corrupt) { receipt.state = 'recovery_required'; await persist(receipt); syncCurrentReceipt(receipt); }
      return report;
    }
    const ordered = [...receipt.resources].sort((a, b) => b.sequence - a.sequence);
    const hasWork = ordered.some((resource) => !shouldSkipResource(resource, options) && !TERMINAL_STATES.has(resource.state));
    if (!hasWork) {
      for (const resource of ordered) {
        if (shouldSkipResource(resource, options)) report.remaining.push(resource.operationId);
        else report[resource.state].push(resource.operationId);
      }
      if ((options.orphan || !hasActiveSessionWork(receipt)) && receipt.owner && !receipt.owner.released) {
        receipt.owner = {...receipt.owner, released: true, releasedAt: new Date().toISOString()};
        await persist(receipt);
        syncCurrentReceipt(receipt);
      }
      return report;
    }
    receipt.state = 'restoring';
    await persist(receipt);
    syncCurrentReceipt(receipt);
    const mark = async (res, state, bucket, errorCode) => {
      res.state = state;
      if (errorCode) res.errorCode = errorCode;
      report[bucket].push(res.operationId);
      await persist(receipt);
      syncCurrentReceipt(receipt);
    };
    for (const resource of ordered) {
      if (shouldSkipResource(resource, options)) {
        report.remaining.push(resource.operationId);
        continue;
      }
      if (TERMINAL_STATES.has(resource.state)) {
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
      syncCurrentReceipt(receipt);
      try {
        await handler.restore(resource);
        const after = await handler.read(resource);
        if (missingResource(after, resource) || same(after, resource.before)) await mark(resource, 'restored', 'restored');
        else await mark(resource, 'failed', 'failed', 'RESTORE_MISMATCH');
      } catch (e) { await mark(resource, 'failed', 'failed', e.code || 'RESTORE_FAILED'); }
    }
    receipt.state = rollup(receipt);
    if ((options.orphan || !hasActiveSessionWork(receipt)) && receipt.owner && !receipt.owner.released) {
      receipt.owner = {...receipt.owner, released: true, releasedAt: new Date().toISOString()};
    }
    await persist(receipt);
    syncCurrentReceipt(receipt);
    return report;
  }

  function foreignOwner() {
    for (const r of listReceipts()) {
      if (!r.owner || r.corrupt || !OPEN_STATES.has(r.state) || r.owner.pid === pid) continue;
      if (!hasActiveSessionWork(r)) continue;
      if (checkOwnerAlive(r.owner)) {
        return {
          ok: false,
          status: 409,
          code: 'INSTANCE_ACTIVE',
          ownerPid: r.owner.pid,
          message: `已有本机实例正在运行（PID ${r.owner.pid}），未改动它的系统设置；请先退出托盘中的旧实例或结束该后台 node 进程后重试`,
        };
      }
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
      sessionReceipt = {schemaVersion: 1, installationId, sessionId: randomUUID(), revision: 0, state: 'planned', createdAt: now, updatedAt: now, owner: makeOwner(), mode, resources: []};
    } else if (sessionReceipt.owner?.released) {
      sessionReceipt.owner = makeOwner();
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
        if (!r.corrupt && r.schemaVersion === 1 && !hasActiveSessionWork(r)) {
          if (r.owner && !r.owner.released) {
            r.owner = {...r.owner, released: true, releasedAt: new Date().toISOString()};
            await persist(r);
          }
          continue;
        }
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

module.exports = {
  createRecoveryEngine,
  hasActiveSessionWork,
  inspectLiveProcess,
  parsePsCommLine,
  parseTasklistCsv,
  defaultIsOwnerAlive,
};
