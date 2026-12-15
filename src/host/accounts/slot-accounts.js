'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const CLIENT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SLOT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PROFILE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_MERGED = 16;

const DEFAULT_SLOT = Object.freeze({libraryProfileIds: Object.freeze([]), playbackProfileId: null, mergeLabel: true});

function normalizeEntry(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('槽位账号配置必须是对象'), {status: 422, code: 'BAD_SLOT_ACCOUNT'});
  }
  const rawLibs = input.libraryProfileIds;
  let libraryProfileIds = [];
  if (rawLibs !== undefined && rawLibs !== null) {
    if (!Array.isArray(rawLibs)) throw Object.assign(new Error('曲库账号列表无效'), {status: 422, code: 'BAD_SLOT_ACCOUNT'});
    const seen = new Set();
    for (const item of rawLibs) {
      if (typeof item !== 'string' || !PROFILE_RE.test(item)) {
        throw Object.assign(new Error('无效的曲库账号标识'), {status: 422, code: 'BAD_SLOT_ACCOUNT'});
      }
      if (!seen.has(item)) { seen.add(item); libraryProfileIds.push(item); }
      if (libraryProfileIds.length > MAX_MERGED) {
        throw Object.assign(new Error('单个槽位最多合并 16 个账号'), {status: 422, code: 'BAD_SLOT_ACCOUNT'});
      }
    }
  }
  let playbackProfileId = null;
  if (input.playbackProfileId !== undefined && input.playbackProfileId !== null && input.playbackProfileId !== '') {
    if (typeof input.playbackProfileId !== 'string' || !PROFILE_RE.test(input.playbackProfileId)) {
      throw Object.assign(new Error('无效的播放权限账号标识'), {status: 422, code: 'BAD_SLOT_ACCOUNT'});
    }
    playbackProfileId = input.playbackProfileId;
  }
  const mergeLabel = input.mergeLabel !== undefined ? Boolean(input.mergeLabel) : true;
  return {libraryProfileIds, playbackProfileId, mergeLabel};
}

const isDefault = (entry) => entry.libraryProfileIds.length === 0 && entry.playbackProfileId === null && entry.mergeLabel === true;

function parseMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw)) {
    const parts = key.split(':');
    if (parts.length !== 2 || !CLIENT_RE.test(parts[0]) || !SLOT_RE.test(parts[1])) continue;
    try {
      const norm = normalizeEntry(val);
      if (!isDefault(norm)) out[key] = norm;
    } catch {}
  }
  return out;
}

function createSlotAccountsStore(filePath) {
  let cached = {};
  let cachedMtime = -1;

  function load() {
    if (!filePath) return cached;
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs !== cachedMtime) {
        cached = parseMap(JSON.parse(fs.readFileSync(filePath, 'utf8')));
        cachedMtime = stat.mtimeMs;
      }
    } catch (e) {
      if (e.code === 'ENOENT') { cached = {}; cachedMtime = -1; }
    }
    return cached;
  }

  function persist(next) {
    cached = next;
    if (!filePath) return;
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const tmp = path.join(dir, '.slot-accounts-' + randomUUID() + '.tmp');
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', {mode: 0o600});
      fs.renameSync(tmp, filePath);
      try { cachedMtime = fs.statSync(filePath).mtimeMs; } catch { cachedMtime = -1; }
    } finally {
      try { fs.rmSync(tmp, {force: true}); } catch {}
    }
  }

  function getAll() {
    const map = load();
    const copy = {};
    for (const [k, v] of Object.entries(map)) copy[k] = {libraryProfileIds: [...v.libraryProfileIds], playbackProfileId: v.playbackProfileId, mergeLabel: v.mergeLabel};
    return copy;
  }

  function get(client, slot) {
    if (!client || !slot) return {libraryProfileIds: [], playbackProfileId: null, mergeLabel: true};
    const map = load();
    const hit = map[client + ':' + slot] || map['default:' + slot];
    return hit
      ? {libraryProfileIds: [...hit.libraryProfileIds], playbackProfileId: hit.playbackProfileId, mergeLabel: hit.mergeLabel}
      : {libraryProfileIds: [...DEFAULT_SLOT.libraryProfileIds], playbackProfileId: DEFAULT_SLOT.playbackProfileId, mergeLabel: DEFAULT_SLOT.mergeLabel};
  }

  function set(client, slot, patch) {
    if (!CLIENT_RE.test(String(client || '')) || !SLOT_RE.test(String(slot || ''))) {
      throw Object.assign(new Error('客户端或槽位标识无效'), {status: 422, code: 'BAD_SLOT_ACCOUNT'});
    }
    const norm = patch === null ? {libraryProfileIds: [], playbackProfileId: null, mergeLabel: true} : normalizeEntry(patch);
    const next = getAll();
    const key = client + ':' + slot;
    if (isDefault(norm)) delete next[key];
    else next[key] = norm;
    persist(next);
    return norm;
  }

  function setClient(client, slots) {
    if (!CLIENT_RE.test(String(client || '')) || !slots || typeof slots !== 'object' || Array.isArray(slots)) {
      throw Object.assign(new Error('客户端槽位账号配置无效'), {status: 422, code: 'BAD_SLOT_ACCOUNT'});
    }
    const next = getAll();
    const saved = {};
    for (const [slot, patch] of Object.entries(slots)) {
      if (!SLOT_RE.test(slot)) throw Object.assign(new Error('槽位标识无效'), {status: 422, code: 'BAD_SLOT_ACCOUNT'});
      const norm = patch === null ? {libraryProfileIds: [], playbackProfileId: null, mergeLabel: true} : normalizeEntry(patch);
      const key = client + ':' + slot;
      if (isDefault(norm)) delete next[key];
      else next[key] = norm;
      saved[slot] = norm;
    }
    persist(next);
    return saved;
  }

  function pruneProfile(profileId) {
    if (!profileId) return false;
    const next = getAll();
    let changed = false;
    for (const [key, entry] of Object.entries(next)) {
      const libs = entry.libraryProfileIds.filter((id) => id !== profileId);
      const pb = entry.playbackProfileId === profileId ? null : entry.playbackProfileId;
      if (libs.length !== entry.libraryProfileIds.length || pb !== entry.playbackProfileId) {
        changed = true;
        const updated = {libraryProfileIds: libs, playbackProfileId: pb, mergeLabel: entry.mergeLabel};
        if (isDefault(updated)) delete next[key];
        else next[key] = updated;
      }
    }
    if (changed) persist(next);
    return changed;
  }

  return {getAll, get, set, setClient, pruneProfile, filePath: filePath || null};
}

module.exports = {createSlotAccountsStore, normalizeEntry, DEFAULT_SLOT};
