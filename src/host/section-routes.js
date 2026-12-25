'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const CLIENT_RE = /^(?:\*|[a-z0-9][a-z0-9-]{0,31})$/;
const SLOT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SECTION_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PROVIDER_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const FEED_RE = /^[a-z0-9][a-z0-9:_-]{0,63}$/i;
const MODES = new Set(['single', 'fallback', 'merge', 'subfolders']);
const MAX_SOURCES = 12;
const DEFAULT_LIMIT_PER_SOURCE = 150;
const MAX_LIMIT_PER_SOURCE = 300;

function badRoute(message) {
  return Object.assign(new Error(message), {status: 422, code: 'BAD_SECTION_ROUTE'});
}

function parseRouteKey(key) {
  const parts = String(key || '').trim().split(':');
  if (parts.length !== 3) return null;
  const [client, slot, section] = parts;
  if (!CLIENT_RE.test(client) || !SLOT_RE.test(slot) || !SECTION_RE.test(section)) return null;
  return {client, slot, section, key: `${client}:${slot}:${section}`};
}

function normalizeSource(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRoute('候选源必须是对象');
  const provider = String(raw.provider || '').trim().toLowerCase();
  const feed = String(raw.feed || '').trim();
  if (!PROVIDER_RE.test(provider)) throw badRoute('候选源插件标识无效：' + raw.provider);
  if (!FEED_RE.test(feed)) throw badRoute('候选源内容标识无效：' + raw.feed);
  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 64) : '';
  const out = {provider, feed};
  if (label) out.label = label;
  return out;
}

function normalizeRoute(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRoute('板块路由配置必须是对象');
  const mode = typeof input.mode === 'string' && input.mode.trim() ? input.mode.trim().toLowerCase() : 'single';
  if (!MODES.has(mode)) throw badRoute('不支持的组合模式：' + input.mode);
  const rawSources = Array.isArray(input.sources) ? input.sources
    : (input.provider && input.feed ? [{provider: input.provider, feed: input.feed, label: input.label}] : null);
  if (!Array.isArray(rawSources) || rawSources.length === 0) throw badRoute('至少需要配置 1 个候选源');
  if (rawSources.length > MAX_SOURCES) throw badRoute('单个板块最多配置 ' + MAX_SOURCES + ' 个候选源');

  const sources = [];
  const seen = new Set();
  for (const item of rawSources) {
    const norm = normalizeSource(item);
    const sig = norm.provider + '\0' + norm.feed;
    if (seen.has(sig)) continue;
    seen.add(sig);
    sources.push(norm);
  }
  if (!sources.length) throw badRoute('至少需要配置 1 个有效候选源');

  let matchProvider = null;
  if (input.matchProvider != null && input.matchProvider !== '') {
    const mp = String(input.matchProvider).trim().toLowerCase();
    if (!PROVIDER_RE.test(mp)) throw badRoute('无效的借用播放平台标识：' + input.matchProvider);
    matchProvider = mp;
  }

  let limitPerSource = DEFAULT_LIMIT_PER_SOURCE;
  if (input.limitPerSource != null && input.limitPerSource !== '') {
    const n = Number(input.limitPerSource);
    if (!Number.isInteger(n) || n < 10 || n > MAX_LIMIT_PER_SOURCE) {
      throw badRoute('单源合并上限需在 10 到 ' + MAX_LIMIT_PER_SOURCE + ' 之间');
    }
    limitPerSource = n;
  }

  return {
    mode,
    dedupe: input.dedupe !== false,
    labelPrefix: input.labelPrefix === true,
    limitPerSource,
    matchProvider,
    sources,
  };
}

