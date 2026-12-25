'use strict';

// 多个入口跑在同一个 443 上：*.tidal.com / cloud.kuvo.com / *.soundcloud.com，以及透明透传 *.serato.com。

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const {createTidalGateway} = require('./tidal');
const {verifyStoredAccounts} = require('../accounts/verify');
const {createSoundCloudGateway} = require('./soundcloud');
const {DEFAULT_CUK, createKuvoProxy} = require('./kuvo');
const {createUpstreamProxy, createUpstreamFetcher} = require('./upstream');
const {sendJson, proxyCover, readJsonBody, extractClientFromToken, createFileLogger} = require('./shared');
const {discoverEntryModules} = require('../../host/entries');

const SOUNDCLOUD_HOSTS = /(^|\.)soundcloud\.com$/i;
const KUVO_HOSTS = /^cloud\.kuvo\.com$/i;
const SERATO_HOSTS = /(^|\.)(serato\.com|sera\.to)$/i;
const TOKEN_EXCHANGE_PATH = /^\/(?:v\d+\/)?(?:oauth2?|auth)\/token\/?$/i;
const OAUTH_AUTHORIZE_PATH = /\/(?:(?:v\d+\/)?(?:oauth2?\/)?(?:authorize|connect)|signup|login\/tidal\/return)\/?$/i;
const LOOPBACK_REDIRECT = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/|$)/i;
const KNOWN_APPS = ['rekordbox', 'serato', 'djay', 'virtualdj', 'traktor', 'crossdj'];
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/i;
const defaultRegistry = discoverEntryModules();

const hostAllowed = (host, registry = defaultRegistry, bindings) =>
  (LOCAL_HOST.test(host) && registry.hasSlot('one')) || Boolean(registry.slotForHost(host, bindings));

function clientFromOAuthParams(redirect, clientId) {
  const redir = String(redirect || '');
  if (/^rekordboxdj:/i.test(redir)) return 'rekordbox';
  if (/^seratodj(?:pro|lite)?:/i.test(redir)) return 'serato';
  if (/^(?:algoriddim[-a-z0-9]*|djay[-a-z0-9]*):/i.test(redir)) return 'djay';
  if (/^virtualdj:/i.test(redir)) return 'virtualdj';
  if (/^com\.mixvibes\.crossdj|^https?:\/\/auth\.mixvibes\.com\/soundcloud\b/i.test(redir)) return 'crossdj';
  const cid = String(clientId || '');
  if (cid === '0HFiQe7aBoPqOzTxVedh8TAX2c84Pmmn') return 'serato';
  if (cid === 'deGNU9GBMB2wuCz049XUmLXbG0sc2uvY' || cid === 'nnLgaNMrZEK4o7kR') return 'djay';
  if (cid === 'hHcbbIzMmJe9TLOnrY8BAi66H2v3YMsN') return 'crossdj';
  return null;
}

function clientFromUrl(rawUrl) {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl, 'https://bridge.local');
    return clientFromOAuthParams(u.searchParams.get('redirect_uri') || u.searchParams.get('redirect'), u.searchParams.get('client_id'));
  } catch { return null; }
}

function readCookieParam(cookieHeader, name) {
  const m = new RegExp('(?:^|;\\s*)' + name + '=([^;]*)').exec(String(cookieHeader || ''));
  if (!m) return null;
  try { return decodeURIComponent(m[1].trim()) || null; } catch { return null; }
}

function detectClientFromRequest(req, {allowEmptyUa = true} = {}) {
  const headers = req?.headers || {};
  const fromAuth = extractClientFromToken(headers.authorization);
  if (fromAuth) return fromAuth;
  const host = String(headers.host || '').split(':')[0];
  try {
    const q = new URL(req.url || '/', 'https://' + (host || 'api.tidal.com')).searchParams;
    const hit = clientFromOAuthParams(q.get('redirect_uri') || q.get('redirect'), q.get('client_id'))
      || extractClientFromToken(q.get('code'))
      || extractClientFromToken(q.get('refresh_token'))
      || (/applicationID=com\.mixvibes\.CrossDJ|applicationFriendlyName=CrossDJ/i.test(String(q.get('state') || '')) ? 'crossdj' : null)
      || (q.has('client_unique_key') ? 'rekordbox' : null);
    if (hit) return hit;
  } catch {}
  const ua = String(headers['user-agent'] || '');
  if (/rekordbox/i.test(ua)) return 'rekordbox';
  if (/djay/i.test(ua)) return 'djay';
  if (/serato/i.test(ua)) return 'serato';
  if (/virtualdj|\bvdj\b/i.test(ua)) return 'virtualdj';
  if (/cross\s*dj/i.test(ua)) return 'crossdj';
  if (/(^|\.)(rekordbox\.com|pioneerdj\.com)$|^cloud\.kuvo\.com$/i.test(host)) return 'rekordbox';
  if (allowEmptyUa && !ua.trim()) {
    const pathname = String(req.url || '').split('?')[0];
    if (/(^|\.)tidal\.com$/i.test(host) && (headers.authorization || /[?&]countryCode=/i.test(String(req.url || ''))
        || /^\/(?:v\d+\/oauth2\/token\b|stream\/|images\/)/i.test(pathname))) return 'serato';
    if (SOUNDCLOUD_HOSTS.test(host) && (headers.authorization || /^\/(?:oauth\/token\b|(?:v2\/tracks|media|tracks)\b)/i.test(pathname))) return 'serato';
  }
  return null;
}

