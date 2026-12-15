'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const expired = 'expired';
const sameSession = (a, b) => Boolean(b && typeof b === 'object' && a.revision === b.revision && a.cookie === b.cookie && a.uid === b.uid);
const accountFile = (storeDir, name) => path.join(storeDir, name + '-account.json');
const validId = (id) => (typeof id === 'string' || Number.isSafeInteger(id)) && /^[1-9]\d*$/.test(id);
const activeState = (s) => Boolean(s && typeof s === 'object' && !markedInactive(s) && typeof s.cookie === 'string' && s.cookie.trim());

function readText(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); }
  catch (e) {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  }
}

function usableAccountRevision(value, account) {
  if (typeof value !== 'string' || !/^a1\.[A-Za-z0-9_-]{4,80}$/.test(value)) return null;
  const uid = account?.uid != null ? String(account.uid) : '';
  const cookie = typeof account?.cookie === 'string' ? account.cookie : '';
  if (uid.length >= 4 && value.slice(3).includes(uid)) return null;
  if (cookie.length >= 4 && value.slice(3).includes(cookie)) return null;
  return value;
}

function markedInactive(state) {
  if (state == null || state === expired || state === 'invalidated' || typeof state !== 'object') return true;
  return state.invalidated === true || state.expired === true || state.status === 'invalidated' || state.status === 'expired';
}

function defaultLabel(entry) {
  if (typeof entry?.label === 'string' && entry.label.trim()) return entry.label.trim();
  if (typeof entry?.nick === 'string' && entry.nick.trim()) return entry.nick.trim();
  return entry?.uid ? '账号 ' + String(entry.uid) : '默认账号';
}

function extractProfiles(raw) {
  if (!raw || typeof raw !== 'object') return {activeId: null, profiles: []};
  if (Array.isArray(raw.profiles)) {
    const profiles = raw.profiles.filter((i) => i && typeof i === 'object' && typeof i.id === 'string' && i.id).map((i) => ({...i}));
    const activeId = typeof raw.activeId === 'string' && profiles.some((p) => p.id === raw.activeId) ? raw.activeId : (profiles[0]?.id || null);
    return {activeId, profiles};
  }
  if (typeof raw.cookie === 'string' && raw.cookie.trim()) {
    const inactive = markedInactive(raw);
    return {
      activeId: 'default',
      profiles: [{
        id: 'default', label: defaultLabel(raw), uid: raw.uid != null ? String(raw.uid) : '',
        nick: typeof raw.nick === 'string' ? raw.nick : '', cookie: raw.cookie,
        status: inactive ? (raw.status === 'invalidated' ? 'invalidated' : 'expired') : (raw.status || 'valid'),
        expired: inactive, verifiedAt: raw.verifiedAt || null, refreshedAt: raw.refreshedAt || null,
        lastCheckReason: raw.lastCheckReason || raw.expiredReason || null,
        revision: raw.revision || null, accountRevision: raw.accountRevision || null, accountTag: raw.accountTag || null,
      }],
    };
  }
  return {activeId: null, profiles: []};
}

function publicProfile(item, activeId) {
  const inactive = markedInactive(item) || !(typeof item.cookie === 'string' && item.cookie.trim());
  return {
    id: item.id, label: defaultLabel(item), uid: item.uid ? String(item.uid) : '', nick: item.nick || '',
    active: item.id === activeId, signedIn: !inactive,
    status: inactive ? (item.status === 'invalidated' ? 'invalidated' : 'expired') : (item.status || 'valid'),
    verifiedAt: item.verifiedAt || null, refreshedAt: item.refreshedAt || null, lastCheckReason: item.lastCheckReason || null,
  };
}

function composeStoreRecord({activeId, profiles, retiredRevision = null}) {
  const list = profiles.map((item) => ({...item}));
  const active = list.find((item) => item.id === activeId) || null;
  if (!activeState(active)) {
    return {
      invalidated: true, expired: true, status: active?.status === 'expired' ? 'expired' : 'invalidated',
      marker: 'expired', retiredRevision: retiredRevision || active?.accountRevision || null,
      activeId: active ? active.id : null, profiles: list,
    };
  }
  const out = {
    cookie: active.cookie, uid: active.uid != null ? String(active.uid) : '', nick: active.nick || '',
    label: defaultLabel(active), status: active.status || 'valid', expired: false,
    verifiedAt: active.verifiedAt || null, refreshedAt: active.refreshedAt || null,
    lastCheckReason: active.lastCheckReason || null, revision: active.revision || randomUUID(),
    activeId: active.id, profiles: list,
  };
  if (active.accountRevision) out.accountRevision = active.accountRevision;
  if (active.accountTag) out.accountTag = active.accountTag;
  return out;
}