function normalizeStore(raw) {
  const routes = {};
  const source = raw && typeof raw === 'object' && raw.routes && typeof raw.routes === 'object'
    ? raw.routes
    : (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
  for (const [rawKey, val] of Object.entries(source)) {
    const parsed = parseRouteKey(rawKey);
    if (!parsed) continue;
    try { routes[parsed.key] = normalizeRoute(val); } catch {}
  }
  const revision = Number.isInteger(raw?.revision) && raw.revision >= 0 ? raw.revision : 0;
  return {version: 1, revision, routes};
}

function cloneRoute(route) {
  if (!route) return null;
  return {
    mode: route.mode,
    dedupe: route.dedupe,
    labelPrefix: route.labelPrefix,
    limitPerSource: route.limitPerSource,
    matchProvider: route.matchProvider,
    sources: route.sources.map((s) => ({...s})),
  };
}

function createSectionRoutesStore(filePath) {
  let cached = {version: 1, revision: 0, routes: {}};
  let cachedStamp = null;

  function statStamp(file) {
    const stat = fs.statSync(file, {bigint: true});
    return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
  }

  function load() {
    if (!filePath) return cached;
    try {
      const stamp = statStamp(filePath);
      if (stamp !== cachedStamp) {
        cached = normalizeStore(JSON.parse(fs.readFileSync(filePath, 'utf8')));
        cachedStamp = stamp;
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        cached = {version: 1, revision: 0, routes: {}};
        cachedStamp = null;
      }
    }
    return cached;
  }

  function persist(next) {
    cached = next;
    if (!filePath) return;
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const tmp = path.join(dir, '.section-routes-' + randomUUID() + '.tmp');
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', {mode: 0o600});
      fs.renameSync(tmp, filePath);
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        try { const owner = fs.statSync(dir); fs.chownSync(filePath, owner.uid, owner.gid); } catch {}
      }
      try { cachedStamp = statStamp(filePath); } catch { cachedStamp = null; }
    } finally {
      try { fs.rmSync(tmp, {force: true}); } catch {}
    }
  }

  function snapshot() {
    const cur = load();
    const routes = {};
    for (const [k, v] of Object.entries(cur.routes)) routes[k] = cloneRoute(v);
    return {version: 1, revision: cur.revision, routes};
  }

  function getExact(client, slot, section) {
    const parsed = parseRouteKey(`${client}:${slot}:${section}`);
    if (!parsed) return null;
    const cur = load();
    return cur.routes[parsed.key] ? cloneRoute(cur.routes[parsed.key]) : null;
  }

  function resolve(client, slot, section) {
    if (!slot || !section) return null;
    const cur = load();
    const exactKey = client && client !== '*' ? `${client}:${slot}:${section}` : null;
    if (exactKey && cur.routes[exactKey]) {
      return {key: exactKey, revision: cur.revision, wildcard: false, route: cloneRoute(cur.routes[exactKey])};
    }
    const wildKey = `*:${slot}:${section}`;
    if (cur.routes[wildKey]) {
      return {key: wildKey, revision: cur.revision, wildcard: true, route: cloneRoute(cur.routes[wildKey])};
    }
    return null;
  }

  function set(client, slot, section, routeInput) {
    const parsed = parseRouteKey(`${client}:${slot}:${section}`);
    if (!parsed) throw badRoute('客户端、槽位或板块标识无效');
    const cur = snapshot();
    if (routeInput === null || routeInput === undefined) {
      delete cur.routes[parsed.key];
    } else {
      cur.routes[parsed.key] = normalizeRoute(routeInput);
    }
    cur.revision += 1;
    persist(cur);
    return {key: parsed.key, revision: cur.revision, route: cur.routes[parsed.key] ? cloneRoute(cur.routes[parsed.key]) : null};
  }

  function referencedProviders({client = null, slot = null} = {}) {
    const cur = load();
    const out = new Set();
    for (const [key, route] of Object.entries(cur.routes)) {
      const parsed = parseRouteKey(key);
      if (!parsed) continue;
      if (client && parsed.client !== '*' && parsed.client !== client) continue;
      if (slot && parsed.slot !== slot) continue;
      for (const s of route.sources) out.add(s.provider);
      if (route.matchProvider) out.add(route.matchProvider);
    }
    return out;
  }

  function listForClient(client, slot = null) {
    const cur = load();
    const out = [];
    for (const [key, route] of Object.entries(cur.routes)) {
      const parsed = parseRouteKey(key);
      if (!parsed) continue;
      if (client && parsed.client !== '*' && parsed.client !== client) continue;
      if (slot && parsed.slot !== slot) continue;
      out.push({...parsed, route: cloneRoute(route), revision: cur.revision});
    }
    return out;
  }

  return {
    filePath: filePath || null,
    snapshot,
    getExact,
    resolve,
    set,
    referencedProviders,
    listForClient,
    revision: () => load().revision,
  };
}

module.exports = {
  MODES,
  DEFAULT_LIMIT_PER_SOURCE,
  MAX_LIMIT_PER_SOURCE,
  parseRouteKey,
  normalizeRoute,
  createSectionRoutesStore,
};