async function detectClientFromTokenBody(req) {
  const len = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(len) && len > 65536) return null;
  const params = await readJsonBody(req, {formFallback: true});
  if (Buffer.isBuffer(req._rawBodyBuf) && req._rawBodyBuf.length > 65536) return null;
  return extractClientFromToken(params.code) || extractClientFromToken(params.refresh_token)
    || clientFromOAuthParams(params.redirect_uri, params.client_id);
}

const liveHasSlotProvider = (live, slot, name, services = null) => Boolean(
  name && (
    (live && KNOWN_APPS.some((a) => live.get(a, slot)?.provider === name))
    || services?.sectionRoutes?.referencedProviders?.({slot})?.has?.(name)
  ),
);

function boundProviders(live) {
  if (!live || typeof live.list !== 'function') return null;
  const names = new Set();
  for (const app of KNOWN_APPS) {
    if (!live.hasClient(app)) continue;
    for (const item of live.list(app)) if (item?.provider) names.add(item.provider);
  }
  return names;
}

function normalizeBindings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const client = String(k).trim().toLowerCase();
    if (!client) continue;
    if (v === null || v === '' || v === 'null' || v === 'passthrough') out[client] = null;
    else if (typeof v === 'string') out[client] = v.trim();
  }
  return out;
}

function parseBindingsFlag(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};
  if (text.startsWith('{')) return normalizeBindings(JSON.parse(text));
  const out = {};
  for (const part of text.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) throw new Error('无效的 --tidal-bindings 项（需要 应用=插件 或 应用=null）：' + trimmed);
    const provider = trimmed.slice(eq + 1).trim();
    out[trimmed.slice(0, eq).trim().toLowerCase()] = !provider || provider === 'null' || provider === 'passthrough' ? null : provider;
  }
  return out;
}

function clientFromExecPath(execPath) {
  const lower = String(execPath || '').toLowerCase();
  const compact = lower.replace(/\s+/g, '');
  return KNOWN_APPS.find((app) => lower.includes(app) || compact.includes(app)) || null;
}

function splitSlotBindings(raw, {defaultTidal, defaultSoundcloud} = {}) {
  const parsed = raw && typeof raw === 'object' && !Array.isArray(raw) ? normalizeBindings(raw) : parseBindingsFlag(raw);
  const tidalBindings = {}, soundcloudBindings = {};
  let tidalProvider = defaultTidal, soundcloudProvider = defaultSoundcloud;
  for (const [key, value] of Object.entries(parsed)) {
    if (key.endsWith(':soundcloud')) {
      const app = key.slice(0, -11);
      if (app === 'default' || app === '*') soundcloudProvider = value; else if (app) soundcloudBindings[app] = value;
    } else if (key.endsWith(':tidal')) {
      const app = key.slice(0, -6);
      if (app === 'default' || app === '*') tidalProvider = value; else if (app) tidalBindings[app] = value;
    } else tidalBindings[key] = value;
  }
  return {tidalBindings, soundcloudBindings, tidalProvider, soundcloudProvider};
}

