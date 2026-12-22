'use strict';

// Selective handler for Pioneer's cloud.kuvo.com used by rekordbox 7.x:
// - Handles ONLY rekordbox's TIDAL SSO token endpoints locally:
//     POST /api/client/v<N>/ex_access_token/tidal/code2token
//     GET  /api/client/v<N>/ex_access_token/tidal
//     POST /api/client/v<N>/ex_access_token/tidal/delete
// - Transparently reverse-proxies ALL other cloud.kuvo.com requests (server_time,
//   rekordboxAgent, Cloud Library Sync, licenses, other streaming services) to the
//   real cloud.kuvo.com upstream so Pioneer cloud services stay intact.

const shared = require('./shared');
const {createUpstreamProxy} = require('./upstream');

const DEFAULT_CUK = 'dj-music-bridge-cuk';
const DEFAULT_EXPIRE_DATETIME = '2099-01-01T00:00:00Z';
const TIDAL_CODE2TOKEN = /^\/api\/client\/v\d+\/ex_access_token\/tidal\/code2token\/?$/i;
const TIDAL_EX_TOKEN = /^\/api\/client\/v\d+\/ex_access_token\/tidal\/?$/i;
const TIDAL_DELETE = /^\/api\/client\/v\d+\/ex_access_token\/tidal\/delete\/?$/i;

// Builds a JWT-shaped TIDAL access token carrying a non-empty `cuk` claim.
// rekordbox's streaming::tidal::Auth::isContainsCukInToken() decodes the JWT
// payload and immediately logs out if `cuk` is absent or empty.
function issueTidalJwt({cuk, uid = 1, clientId = 'dj-music-bridge', issuer = 'https://auth.tidal.com', client} = {}) {
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = b64({alg: 'HS256', typ: 'JWT'});
  const effectiveCuk = String(cuk || '').trim() || DEFAULT_CUK;
  const payload = b64({
    uid: Number(uid) || 1,
    sub: String(uid || 1),
    cid: clientId,
    cuk: effectiveCuk,
    ...(client ? {client: String(client).trim().toLowerCase()} : {}),
    iss: issuer,
    iat: 1700000000,
    exp: 4102444800,
    countryCode: 'CN',
  });
  return header + '.' + payload + '.dj-music-bridge';
}

async function readParams(req, url) {
  const params = Object.fromEntries(url.searchParams.entries());
  if (req.method === 'GET' || req.method === 'HEAD') return params;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 64 * 1024) break;
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return params;
  let parsed = {};
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj;
  } catch {
    parsed = Object.fromEntries(new URLSearchParams(raw).entries());
  }
  return {...params, ...parsed};
}

function createKuvoProxy({
  upstream = process.env.KUVO_UPSTREAM_HOST,
  resolveHost,
  cukStore,
  onDelete,
  log,
} = {}) {
  const state = cukStore || {
    cuk: DEFAULT_CUK,
    get() { return this.cuk; },
    set(value) { if (value && String(value).trim()) this.cuk = String(value).trim(); },
  };
  const proxy = createUpstreamProxy({upstream, resolveHost, log});

  const send = (res, status, body) => {
    res.setHeader('X-DJ-Music-Bridge', 'kuvo-tidal-sso');
    return shared.sendJson(res, status, body);
  };

  return async function handleKuvo(req, res) {
    const url = new URL(req.url, 'https://cloud.kuvo.com');
    const pathname = url.pathname;

    if (TIDAL_CODE2TOKEN.test(pathname) && req.method === 'POST') {
      const params = await readParams(req, url);
      if (params.client_unique_key) state.set(params.client_unique_key);
      const cuk = params.client_unique_key || state.get() || DEFAULT_CUK;
      const accessToken = issueTidalJwt({cuk, client: 'rekordbox'});
      if (log) log('[kuvo-sso] POST ' + pathname + ' -> issued JWT (cuk=' + (params.client_unique_key ? 'client' : 'stored') + ')');
      return send(res, 200, {
        result: true,
        verified: true,
        ex_access_token: accessToken,
        expire_datetime: DEFAULT_EXPIRE_DATETIME,
        access_token: accessToken,
        refresh_token: 'dj-music-bridge-local-refresh.rekordbox',
        token_type: 'Bearer',
        expires_in: 86400,
        scope: 'r_usr w_usr',
        user_id: 1,
        user: {userId: 1, countryCode: 'CN', username: 'bridge'},
      });
    }

    if (TIDAL_EX_TOKEN.test(pathname) && req.method === 'GET') {
      const cukParam = url.searchParams.get('client_unique_key');
      if (cukParam) state.set(cukParam);
      const cuk = cukParam || state.get() || DEFAULT_CUK;
      const accessToken = issueTidalJwt({cuk, client: 'rekordbox'});
      if (log) log('[kuvo-sso] GET ' + pathname + ' -> verified JWT');
      return send(res, 200, {
        result: true,
        verified: true,
        ex_access_token: accessToken,
        expire_datetime: DEFAULT_EXPIRE_DATETIME,
        access_token: accessToken,
        refresh_token: 'dj-music-bridge-local-refresh.rekordbox',
        token_type: 'Bearer',
        expires_in: 86400,
        scope: 'r_usr w_usr',
      });
    }

    if (TIDAL_DELETE.test(pathname) && req.method === 'POST') {
      await readParams(req, url);
      if (log) log('[kuvo-sso] POST ' + pathname + ' -> cleared session');
      if (typeof onDelete === 'function') {
        try { await onDelete(req); } catch {}
      }
      return send(res, 200, {result: true});
    }

    if (log) log('[kuvo-pass] ' + req.method + ' ' + pathname);
    return proxy(req, res, {targetHost: 'cloud.kuvo.com'});
  };
}

module.exports = {
  DEFAULT_CUK,
  createKuvoProxy,
  issueTidalJwt,
};
