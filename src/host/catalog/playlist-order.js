'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MODES = new Set(['original', 'name_asc', 'name_desc', 'created_desc', 'created_asc', 'updated_desc', 'tracks_desc']);
const MAX_PINNED = 500;
const MAX_MOVES = 500;
const NAME_COLLATOR = new Intl.Collator('zh-Hans-CN', {numeric: true, sensitivity: 'base'});
const ORDER_EPOCH_MS = Date.UTC(2026, 11, 1, 0, 0, 0);

function defaultRule() {
  return {mode: 'original', pinnedIds: [], moves: [], prefixTitles: false};
}

function isCustomRule(rule) {
  const norm = normalizeRule(rule);
  return norm.mode !== 'original' || norm.pinnedIds.length > 0 || norm.moves.length > 0 || norm.prefixTitles;
}

function sanitizeId(value) {
  if (value == null) return '';
  const s = String(value).trim();
  return s.length > 0 && s.length <= 160 ? s : '';
}

function normalizeRule(input) {
  const src = input && typeof input === 'object' ? input : {};
  const mode = MODES.has(src.mode) ? src.mode : 'original';
  const pinnedSeen = new Set();
  const pinnedIds = [];
  if (Array.isArray(src.pinnedIds)) {
    for (const raw of src.pinnedIds) {
      const id = sanitizeId(raw);
      if (id && !pinnedSeen.has(id)) {
        pinnedSeen.add(id);
        pinnedIds.push(id);
        if (pinnedIds.length >= MAX_PINNED) break;
      }
    }
  }
  const moves = [];
  const moveSeen = new Map();
  if (Array.isArray(src.moves)) {
    for (const item of src.moves) {
      if (!item || typeof item !== 'object') continue;
      const id = sanitizeId(item.id);
      if (!id || pinnedSeen.has(id)) continue;
      const beforeId = item.beforeId === null ? null : sanitizeId(item.beforeId);
      if (beforeId === '' || beforeId === id) continue;
      if (moveSeen.has(id)) {
        moves[moveSeen.get(id)] = {id, beforeId};
      } else if (moves.length < MAX_MOVES) {
        moveSeen.set(id, moves.length);
        moves.push({id, beforeId});
      }
    }
  }
  return {mode, pinnedIds, moves, prefixTitles: src.prefixTitles === true};
}

function rawPlaylistId(row, providerName = '') {
  const src = row && typeof row === 'object' && row.item && typeof row.item === 'object' ? row.item : row;
  if (!src || typeof src !== 'object') return '';
  let raw = src.id ?? src.uuid ?? '';
  if (raw == null || raw === '') return '';
  raw = String(raw).trim();
  if (raw.startsWith('pl_')) raw = raw.slice(3);
  if (providerName && raw.startsWith(providerName + ':')) raw = raw.slice(providerName.length + 1);
  return raw;
}

function parseTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function rowTitle(row) {
  const src = row && typeof row === 'object' && row.item && typeof row.item === 'object' ? row.item : row;
  return String(src?.title ?? src?.name ?? '');
}