function createEntryHandler({
  services, tidalProvider, tidalBindings, soundcloudProvider, soundcloudBindings, audioDir, log,
  kuvoUpstream = process.env.KUVO_UPSTREAM_HOST, tidalUpstream = process.env.TIDAL_UPSTREAM_HOST,
  soundcloudUpstream = process.env.SOUNDCLOUD_UPSTREAM_HOST, resolveHost, resolveClient, bindingStore,
  registry = defaultRegistry,
} = {}) {
  const appendLog = createFileLogger(log);
  const cukStore = {cuk: DEFAULT_CUK, get() { return this.cuk; }, set(v) { if (v && String(v).trim()) this.cuk = String(v).trim(); }};
  const bindings = normalizeBindings(tidalBindings), scBindings = normalizeBindings(soundcloudBindings);
  const tidalGateways = new Map(), scGateways = new Map(), lastBound = new Map();
  const scopedAudioDir = (prefix, key) => (audioDir ? path.join(audioDir, prefix + key) : undefined);

  const tidalFor = (name) => {
    const key = name || '__default__';
    if (!tidalGateways.has(key)) tidalGateways.set(key, createTidalGateway({services, providerName: name || undefined, audioDir: scopedAudioDir('tidal-', key), log, cukStore}));
    return tidalGateways.get(key);
  };
  const soundcloudFor = (name) => {
    const key = name || '__default__';
    if (!scGateways.has(key)) scGateways.set(key, createSoundCloudGateway({services, providerName: name || undefined, audioDir: scopedAudioDir('sc-', key), log}));
    return scGateways.get(key);
  };

  const flat = KNOWN_APPS.map((client) => ({client, slots: {
    one: Object.hasOwn(bindings, client) ? bindings[client] : tidalProvider,
    two: Object.hasOwn(scBindings, client) ? scBindings[client] : soundcloudProvider,
  }}));
  const defaultTidal = tidalProvider && registry.hasSlot('one') ? tidalFor(tidalProvider) : null;
  const defaultSoundcloud = soundcloudProvider && registry.hasSlot('two') ? soundcloudFor(soundcloudProvider) : null;
  const kuvo = createKuvoProxy({upstream: kuvoUpstream, resolveHost, cukStore, log: appendLog});
  const kuvoPassthrough = createUpstreamProxy({upstream: kuvoUpstream, resolveHost, log: appendLog});
  const tidalPassthrough = createUpstreamProxy({upstream: tidalUpstream, resolveHost, log: appendLog});
  const scPassthrough = createUpstreamProxy({upstream: soundcloudUpstream, resolveHost, log: appendLog});
  const vhostPassthrough = createUpstreamProxy({resolveHost, log: appendLog});
  const vhostFetch = createUpstreamFetcher({resolveHost});

  const runInSlot = (client, slotName, fn) => (typeof services?.withSlotContext === 'function'
    ? services.withSlotContext({client: client || 'default', slot: slotName}, fn) : fn());

  function firstSlotBinding(live, flatMap, defaultName, slotName) {
    if (live) {
      for (const app of KNOWN_APPS) {
        const p = live.hasClient(app) ? live.get(app, slotName)?.provider : null;
        if (p) return {client: app, provider: p};
      }
      return null;
    }
    for (const [app, p] of Object.entries(flatMap || {})) {
      if (p) return {client: app, provider: p};
    }
    return defaultName ? {client: null, provider: defaultName} : null;
  }

  function uniqueSlotClient(live, flatMap, slotName) {
    const entries = [];
    if (live) {
      for (const app of KNOWN_APPS) {
        const p = live.hasClient(app) ? live.get(app, slotName)?.provider : null;
        if (p) entries.push({client: app, provider: p});
      }
    } else {
      for (const [app, p] of Object.entries(flatMap || {})) {
        if (p) entries.push({client: app, provider: p});
      }
    }
    if (!entries.length) return null;
    const providers = new Set(entries.map((e) => e.provider));
    return providers.size === 1 ? entries[0].client : null;
  }

  function dispatchLogin(req, res, {host, live, detected, slotName, tag, flatMap, defaultName, gatewayFor}) {
    const u = new URL(req.url || '/', 'https://' + (host || 'api.tidal.com'));
    const validProvider = (name) => Boolean(
      name
      && Array.isArray(services?.providerNames)
      && services.providerNames.includes(name)
      && (!live || liveHasSlotProvider(live, slotName, name, services)),
    );
    const providerOfClient = (client) => {
      if (!client) return null;
      if (live) return live.hasClient(client) ? (live.get(client, slotName)?.provider || null) : null;
      if (Object.hasOwn(flatMap, client)) return flatMap[client];
      return defaultName || null;
    };
    const explicit = u.searchParams.get('__p');
    const inferredClient = detected || clientFromUrl(req.headers.referer) || clientFromUrl(u.searchParams.get('next'));
    const cookieProvider = readCookieParam(req.headers.cookie, '__dj_bridge_login');

    let target = null;
    if (explicit && validProvider(explicit)) {
      target = {client: inferredClient, provider: explicit};
    } else if (inferredClient) {
      const p = providerOfClient(inferredClient);
      if (validProvider(p)) target = {client: inferredClient, provider: p};
    }
    if (!target && cookieProvider && validProvider(cookieProvider)) {
      target = {client: inferredClient, provider: cookieProvider};
    }
    if (!target) {
      const fallback = firstSlotBinding(live, flatMap, defaultName, slotName);
      if (fallback && validProvider(fallback.provider)) target = fallback;
    }
    if (!target) {
      appendLog('[' + tag + '-login-unbound] ' + u.pathname);
      return sendJson(res, 404, {error: '未找到对应的音乐平台登录入口'});
    }
    return runInSlot(target.client, slotName, () => gatewayFor(target.provider)(req, res));
  }

  function dispatchExplicit(req, res, {host, live, detected, slotName, explicit, tag, gatewayFor, passthrough}) {
    if (!Array.isArray(services?.providerNames) || !services.providerNames.includes(explicit)) {
      appendLog('[' + tag + '-provider] unknown ' + explicit);
      return sendJson(res, 404, {error: 'unknown provider'});
    }
    if (!live || liveHasSlotProvider(live, slotName, explicit, services)) return runInSlot(detected, slotName, () => gatewayFor(explicit)(req, res));
    appendLog('[' + tag + '-unbound] explicit=' + explicit + ' passthrough ' + host);
    return passthrough(req, res, {targetHost: host});
  }

  function dispatchStandard(req, res, {host, live, detected, slotName, tag, flatMap, defaultGw, gatewayFor, passthrough}) {
    if (live) {
      const bound = detected && live.hasClient(detected) ? live.get(detected, slotName) : null;
      if (bound?.provider) return runInSlot(detected, slotName, () => gatewayFor(bound.provider)(req, res));
      appendLog('[' + tag + '-unbound] client=' + (detected || '-') + ' passthrough ' + host);
      return passthrough(req, res, {targetHost: host});
    }
    if (detected && Object.hasOwn(flatMap, detected)) {
      if (flatMap[detected] === null) { appendLog('[' + tag + '-unbound] client=' + detected + ' passthrough ' + host); return passthrough(req, res, {targetHost: host}); }
      return runInSlot(detected, slotName, () => gatewayFor(flatMap[detected])(req, res));
    }
    if (defaultGw === null) { appendLog('[' + tag + '-unbound] default passthrough ' + host); return passthrough(req, res, {targetHost: host}); }
    return runInSlot(detected, slotName, () => defaultGw(req, res));
  }

  async function handler(req, res) {
    if (String(req.url || '').startsWith('/__reload')) {
      sendJson(res, 200, {reloading: true, at: new Date().toISOString()});
      appendLog('[reload] requested');
      setTimeout(() => process.exit(0), 200);
      return;
    }
    const host = String(req.headers.host || '').split(':')[0].trim().toLowerCase();
    const live = bindingStore?.current();
    // Plugin-declared virtual hosts take precedence over the built-in dispatch
    // and reflect live bindings/hot-reloads dynamically on each request.
    const vhosts = typeof services?.virtualHosts === 'function'
      ? services.virtualHosts(boundProviders(live))
      : null;
    if (vhosts && Object.hasOwn(vhosts, host)) {
      const ctx = {
        host,
        passthrough: (opts) => vhostPassthrough(req, res, {targetHost: opts?.targetHost || host}),
        fetchUpstream: (opts = {}) => vhostFetch({
          targetHost: opts.targetHost || host,
          method: opts.method || req.method,
          path: opts.path || req.url,
          headers: opts.headers || req.headers,
          body: opts.body,
          timeoutMs: opts.timeoutMs,
        }),
        resolveClient: () => (typeof resolveClient === 'function' ? Promise.resolve(resolveClient(req)) : Promise.resolve(null)),
        log: (msg) => appendLog('[virtual-host] ' + host + ' ' + msg),
      };
      try { return await vhosts[host](req, res, ctx); }
      catch (error) {
        appendLog('[virtual-host] ' + host + ' failed: ' + (error && error.message || error));
        if (!res.headersSent) sendJson(res, 502, {error: 'virtual host failed'});
        return;
      }
    }
    const slot = registry.slotForHost(host, live || flat);
    if (live && slot) lastBound.set(slot, live);
    if (!slot && !(LOCAL_HOST.test(host) && registry.hasSlot('one'))) {
      const previous = registry.slotForHost(host);
      if (lastBound.has(previous) && hostAllowed(host, registry, lastBound.get(previous))) {
        const forward = previous === 'two' ? scPassthrough : KUVO_HOSTS.test(host) ? kuvoPassthrough : tidalPassthrough;
        return forward(req, res, {targetHost: host});
      }
      appendLog('[host] rejected ' + host);
      return sendJson(res, 421, {error: 'unexpected host'});
    }

    const pathname = String(req.url || '/').split('?')[0];
    if (SERATO_HOSTS.test(host)) {
      appendLog('[serato-pass] ' + req.method + ' ' + host + ' ' + pathname);
      return tidalPassthrough(req, res, {targetHost: host});
    }
    if (/(^|\.)tidal\.com$/i.test(host) || SOUNDCLOUD_HOSTS.test(host)) {
      const cover = /^\/images\/(n[12]_.+?)(?:\/(?:(\d+)x\d+|origin)\.[a-z0-9]+|\/)?$/i.exec(pathname);
      if (cover) {
        const scSize = /-t(\d+)x\d+\.[a-z0-9]+$/i.exec(cover[1]);
        const size = cover[2] ? Number(cover[2]) : (scSize ? Number(scSize[1]) : undefined);
        return proxyCover(res, cover[1], () => { appendLog('[cover-404] ' + pathname); sendJson(res, 404, {error: 'no image'}); }, 0, 0, {method: req.method, size, log: appendLog});
      }
    }

    let detected = (typeof resolveClient === 'function' ? await resolveClient(req) : null) || detectClientFromRequest(req, {allowEmptyUa: false});
    if (!detected && req.method === 'POST' && TOKEN_EXCHANGE_PATH.test(pathname)) detected = await detectClientFromTokenBody(req);
    if (!detected) detected = detectClientFromRequest(req, {allowEmptyUa: true});
    if (!detected && OAUTH_AUTHORIZE_PATH.test(pathname)) {
      try {
        const u = new URL(req.url || '/', 'https://' + (host || 'api.tidal.com'));
        const redir = u.searchParams.get('redirect_uri') || u.searchParams.get('redirect') || '';
        if (LOOPBACK_REDIRECT.test(redir)) {
          const slotKey = slot === 'two' ? 'two' : 'one';
          const flatMap = slot === 'two' ? scBindings : bindings;
          detected = uniqueSlotClient(live, flatMap, slotKey);
          if (!detected) {
            for (const candidate of ['rekordbox', 'virtualdj']) {
              const bound = live ? (live.hasClient(candidate) && live.get(candidate, slotKey)?.provider) : flatMap[candidate];
              if (bound) { detected = candidate; break; }
            }
          }
        }
      } catch {}
    }
    req._bridgeClient = detected || null;

    if (pathname.startsWith('/__login')) {
      const isTwo = slot === 'two';
      return dispatchLogin(req, res, {
        host, live, detected, slotName: isTwo ? 'two' : 'one', tag: isTwo ? 'sc' : 'tidal',
        flatMap: isTwo ? scBindings : bindings, defaultName: isTwo ? soundcloudProvider : tidalProvider,
        gatewayFor: isTwo ? soundcloudFor : tidalFor,
      });
    }

    if (slot === 'two') {
      let explicit = null;
      try {
        const u = new URL(req.url || '/', 'https://' + host);
        explicit = u.searchParams.get('__p') || ((/\/tracks\/[^/]+\/p\/([^/]+)\//.exec(u.pathname) || [])[1] && decodeURIComponent(/\/tracks\/[^/]+\/p\/([^/]+)\//.exec(u.pathname)[1])) || null;
      } catch {}
      if (explicit) return dispatchExplicit(req, res, {host, live, detected, slotName: 'two', explicit, tag: 'sc', gatewayFor: soundcloudFor, passthrough: scPassthrough});
      return dispatchStandard(req, res, {host, live, detected, slotName: 'two', tag: 'sc', flatMap: scBindings, defaultGw: defaultSoundcloud, gatewayFor: soundcloudFor, passthrough: scPassthrough});
    }

    const tidalExplicit = /^\/(?:v\d+\/)?stream\/p\/([^/]+)\//i.exec(pathname);
    if (tidalExplicit && /(^|\.)tidal\.com$/i.test(host)) {
      return dispatchExplicit(req, res, {host, live, detected, slotName: 'one', explicit: decodeURIComponent(tidalExplicit[1]), tag: 'tidal', gatewayFor: tidalFor, passthrough: tidalPassthrough});
    }
    if (KUVO_HOSTS.test(host)) {
      const unbound = live ? !(live.hasClient('rekordbox') && live.get('rekordbox', 'one')?.provider) : (Object.hasOwn(bindings, 'rekordbox') && bindings.rekordbox === null);
      if (unbound) {
        appendLog('[kuvo-unbound] passthrough ' + req.method + ' ' + pathname);
        return kuvoPassthrough(req, res, {targetHost: 'cloud.kuvo.com'});
      }
      return kuvo(req, res);
    }
    return dispatchStandard(req, res, {host, live, detected, slotName: 'one', tag: 'tidal', flatMap: bindings, defaultGw: defaultTidal, gatewayFor: tidalFor, passthrough: tidalPassthrough});
  }
  handler.prewarmLibraries = async () => {
    const live = bindingStore?.current();
    const tasks = [];
    const seen = new Set();
    const enqueue = (slotName, provider, client) => {
      if (!provider || !Array.isArray(services?.providerNames) || !services.providerNames.includes(provider)) return;
      const libPolicy = typeof services?.slotAccountPolicy === 'function'
        ? services.slotAccountPolicy(provider, {client: client || 'default', slot: slotName})
        : null;
      // TIDAL 与 SoundCloud 共享同一原始歌单快照缓存：按「平台 + 歌单账号集」去重，避免启动预热翻倍拉取。
      const key = provider + '\0' + (libPolicy?.policyKey || '');
      if (seen.has(key)) return;
      seen.add(key);
      const gw = slotName === 'two' ? soundcloudFor(provider) : tidalFor(provider);
      if (typeof gw?.prewarm === 'function') {
        tasks.push(runInSlot(client, slotName, () => gw.prewarm()).catch(() => false));
      }
    };
    if (live) {
      for (const app of KNOWN_APPS) {
        if (!live.hasClient(app)) continue;
        enqueue('one', live.get(app, 'one')?.provider, app);
        enqueue('two', live.get(app, 'two')?.provider, app);
      }
    } else {
      for (const [app, p] of Object.entries(bindings)) enqueue('one', p, app);
      for (const [app, p] of Object.entries(scBindings)) enqueue('two', p, app);
      if (tidalProvider) enqueue('one', tidalProvider, null);
      if (soundcloudProvider) enqueue('two', soundcloudProvider, null);
    }
    if (tasks.length) await Promise.allSettled(tasks);
  };
  return handler;
}

function createEntryServer(options = {}) {
  const {services, cert, key, log, skipAutoVerify = false} = options;
  if (!cert || !key) throw new Error('入口服务需要证书：cert 与 key');
  const handler = createEntryHandler(options);
  const appendLog = createFileLogger(log);
  const runVerify = () => verifyStoredAccounts(services, {allowDirect: true, log: appendLog}).catch((e) => appendLog('[verify] 自检失败：' + e.message));
  let verifyTimer = null;
  let prewarmTimer = null;
  if (!skipAutoVerify) {
    runVerify().then(() => {
      if (typeof handler.prewarmLibraries !== 'function') return;
      prewarmTimer = setTimeout(() => {
        prewarmTimer = null;
        handler.prewarmLibraries().catch(() => {});
      }, 1500);
      prewarmTimer.unref?.();
    });
    const minutes = Number(process.env.BRIDGE_VERIFY_MINUTES || 30);
    if (Number.isFinite(minutes) && minutes > 0) {
      verifyTimer = setInterval(runVerify, minutes * 60 * 1000);
      verifyTimer.unref?.();
    }
  }
  const server = https.createServer({key: fs.readFileSync(key), cert: fs.readFileSync(cert)}, handler);
  server.once('close', () => {
    if (verifyTimer) clearInterval(verifyTimer);
    if (prewarmTimer) clearTimeout(prewarmTimer);
  });
  server.on('secureConnection', (s) => appendLog('[sni] ' + (s.servername || '(no-sni)')));
  server.on('tlsClientError', (e, s) => appendLog('tls peer=' + (s?.remoteAddress ? s.remoteAddress + ':' + s.remotePort : '-') + ' sni=' + (s?.servername || '(no-sni)') + (e?.code ? ' code=' + e.code : '') + ' ' + e.message));
  return server;
}

module.exports = {
  createEntryServer, createEntryHandler, hostAllowed,
  detectClientFromRequest, parseBindingsFlag, splitSlotBindings, clientFromExecPath,
};
