'use strict';

// 启动自检：校验共享存储里全部平台/多账号 Cookie；失效时先尝试上游自动刷新，仍失效才标记为 expired。
// 校验逻辑由单文件插件自身导出的 verifyCookie / refreshCookie 或通用会话 API（/login/status + /login/refresh）驱动。
const path = require('node:path');
const {loadPlugin, resolvePluginFile} = require('../../host/plugins');
const REPO_PLUGINS = path.resolve(__dirname, '..', '..', '..', 'plugins');
const defaultPluginsDir = () => (process.env.BRIDGE_STATE_DIR ? path.join(path.resolve(process.env.BRIDGE_STATE_DIR), 'plugins') : REPO_PLUGINS);

const COOKIE_ATTRS = new Set(['path', 'domain', 'expires', 'max-age', 'httponly', 'secure', 'samesite', 'priority']);
const PROVIDER_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;

function parseCookiePairs(raw) {
  const map = new Map();
  for (const part of String(raw || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key || COOKIE_ATTRS.has(key.toLowerCase())) continue;
    map.set(key, part.slice(idx + 1).trim());
  }
  return map;
}

function mergeCookieStrings(baseCookie, additions) {
  const map = parseCookiePairs(baseCookie);
  for (const item of Array.isArray(additions) ? additions : [additions]) {
    if (!item) continue;
    for (const [k, v] of parseCookiePairs(item)) map.set(k, v);
  }
  return [...map.entries()].map(([k, v]) => k + '=' + v).join('; ');
}

function evaluateSessionPayload(codes, data, cookie) {
  if (codes.includes(-460) || codes.includes(429)) return {ok: false, transient: true, code: 'UPSTREAM_RISK_CONTROL', reason: '风控限流'};
  if (codes.includes(301) || codes.includes(401) || !data?.account || data.account.anonimousUser === true) {
    return {ok: false, invalid: true, reason: '登录态已失效'};
  }
  const id = data.account.id;
  if (!((typeof id === 'string' || Number.isSafeInteger(id)) && /^[1-9]\d*$/.test(String(id)))) return {ok: false, invalid: true, reason: '未确认账号 ID'};
  if (data.profile != null && data.profile.userId != null && String(data.profile.userId) !== String(id)) return {ok: false, invalid: true, reason: '账号与资料 ID 不一致'};
  return {ok: true, uid: String(id), nick: data.profile?.nickname ? String(data.profile.nickname) : '', cookie};
}

async function sessionCheck(api, cookie) {
  if (!api || typeof api.post !== 'function') return {ok: false, transient: true, code: 'UPSTREAM_ERROR', reason: '未配置校验 API'};
  try {
    const status = await api.post('/login/status', {cookie});
    const data = status?.data;
    const codes = [status?.code, data?.code].filter((c) => c !== undefined);
    return evaluateSessionPayload(codes, data || status, cookie);
  } catch (error) {
    const code = error?.code || error?.cause?.code || '';
    if (error?.status === 401 || error?.status === 403) return {ok: false, invalid: true, code, reason: error.message || '登录态已失效'};
    return {ok: false, transient: true, code: code || 'UPSTREAM_ERROR', reason: error.message || code || 'UPSTREAM_ERROR'};
  }
}

async function sessionRefresh(api, cookie) {
  const clean = mergeCookieStrings(cookie);
  if (api && typeof api.post === 'function') {
    try {
      const res = await api.post('/login/refresh', {cookie: clean});
      if (res?.code === 200 && typeof res.cookie === 'string' && res.cookie.trim()) {
        const merged = mergeCookieStrings(clean, res.cookie);
        if (merged !== clean || res.cookie.trim()) return {ok: true, cookie: merged};
      }
    } catch {}
  }
  return {ok: false, invalid: true, reason: '无法自动刷新，请重新登录或粘贴 Cookie'};
}

function loadPluginVerifier(provider, {verifier = null, pluginsDir = defaultPluginsDir()} = {}) {
  if (verifier && (typeof verifier.verifyCookie === 'function' || typeof verifier.refreshCookie === 'function')) return verifier;
  if (!PROVIDER_RE.test(String(provider || ''))) return null;
  try {
    const file = resolvePluginFile(pluginsDir || defaultPluginsDir(), provider);
    if (!file) return null;
    const mod = loadPlugin(file);
    if (mod && (typeof mod.verifyCookie === 'function' || typeof mod.refreshCookie === 'function')) return mod;
  } catch {}
  return null;
}