function rowTrackCount(row) {
  const src = row && typeof row === 'object' && row.item && typeof row.item === 'object' ? row.item : row;
  const n = Number(src?.trackCount ?? src?.numberOfTracks ?? src?.track_count ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function rowCreatedMs(row) {
  const src = row && typeof row === 'object' && row.item && typeof row.item === 'object' ? row.item : row;
  return parseTimestamp(src?.createdAt ?? src?.created ?? src?.created_at);
}

function rowUpdatedMs(row) {
  const src = row && typeof row === 'object' && row.item && typeof row.item === 'object' ? row.item : row;
  const vals = [
    parseTimestamp(src?.trackUpdatedAt),
    parseTimestamp(src?.updatedAt),
    parseTimestamp(src?.lastItemAddedAt),
    parseTimestamp(src?.lastUpdated),
    parseTimestamp(src?.last_modified),
    parseTimestamp(src?.createdAt ?? src?.created ?? src?.created_at),
  ].filter((v) => v != null);
  return vals.length ? Math.max(...vals) : null;
}

function compareByMode(a, b, mode) {
  if (mode === 'original') return a.idx - b.idx;
  if (mode === 'name_asc') return NAME_COLLATOR.compare(a.title, b.title) || (a.idx - b.idx);
  if (mode === 'name_desc') return NAME_COLLATOR.compare(b.title, a.title) || (a.idx - b.idx);
  if (mode === 'tracks_desc') return (b.tracks - a.tracks) || (a.idx - b.idx);
  if (mode === 'created_desc' || mode === 'created_asc') {
    const am = a.createdMs, bm = b.createdMs;
    if (am == null && bm == null) return a.idx - b.idx;
    if (am == null) return 1;
    if (bm == null) return -1;
    const diff = mode === 'created_desc' ? bm - am : am - bm;
    return diff || (a.idx - b.idx);
  }
  if (mode === 'updated_desc') {
    const am = a.updatedMs, bm = b.updatedMs;
    if (am == null && bm == null) return a.idx - b.idx;
    if (am == null) return 1;
    if (bm == null) return -1;
    return (bm - am) || (a.idx - b.idx);
  }
  return a.idx - b.idx;
}

function formatTitlePrefix(index, total, isPinned) {
  const width = Math.max(2, String(Math.max(total, 1)).length);
  const rank = String(index + 1).padStart(width, '0');
  return isPinned ? (rank + ' · ★ ') : (rank + ' · ');
}

function formatPinnedOnlyPrefix(index, pinnedTotal) {
  const width = Math.max(2, String(Math.max(pinnedTotal, 1)).length);
  return '#' + String(index + 1).padStart(width, '0') + ' ★ ';
}

const PINNED_COLLISION_REPLACE = new Map([
  ['!', '\uFF01'],
  ['"', '\uFF02'],
  ['#', '\uFF03'],
]);

function guardUnpinnedTitle(text) {
  if (typeof text !== 'string' || !text) return text;
  // 去掉前导 ASCII 空白与控制字符（<= 0x20），并把与 `#`（0x23）抢序的 `!`/`"`/`#` 首字符转为全角，
  // 确保 rekordbox 按码点字典序排序时，任何未置顶歌单都不会插队到 `#01 ★ ` 之前。
  const trimmed = text.replace(/^[\x00-\x20]+/, '');
  if (!trimmed) return '\u00A0';
  const mapped = PINNED_COLLISION_REPLACE.get(trimmed[0]);
  return mapped ? mapped + trimmed.slice(1) : trimmed;
}

function decorateOrderedRow(row, index, total, {isPinned = false, pinnedTotal = 0, assignTimestamps = false, prefixMode = 'none'} = {}) {
  const shouldPrefix = prefixMode === 'all' || (prefixMode === 'pinned' && isPinned);
  const guardUnpinned = prefixMode === 'pinned' && !isPinned;
  if (!row || typeof row !== 'object' || (!assignTimestamps && !shouldPrefix && !guardUnpinned)) return row;
  const next = {...row};
  if (assignTimestamps) {
    next._orderedAt = new Date(ORDER_EPOCH_MS - index * 60_000).toISOString();
  }
  if (shouldPrefix) {
    const prefix = prefixMode === 'pinned'
      ? formatPinnedOnlyPrefix(index, pinnedTotal)
      : formatTitlePrefix(index, total, isPinned);
    if (typeof next.title === 'string' && next.title && !next.title.startsWith(prefix)) next.title = prefix + next.title;
    if (typeof next.name === 'string' && next.name && !next.name.startsWith(prefix)) next.name = prefix + next.name;
  } else if (guardUnpinned) {
    if (typeof next.title === 'string' && next.title) next.title = guardUnpinnedTitle(next.title);
    if (typeof next.name === 'string' && next.name) next.name = guardUnpinnedTitle(next.name);
  }
  return next;
}

function applyPlaylistOrder(items, ruleInput, providerName = '', options = {}) {
  if (!Array.isArray(items) || !items.length) return [];
  const rule = normalizeRule(ruleInput);
  const hasOrderChange = rule.mode !== 'original' || rule.pinnedIds.length > 0 || rule.moves.length > 0;
  const forGateway = options?.forGateway === true;
  if (!hasOrderChange && !(forGateway && rule.prefixTitles)) return items;

  const pinnedOrder = new Map(rule.pinnedIds.map((id, idx) => [id, idx]));
  const pinnedBuckets = new Map();
  const rest = [];

  for (let idx = 0; idx < items.length; idx += 1) {
    const row = items[idx];
    const id = rawPlaylistId(row, providerName);
    const entry = {
      row, id, idx,
      title: rowTitle(row),
      tracks: rowTrackCount(row),
      createdMs: rowCreatedMs(row),
      updatedMs: rowUpdatedMs(row),
    };
    if (id && pinnedOrder.has(id) && !pinnedBuckets.has(id)) {
      pinnedBuckets.set(id, entry);
    } else {
      rest.push(entry);
    }
  }

  const pinned = [];
  for (const id of rule.pinnedIds) {
    const hit = pinnedBuckets.get(id);
    if (hit) pinned.push(hit);
  }

  if (rule.mode !== 'original') {
    rest.sort((a, b) => compareByMode(a, b, rule.mode));
  }

  for (const move of rule.moves) {
    const fromIdx = rest.findIndex((item) => item.id === move.id);
    if (fromIdx < 0) continue;
    const [picked] = rest.splice(fromIdx, 1);
    if (move.beforeId === null) {
      rest.push(picked);
      continue;
    }
    const targetIdx = rest.findIndex((item) => item.id === move.beforeId);
    if (targetIdx >= 0) rest.splice(targetIdx, 0, picked);
    else rest.splice(fromIdx, 0, picked);
  }

  const combined = [...pinned, ...rest];
  if (!forGateway) return combined.map((entry) => entry.row);
  const pinnedCount = pinned.length;
  // rekordbox 客户端内置强制按歌单标题做字符串排序，忽略接口顺序与时间戳：
  // 仅置顶时为置顶歌单自动加 `#01 ★ `（ASCII '#' 排在数字/字母/中文之前）；改了整体排序或微调位置时自动为全部歌单加序号前缀。
  const forceAlpha = options?.client === 'rekordbox';
  const prefixMode = rule.prefixTitles
    ? 'all'
    : (forceAlpha && (rule.mode !== 'original' || rule.moves.length > 0))
      ? 'all'
      : (forceAlpha && pinnedCount > 0)
        ? 'pinned'
        : 'none';
  return combined.map((entry, idx) => decorateOrderedRow(entry.row, idx, combined.length, {
    isPinned: idx < pinnedCount,
    pinnedTotal: pinnedCount,
    assignTimestamps: hasOrderChange,
    prefixMode,
  }));
}

function createPlaylistOrderStore(file) {
  let cache = {version: 1, providers: {}};
  let lastMtime = -1;
  let revCounter = 1;

  function loadIfNeeded() {
    if (!file) return cache;
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs === lastMtime) return cache;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const next = {version: 1, providers: {}};
      if (raw && typeof raw === 'object' && raw.providers && typeof raw.providers === 'object') {
        for (const [key, val] of Object.entries(raw.providers)) {
          if (/^[a-z0-9][a-z0-9-]{1,31}$/.test(key)) next.providers[key] = normalizeRule(val);
        }
      }
      cache = next;
      lastMtime = stat.mtimeMs;
      revCounter += 1;
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (lastMtime !== 0) revCounter += 1;
        cache = {version: 1, providers: {}};
        lastMtime = 0;
      }
    }
    return cache;
  }

  function persist(next) {
    if (!file) { cache = next; revCounter += 1; return; }
    const dir = path.dirname(file);
    fs.mkdirSync(dir, {recursive: true});
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', {mode: 0o644});
    fs.renameSync(tmp, file);
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      try { const owner = fs.statSync(dir); fs.chownSync(file, owner.uid, owner.gid); } catch {}
    }
    cache = next;
    revCounter += 1;
    try { lastMtime = fs.statSync(file).mtimeMs; } catch { lastMtime = -1; }
  }

  function revision() {
    loadIfNeeded();
    return revCounter;
  }

  function get(providerId) {
    const data = loadIfNeeded();
    return normalizeRule(data.providers[providerId] || defaultRule());
  }

  function getAll() {
    const data = loadIfNeeded();
    const out = {};
    for (const [k, v] of Object.entries(data.providers)) out[k] = normalizeRule(v);
    return out;
  }

  function save(providerId, input) {
    if (typeof providerId !== 'string' || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(providerId)) {
      throw Object.assign(new Error('无效的曲库标识'), {status: 422, code: 'BAD_PROVIDER'});
    }
    const data = loadIfNeeded();
    const rule = normalizeRule(input);
    const providers = {...data.providers};
    if (!isCustomRule(rule)) {
      delete providers[providerId];
    } else {
      providers[providerId] = rule;
    }
    persist({version: 1, providers});
    return rule;
  }

  function apply(providerId, items, options) {
    if (!providerId) return Array.isArray(items) ? items : [];
    const rule = get(providerId);
    return applyPlaylistOrder(items, rule, providerId, options);
  }

  return {get, getAll, save, apply, revision, rawPlaylistId};
}

module.exports = {
  PLAYLIST_SORT_MODES: [...MODES],
  normalizeRule,
  isCustomRule,
  rawPlaylistId,
  applyPlaylistOrder,
  createPlaylistOrderStore,
};