function accountStore(dir, {sharedDir, provider = 'default'} = {}) {
  const storeDir = sharedDir || dir;
  const file = accountFile(storeDir, provider);
  const localFile = path.join(dir, provider + '-account.json');
  const validateProvider = (name) => { if (!/^[a-z0-9-]{2,32}$/.test(String(name))) throw new Error('无效的平台名'); };
  const chownIfRoot = (target, mode) => {
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
    try { const owner = fs.statSync(storeDir); fs.chownSync(target, owner.uid, owner.gid); if (mode) fs.chmodSync(target, mode); } catch {}
  };

  function readDefault() {
    const saved = readText(file);
    if (saved !== undefined) return JSON.parse(saved);
    if (sharedDir && dir !== storeDir) {
      const local = readText(localFile);
      if (local !== undefined) return JSON.parse(local);
    }
    return null;
  }

  function snapshot(providerName = provider) {
    if (providerName == null || providerName === provider) return readDefault();
    const saved = readText(accountFile(storeDir, providerName));
    return saved === undefined ? null : JSON.parse(saved);
  }

  function current() {
    const state = snapshot();
    return markedInactive(state) ? null : {uid: state.uid, cookie: state.cookie};
  }

  function withWriter(providerName, action) {
    fs.mkdirSync(storeDir, {recursive: true, mode: 0o700});
    const {DatabaseSync} = require('node:sqlite');
    const lockFile = path.join(storeDir, providerName + '-account.lock.sqlite');
    const lock = new DatabaseSync(lockFile);
    try {
      chownIfRoot(lockFile, 0o600);
      lock.exec('PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE');
      return action();
    } finally { lock.close(); }
  }

  function write(providerName, state) {
    const target = accountFile(storeDir, providerName);
    const temp = path.join(storeDir, randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temp, JSON.stringify(state), {flag: 'wx', mode: 0o600});
      fs.renameSync(temp, target);
      chownIfRoot(target);
    } finally { fs.rmSync(temp, {force: true}); }
  }

  const patchProfiles = (list, id, patch) => list.map((p) => (p.id === id ? {...p, ...patch} : p));

  function upsertInside(providerName, account, {activate = true, forceNew = false} = {}) {
    const prev = snapshot(providerName);
    const {activeId: prevActive, profiles} = extractProfiles(prev);
    if (account === null) {
      if (profiles.length > 1 && prevActive) {
        write(providerName, composeStoreRecord({
          activeId: prevActive,
          profiles: patchProfiles(profiles, prevActive, {expired: true, status: 'invalidated', lastCheckReason: '已手动退出'}),
        }));
      } else write(providerName, null);
      return null;
    }
    const uid = account.uid != null ? String(account.uid) : '';
    const reqId = (typeof account.id === 'string' && account.id) || (typeof account.profileId === 'string' && account.profileId) || null;
    let idx = reqId ? profiles.findIndex((p) => p.id === reqId) : -1;
    if (idx < 0 && !forceNew && uid) idx = profiles.findIndex((p) => p.uid && String(p.uid) === uid);
    if (idx < 0 && !forceNew && !reqId && profiles.length === 1 && !profiles[0].uid) idx = 0;

    const ex = idx >= 0 ? profiles[idx] : null;
    const inactive = markedInactive(account);
    const entry = {
      id: ex ? ex.id : (reqId || ('acc-' + randomUUID().slice(0, 8))),
      label: (typeof account.label === 'string' && account.label.trim()) ? account.label.trim()
        : (ex?.label && ex.label !== '默认账号' ? ex.label : defaultLabel({...ex, ...account, uid})),
      uid: uid || ex?.uid || '',
      nick: (typeof account.nick === 'string' && account.nick) || ex?.nick || '',
      cookie: typeof account.cookie === 'string' ? account.cookie : (ex?.cookie || ''),
      status: inactive ? (account.status || 'expired') : (account.status || 'valid'),
      expired: inactive,
      verifiedAt: account.verifiedAt !== undefined ? account.verifiedAt : (ex?.verifiedAt ?? null),
      refreshedAt: account.refreshedAt !== undefined ? account.refreshedAt : (ex?.refreshedAt ?? null),
      lastCheckReason: account.lastCheckReason !== undefined ? account.lastCheckReason
        : (account.expiredReason !== undefined ? account.expiredReason : (inactive ? (ex?.lastCheckReason || null) : null)),
      revision: randomUUID(),
      accountRevision: account.accountRevision || null,
      accountTag: account.accountTag || null,
    };
    const nextProfiles = ex ? profiles.map((p, i) => (i === idx ? entry : p)) : [...profiles, entry];
    const nextActive = activate || !prevActive ? entry.id : prevActive;
    write(providerName, composeStoreRecord({activeId: nextActive, profiles: nextProfiles}));
    return publicProfile(entry, nextActive);
  }

  function expireIfCurrent(account, providerName = provider) {
    return withWriter(providerName, () => {
      const snap = snapshot(providerName);
      if (!sameSession(account, snap)) return false;
      const {activeId, profiles} = extractProfiles(snap);
      if (profiles.length) {
        write(providerName, composeStoreRecord({activeId, profiles: patchProfiles(profiles, activeId, {expired: true, status: 'expired', lastCheckReason: '登录态已失效'})}));
      } else write(providerName, expired);
      return true;
    });
  }

  function expireProviderIfRevision(providerName, expectedRevision) {
    validateProvider(providerName);
    return withWriter(providerName, () => {
      const state = snapshot(providerName);
      if (!activeState(state)) return {cleared: false, current: null};
      const curRev = usableAccountRevision(state.accountRevision, state);
      if (expectedRevision && (!curRev || curRev !== expectedRevision)) return {cleared: false, current: state};
      const {activeId, profiles} = extractProfiles(state);
      write(providerName, composeStoreRecord({
        activeId,
        profiles: patchProfiles(profiles, activeId, {expired: true, status: 'invalidated', lastCheckReason: '已手动退出'}),
        retiredRevision: curRev,
      }));
      return {cleared: true, revision: curRev};
    });
  }

  function ensureAccountRevision(providerName, mint) {
    validateProvider(providerName);
    return withWriter(providerName, () => {
      const state = snapshot(providerName);
      if (!activeState(state)) return null;
      const minted = typeof mint === 'function' ? mint(state) : null;
      const nextTag = minted?.accountTag || state.accountTag;
      const existing = usableAccountRevision(state.accountRevision, state);
      const {activeId, profiles} = extractProfiles(state);
      if (existing && (!state.accountTag || state.accountTag === nextTag)) {
        if (nextTag && state.accountTag !== nextTag) {
          write(providerName, composeStoreRecord({activeId, profiles: patchProfiles(profiles, activeId, {accountTag: nextTag})}));
        }
        return existing;
      }
      const revision = minted?.accountRevision || null;
      if (!revision) return existing;
      write(providerName, composeStoreRecord({activeId, profiles: patchProfiles(profiles, activeId, {accountRevision: revision, accountTag: nextTag || state.accountTag})}));
      return revision;
    });
  }

  function currentProvider(providerName) {
    const saved = readText(accountFile(storeDir, providerName));
    if (saved === undefined) return null;
    const state = JSON.parse(saved);
    return activeState(state) ? state : null;
  }

  function listProfiles(providerName = provider, {includeSecrets = false} = {}) {
    validateProvider(providerName);
    const {activeId, profiles} = extractProfiles(snapshot(providerName));
    return {activeId, profiles: profiles.map((item) => (includeSecrets ? {...item, active: item.id === activeId} : publicProfile(item, activeId)))};
  }

  function addProfile(providerName, profile, {activate = true, forceNew = false} = {}) {
    validateProvider(providerName);
    const cookie = typeof profile?.cookie === 'string' ? profile.cookie.trim() : '';
    if (!cookie || /[\r\n]/.test(cookie)) throw Object.assign(new Error('Cookie 内容无效'), {status: 400, code: 'BAD_COOKIE'});
    return withWriter(providerName, () => upsertInside(providerName, {...profile, cookie}, {activate, forceNew}));
  }

  function switchProfile(providerName, profileId) {
    validateProvider(providerName);
    return withWriter(providerName, () => {
      const {profiles} = extractProfiles(snapshot(providerName));
      if (!profiles.some((p) => p.id === profileId)) throw Object.assign(new Error('找不到指定的账号'), {status: 404, code: 'PROFILE_NOT_FOUND'});
      const next = patchProfiles(profiles, profileId, {revision: randomUUID(), accountRevision: null});
      write(providerName, composeStoreRecord({activeId: profileId, profiles: next}));
      return publicProfile(next.find((p) => p.id === profileId), profileId);
    });
  }

  function updateProfile(providerName, profileId, patch = {}) {
    validateProvider(providerName);
    return withWriter(providerName, () => {
      const {activeId, profiles} = extractProfiles(snapshot(providerName));
      const idx = profiles.findIndex((p) => p.id === profileId);
      if (idx < 0) throw Object.assign(new Error('找不到指定的账号'), {status: 404, code: 'PROFILE_NOT_FOUND'});
      const prev = profiles[idx];
      const nextCookie = typeof patch.cookie === 'string' && patch.cookie.trim() ? patch.cookie.trim() : prev.cookie;
      const changed = nextCookie !== prev.cookie;
      const next = {
        ...prev, ...patch, id: prev.id, cookie: nextCookie,
        revision: changed ? randomUUID() : (prev.revision || randomUUID()),
        accountRevision: changed ? null : prev.accountRevision,
      };
      write(providerName, composeStoreRecord({activeId: activeId || next.id, profiles: profiles.map((p, i) => (i === idx ? next : p))}));
      return publicProfile(next, activeId || next.id);
    });
  }

  function removeProfile(providerName, profileId) {
    validateProvider(providerName);
    return withWriter(providerName, () => {
      const {activeId, profiles} = extractProfiles(snapshot(providerName));
      const remaining = profiles.filter((p) => p.id !== profileId);
      if (remaining.length === profiles.length) throw Object.assign(new Error('找不到指定的账号'), {status: 404, code: 'PROFILE_NOT_FOUND'});
      const nextActive = activeId === profileId ? (remaining.find(activeState)?.id || remaining[0]?.id || null) : activeId;
      write(providerName, remaining.length ? composeStoreRecord({activeId: nextActive, profiles: remaining}) : null);
      return {removed: true, activeId: nextActive, count: remaining.length};
    });
  }

  return {
    current, currentProvider, snapshot, expireIfCurrent, expireProviderIfRevision, ensureAccountRevision,
    listProfiles, addProfile, switchProfile, updateProfile, removeProfile,
    save: (account) => withWriter(provider, () => upsertInside(provider, account, {activate: true})),
    saveProvider: (name, account) => { validateProvider(name); withWriter(name, () => upsertInside(name, account, {activate: true})); },
    saveProviderIf: (name, account, guard) => {
      validateProvider(name);
      return withWriter(name, () => {
        if (typeof guard === 'function' && !guard()) return false;
        upsertInside(name, account, {activate: true});
        return true;
      });
    },
  };
}

