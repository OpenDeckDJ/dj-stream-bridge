'use strict';

const {randomBytes} = require('node:crypto');

const LOGIN_TIMEOUT_MS = 180000;
const makeErr = (msg, status, code) => Object.assign(new Error(msg), {status, code});
const staleError = () => makeErr('曲库绑定已变化', 404, 'stale_binding');
const cancelledError = () => makeErr('登录已取消', 401, 'login_required');
const timeoutError = () => makeErr('登录初始化超时', 502, 'upstream_error');
const accountConflict = () => makeErr('当前账号已变化', 409, 'account_conflict');

const identityOf = (a) => (a && typeof a === 'object' ? (a.uid == null ? '' : String(a.uid)) + '\0' + (typeof a.cookie === 'string' ? a.cookie : '') : '');
function usableRevision(value, account) {
  if (typeof value !== 'string' || !/^a1\.[A-Za-z0-9_-]{4,80}$/.test(value)) return null;
  const uid = account?.uid != null ? String(account.uid) : '';
  const cookie = typeof account?.cookie === 'string' ? account.cookie : '';
  return (uid.length >= 4 && value.slice(3).includes(uid)) || (cookie.length >= 4 && value.slice(3).includes(cookie)) ? null : value;
}

function createLoginFlowCoordinator({loginTimeoutMs = LOGIN_TIMEOUT_MS, now = Date.now, onAccountReplaced} = {}) {
  const timeoutMs = loginTimeoutMs > 0 ? loginTimeoutMs : LOGIN_TIMEOUT_MS;
  const tasks = new Map(), accounts = new Map(), retired = new Map();
  let closed = false;

  const participantKey = (client, slot) => client + '\0' + slot;
  const rejectBucket = (bucket, error) => { for (const cancel of [...bucket.cancels]) cancel(error); bucket.cancels.clear(); };
  const isRetired = (name, rev) => Boolean(rev && retired.get(name)?.has(rev));

  function finish(task, error) {
    if (!task || task.finished) return;
    task.finished = true; task.aborted = true;
    if (tasks.get(task.providerName) === task) tasks.delete(task.providerName);
    if (task.timer) { clearTimeout(task.timer); task.timer = null; }
    for (const bucket of [...task.participants.values()]) rejectBucket(bucket, error || cancelledError());
    task.participants.clear();
    if (!task.abortController.signal.aborted) task.abortController.abort();
  }

  function removeParticipant(task, key, error) {
    const bucket = task.participants.get(key);
    if (!bucket) return;
    task.participants.delete(key);
    rejectBucket(bucket, error || staleError());
    if (task.participants.size === 0) finish(task, error || staleError());
  }

  function createTask(providerName, start) {
    const abortController = new AbortController(), token = Symbol('login');
    const task = {providerName, expiresAt: now() + timeoutMs, participants: new Map(), abortController, finished: false, aborted: false, timer: null, token, ready: null};
    task.ready = Promise.resolve().then(() => start(task.expiresAt, abortController.signal))
      .then((res) => { if (task.token !== token || task.aborted) throw cancelledError(); return res; })
      .catch((err) => { finish(task, err); throw err; });
    task.ready.catch(() => {});
    task.timer = setTimeout(() => finish(task, timeoutError()), timeoutMs);
    task.timer.unref?.();
    tasks.set(providerName, task);
    return task;
  }

  function acquire({client, slot, providerName, bindingId, bindingRevision, start}) {
    if (closed) return Promise.reject(cancelledError());
    const revision = Number.isInteger(bindingRevision) ? bindingRevision : 1;
    let task = tasks.get(providerName);
    if (!task || task.finished || task.aborted || task.expiresAt <= now()) {
      if (task) finish(task, task.expiresAt <= now() ? timeoutError() : cancelledError());
      task = createTask(providerName, start);
    }
    const key = participantKey(client, slot);
    let bucket = task.participants.get(key);
    if (bucket && (bucket.bindingId !== bindingId || bucket.bindingRevision !== revision)) {
      rejectBucket(bucket, staleError()); task.participants.delete(key); bucket = null;
    }
    if (!bucket) task.participants.set(key, (bucket = {client, slot, bindingId, bindingRevision: revision, cancels: new Set()}));
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => { if (!settled) { settled = true; bucket.cancels.delete(cancel); fn(arg); } };
      const cancel = (err) => done(reject, err || staleError());
      bucket.cancels.add(cancel);
      task.ready.then(
        (res) => (!task.participants.has(key) || task.aborted ? cancel(staleError()) : done(resolve, res)),
        (err) => done(reject, err),
      );
    });
  }

  const cancelProvider = (name, error) => finish(tasks.get(name), error || cancelledError());
  const releaseProvider = (name) => finish(tasks.get(name), cancelledError());
  function replaceAccount(name) {
    cancelProvider(name, accountConflict());
    try { onAccountReplaced?.(name); } catch {}
  }

  function dropMismatch(client, slot, bindingId) {
    const key = participantKey(client, slot);
    for (const task of [...tasks.values()]) {
      const bucket = task.participants.get(key);
      if (bucket && bucket.bindingId !== bindingId) removeParticipant(task, key, staleError());
    }
  }

  function onSnapshot(snapshot) {
    if (typeof snapshot?.get !== 'function') return;
    for (const task of [...tasks.values()]) {
      for (const [key, b] of [...task.participants.entries()]) {
        const item = snapshot.get(b.client, b.slot);
        const valid = item && item.bindingId === b.bindingId && (!item.provider || item.provider === task.providerName)
          && (!Number.isInteger(item.bindingRevision) || item.bindingRevision === b.bindingRevision);
        if (!valid) removeParticipant(task, key, staleError());
      }
    }
  }

  function observeAccount(name, context) {
    if (context?.authenticated !== true) return null;
    const account = context.account && typeof context.account === 'object' ? context.account : {};
    const explicit = usableRevision(context.accountRevision, account) || usableRevision(account.accountRevision, account);
    if (explicit && isRetired(name, explicit)) return null;
    const identity = identityOf(account);
    if (isRetired(name, accounts.get(name)?.revision)) accounts.delete(name);
    const current = accounts.get(name);
    if (current?.identity === identity && current.revision && (!explicit || explicit === current.revision)) return current.revision;
    const revision = explicit || ('a1.' + randomBytes(6).toString('hex'));
    if (isRetired(name, revision)) return null;
    if (current?.revision && (current.identity !== identity || current.revision !== revision)) replaceAccount(name);
    accounts.set(name, {identity, revision});
    return revision;
  }

  function currentAccount(name) {
    const row = accounts.get(name);
    return row && !isRetired(name, row.revision) ? row.revision : null;
  }

  function forgetAccount(name, revision) {
    const row = accounts.get(name), target = revision || row?.revision;
    if (target) {
      if (!retired.has(name)) retired.set(name, new Set());
      retired.get(name).add(target);
    }
    if (!revision || !row || row.revision === revision) accounts.delete(name);
  }

  function close() {
    closed = true;
    for (const task of [...tasks.values()]) finish(task, cancelledError());
    accounts.clear();
  }

  return {acquire, cancelProvider, releaseProvider, replaceAccount, dropMismatch, onSnapshot, observeAccount, currentAccount, forgetAccount, isRetired, close, timeoutMs};
}

module.exports = {createLoginFlowCoordinator, LOGIN_TIMEOUT_MS};
