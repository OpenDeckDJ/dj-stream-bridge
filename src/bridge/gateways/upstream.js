'use strict';

// Transparent HTTPS/HTTP reverse proxy that bypasses /etc/hosts via direct DNS
// resolution so local domain overrides (e.g. cloud.kuvo.com or unbound TIDAL
// clients) can still reach the real upstream server without looping back.

const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const DEFAULT_FALLBACK_DNS = ['223.5.5.5', '1.1.1.1', '8.8.8.8'];
const CACHE_TTL_MS = 5 * 60 * 1000;
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection',
]);

function isLoopbackIp(address) {
  if (!address || typeof address !== 'string') return true;
  if (address === '::1' || address === '::' || address === '0.0.0.0') return true;
  if (/^127\./.test(address)) return true;
  if (/^::ffff:127\./i.test(address)) return true;
  return false;
}

function parseDnsServers(value) {
  if (!value) return DEFAULT_FALLBACK_DNS;
  const list = String(value).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_FALLBACK_DNS;
}

function createUpstreamResolver({fallbackDns = process.env.BRIDGE_UPSTREAM_DNS} = {}) {
  const cache = new Map();
  const fallbacks = parseDnsServers(fallbackDns);

  async function resolveVia(hostname, servers) {
    const resolver = new dns.Resolver();
    if (servers) resolver.setServers(servers);
    try {
      const addresses = await resolver.resolve4(hostname);
      const safe = addresses.find((ip) => !isLoopbackIp(ip));
      if (safe) return safe;
    } catch {}
    try {
      const addresses = await resolver.resolve6(hostname);
      const safe = addresses.find((ip) => !isLoopbackIp(ip));
      if (safe) return safe;
    } catch {}
    return null;
  }

  return async function resolve(hostname, {bypassCache = false} = {}) {
    const host = String(hostname || '').toLowerCase();
    if (!host) throw new Error('missing upstream hostname');
    if (net.isIP(host)) {
      if (isLoopbackIp(host)) throw new Error('refusing loopback upstream IP');
      return host;
    }
    const now = Date.now();
    const cached = !bypassCache && cache.get(host);
    if (cached && cached.expiresAt > now) return cached.ip;
    const ip = (await resolveVia(host, null)) || (await resolveVia(host, fallbacks));
    if (!ip) throw new Error('unable to resolve real upstream IP for ' + host);
    cache.set(host, {ip, expiresAt: now + CACHE_TTL_MS});
    return ip;
  };
}

function stripHopByHop(headers) {
  const out = {};
  const connectionTokens = new Set(
    String(headers.connection || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean),
  );
  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(lower) || connectionTokens.has(lower)) continue;
    out[key] = value;
  }
  return out;
}

function parseUpstreamOverride(raw) {
  if (!raw) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) {
    const parsed = new URL(text);
    return {
      protocol: parsed.protocol,
      host: parsed.hostname,
      port: Number(parsed.port) || (parsed.protocol === 'http:' ? 80 : 443),
    };
  }
  const [host, portText] = text.split(':');
  return {protocol: 'https:', host, port: Number(portText) || 443};
}

function createUpstreamProxy({upstream, resolveHost, timeoutMs = 15000, log} = {}) {
  const override = typeof upstream === 'string' ? parseUpstreamOverride(upstream) : upstream;
  const resolve = resolveHost || createUpstreamResolver();

  return async function proxy(req, res, {targetHost} = {}) {
    const hostname = String(targetHost || req.headers.host || '').split(':')[0];
    if (!hostname) {
      res.writeHead(400, {'Content-Type': 'application/json; charset=utf-8'});
      return res.end(JSON.stringify({error: 'missing host'}));
    }

    let connectHost;
    let connectPort = 443;
    let protocol = 'https:';
    try {
      if (override && override.host) {
        connectHost = override.host;
        connectPort = Number(override.port) || (override.protocol === 'http:' ? 80 : 443);
        protocol = override.protocol || 'https:';
      } else {
        connectHost = await resolve(hostname);
      }
    } catch (error) {
      if (log) log('[upstream-proxy] resolve failed ' + hostname + ': ' + error.message);
      if (!res.headersSent) {
        res.writeHead(502, {'Content-Type': 'application/json; charset=utf-8'});
        res.end(JSON.stringify({error: 'upstream unavailable'}));
      }
      return undefined;
    }

    const headers = stripHopByHop(req.headers);
    headers.host = hostname;
    const mod = protocol === 'http:' ? http : https;
    const options = {
      host: connectHost,
      port: connectPort,
      method: req.method,
      path: req.url,
      headers,
      timeout: timeoutMs,
      ...(protocol === 'https:' ? {servername: hostname} : {}),
    };

    return new Promise((resolveProxy) => {
      const upstreamReq = mod.request(options, (upstreamRes) => {
        const outHeaders = stripHopByHop(upstreamRes.headers);
        res.writeHead(upstreamRes.statusCode || 502, outHeaders);
        upstreamRes.pipe(res);
        upstreamRes.on('end', resolveProxy);
        upstreamRes.on('error', () => {
          if (!res.writableEnded) res.end();
          resolveProxy();
        });
      });

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('upstream timeout'));
      });

      upstreamReq.on('error', (error) => {
        if (log) log('[upstream-proxy] error ' + hostname + ' ' + req.method + ' ' + req.url.split('?')[0] + ': ' + error.message);
        if (!res.headersSent) {
          res.writeHead(502, {'Content-Type': 'application/json; charset=utf-8'});
          res.end(JSON.stringify({error: 'upstream proxy error'}));
        } else if (!res.writableEnded) {
          res.end();
        }
        resolveProxy();
      });

      req.on('aborted', () => upstreamReq.destroy());
      if (Buffer.isBuffer(req._rawBodyBuf)) upstreamReq.end(req._rawBodyBuf);
      else req.pipe(upstreamReq);
    });
  };
}

module.exports = {
  createUpstreamProxy,
  createUpstreamResolver,
  isLoopbackIp,
  parseUpstreamOverride,
};