const invalidStatus = () => Object.assign(new Error('上游未确认此会话的账号'), {status: 502});
const riskControl = () => Object.assign(new Error('上游暂时限制账号校验，请稍后重试'), {status: 429, code: 'UPSTREAM_RISK_CONTROL'});
const loginRequired = () => Object.assign(new Error('请在当前软件内登录曲库账号'), {status: 401, code: 'LOGIN_REQUIRED'});

async function checkAccount(api, cookie) {
  if (typeof cookie !== 'string' || !cookie.trim()) throw invalidStatus();
  let status;
  try { status = await api.post('/login/status', {cookie}); }
  catch (error) {
    if (error?.status === 429 || [-460, 429, 'UPSTREAM_RISK_CONTROL'].includes(error?.code)) throw riskControl();
    throw Object.assign(invalidStatus(), {code: 'UPSTREAM_ERROR'});
  }
  const data = status?.data;
  const codes = [status?.code, data?.code].filter((c) => c !== undefined);
  if (codes.includes(-460) || codes.includes(429)) throw riskControl();
  if (codes.some((c) => ![200, 301, 401].includes(c))) throw invalidStatus();
  if (data != null && (typeof data !== 'object' || Array.isArray(data))) throw invalidStatus();
  if (codes.includes(301) || codes.includes(401)) {
    if (data?.account != null || data?.profile != null) throw invalidStatus();
    return null;
  }
  if (data?.account === null && data.profile == null) return null;
  const id = data?.account?.id;
  if (!validId(id) || (data.profile != null && (!validId(data.profile.userId) || String(data.profile.userId) !== String(id)))) throw invalidStatus();
  return data.account.anonimousUser === true ? null : {cookie, uid: String(id)};
}

async function verifyAccount(api, cookie) {
  const account = await checkAccount(api, cookie);
  if (!account) throw invalidStatus();
  return account;
}

async function requireActiveAccount(api, accounts, {required = true} = {}) {
  for (;;) {
    const account = accounts.snapshot();
    if (account === null) { if (required) throw loginRequired(); return null; }
    if (markedInactive(account)) throw loginRequired();
    const verified = await checkAccount(api, account.cookie);
    if (!verified) {
      if (accounts.expireIfCurrent(account)) throw loginRequired();
    } else if (sameSession(account, accounts.snapshot())) {
      if (account.uid && String(account.uid) !== verified.uid) throw invalidStatus();
      return verified;
    }
  }
}

module.exports = {accountStore, requireActiveAccount, verifyAccount, markedInactive, usableAccountRevision};