async function verifyAndRefreshCookie(provider, cookie, {api = null, allowDirect = true, authKind = null, verifier = null, pluginsDir = defaultPluginsDir()} = {}) {
  const pluginAuth = loadPluginVerifier(provider, {verifier, pluginsDir});
  if (pluginAuth && typeof pluginAuth.verifyCookie === 'function') {
    const first = await pluginAuth.verifyCookie(cookie, {api, allowDirect, mergeCookieStrings});
    if (first?.ok) {
      const fallbackUid = (/(?:^|;\s*)uin=([0-9]+)/.exec(String(first.cookie || cookie || '')) || [])[1] || '';
      return {status: 'valid', uid: first.uid || fallbackUid, nick: first.nick || '', cookie: first.cookie || cookie};
    }
    if (first?.transient) return {status: 'unknown', code: first.code, reason: first.reason};
    if (typeof pluginAuth.refreshCookie === 'function') {
      const refreshed = await pluginAuth.refreshCookie(cookie, {api, allowDirect, mergeCookieStrings});
      if (refreshed?.ok && refreshed.cookie) {
        if (refreshed.verified === true) {
          return {status: 'refreshed', uid: refreshed.uid || '', nick: refreshed.nick || '', cookie: refreshed.cookie, refreshed: true};
        }
        const recheck = await pluginAuth.verifyCookie(refreshed.cookie, {api, allowDirect, mergeCookieStrings});
        if (recheck?.ok) return {status: 'refreshed', uid: recheck.uid || refreshed.uid || '', nick: recheck.nick || refreshed.nick || '', cookie: recheck.cookie || refreshed.cookie, refreshed: true};
      }
      if (refreshed?.transient) return {status: 'unknown', reason: refreshed.reason};
      return {status: 'expired', reason: refreshed?.reason || first?.reason || '登录态已失效'};
    }
    return {status: 'expired', reason: first?.reason || '登录态已失效'};
  }

  if (api && typeof api.post === 'function' && (!authKind || authKind === 'session')) {
    const first = await sessionCheck(api, cookie);
    if (first.ok) return {status: 'valid', uid: first.uid, nick: first.nick || '', cookie: first.cookie || cookie};
    if (first.transient) return {status: 'unknown', code: first.code, reason: first.reason};
    const refreshed = await sessionRefresh(api, cookie);
    if (refreshed.ok && refreshed.cookie) {
      const recheck = await sessionCheck(api, refreshed.cookie);
      if (recheck.ok) return {status: 'refreshed', uid: recheck.uid, nick: recheck.nick || '', cookie: recheck.cookie || refreshed.cookie, refreshed: true};
    }
    return {status: 'expired', reason: (!refreshed.ok && refreshed.reason) || first.reason || '登录态已失效'};
  }

  return {status: cookie ? 'stored' : 'none', cookie};
}

async function verifyStoredAccounts(services, {log = () => {}, allowDirect = false, providers} = {}) {
  const results = [], accounts = services?.accounts;
  if (!accounts) return results;
  const list = Array.isArray(providers) && providers.length
    ? providers : [...new Set((services.providerNames || []).filter(Boolean))];
  const pluginsDir = services?.pluginsDir || REPO_PLUGINS;

  for (const name of list) {
    const {profiles} = typeof accounts.listProfiles === 'function' ? accounts.listProfiles(name, {includeSecrets: true}) : {profiles: []};
    if (!profiles.length) { results.push({provider: name, status: 'none'}); continue; }
    const authKind = typeof services.authKindOf === 'function' ? services.authKindOf(name) : null;
    const verifier = typeof services.verifierFor === 'function' ? services.verifierFor(name) : null;
    for (const p of profiles) {
      if (!p.cookie?.trim()) { results.push({provider: name, profileId: p.id, label: p.label, status: 'none'}); continue; }
      const checked = await verifyAndRefreshCookie(name, p.cookie, {api: services?.api || null, allowDirect, authKind, verifier, pluginsDir});
      const now = new Date().toISOString();
      const base = {provider: name, profileId: p.id, label: p.label, active: p.active, status: checked.status};
      if (checked.status === 'valid' || checked.status === 'refreshed') {
        const refreshed = checked.status === 'refreshed';
        const uid = checked.uid || p.uid, nick = checked.nick || p.nick;
        accounts.updateProfile?.(name, p.id, {
          ...(refreshed ? {cookie: checked.cookie, refreshedAt: now} : {}),
          uid, nick, status: checked.status, expired: false, verifiedAt: now, lastCheckReason: null,
        });
        results.push({...base, ...(refreshed ? {refreshed: true} : {}), uid, nick});
        log('[verify] ' + name + '（' + (nick || p.label) + '）' + (refreshed ? 'Cookie 已自动刷新并重新验证通过' : 'Cookie 有效'));
      } else if (checked.status === 'expired') {
        const reason = checked.reason || 'invalid';
        if (typeof accounts.updateProfile === 'function') accounts.updateProfile(name, p.id, {status: 'expired', expired: true, lastCheckReason: checked.reason || '登录态已失效'});
        else if (p.active) accounts.expireIfCurrent(accounts.snapshot(name), name);
        results.push({...base, reason});
        log('[verify] ' + name + '（' + p.label + '）Cookie 已失效且无法自动刷新：' + reason);
      } else if (checked.status === 'unknown') {
        const reason = checked.reason || checked.code || 'transient';
        results.push({...base, reason});
        log('[verify] ' + name + '（' + p.label + '）暂时无法确认（' + (checked.reason || checked.code || '网络波动') + '），保留现有登录态');
      } else {
        results.push(base);
      }
    }
  }
  return results;
}

module.exports = {verifyStoredAccounts, verifyAndRefreshCookie};
