'use strict';

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const {stateRoot, sharedStateDir, createTransport} = require('../host/transport');
const {startPluginHost} = require('../host/index');
const {createPeerResolver} = require('../host/router');
const {createServices} = require('./service');
const {createEntryServer, clientFromExecPath} = require('./gateways/server');
const {peerBinary} = require('../../native/routepeer/location');

const closeServer = (server) => (server ? new Promise((r) => { server.close(r); server.closeAllConnections?.(); }) : Promise.resolve());

function listenServer(server, port, host) {
  return new Promise((resolve, reject) => {
    const fail = (err) => { server.removeListener('listening', done); reject(err); };
    const done = () => { server.removeListener('error', fail); resolve(); };
    server.once('error', fail);
    server.listen(port, host, done);
  });
}

async function attachIpv6(server, key, cert) {
  const v6 = https.createServer({key: fs.readFileSync(key), cert: fs.readFileSync(cert)}, server.listeners('request')[0]);
  const ok = await new Promise((resolve) => {
    const onErr = (err) => {
      console.error('IPv6 入口未绑定，已降级为 IPv4：' + (err.code || err.message || '监听失败'));
      v6.close(() => resolve(false));
    };
    v6.once('error', onErr);
    v6.listen(server.address().port, '::1', () => { v6.removeListener('error', onErr); resolve(true); });
  });
  if (!ok) return null;
  for (const ev of ['secureConnection', 'tlsClientError']) {
    for (const fn of server.listeners(ev)) v6.on(ev, fn);
  }
  server.once('close', () => v6.close());
  return v6;
}

function createPeerClientResolver(mapExecPath = clientFromExecPath) {
  let peerResolver = null;
  try {
    const candidate = peerBinary();
    fs.accessSync(candidate, fs.constants.X_OK);
    peerResolver = createPeerResolver(candidate);
  } catch { return {resolveClient: undefined, close() {}}; }
  const peerCache = new WeakMap();
  const resolveClient = (req) => {
    const socket = req.socket;
    if (!socket) return null;
    if (peerCache.has(socket)) return peerCache.get(socket);
    const {remoteAddress: remote = '', remotePort: rport, localPort: lport} = socket;
    if (!rport || !lport || !['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(remote)) return null;
    const pending = peerResolver.lookup(rport, lport)
      .then((execPath) => mapExecPath(execPath), () => { peerCache.delete(socket); return null; });
    peerCache.set(socket, pending);
    return pending;
  };
  return {resolveClient, close: () => peerResolver.close()};
}

async function startUnifiedHost(options = {}) {
  const root = path.resolve(options.root || process.env.BRIDGE_STATE_DIR || stateRoot());
  const localShared = path.join(root, 'shared');
  const resolvedShared = options.sharedDir || process.env.BRIDGE_SHARED_DIR
    || (options.root ? localShared : (fs.existsSync(localShared) ? localShared : sharedStateDir()));
  const services = options.services || createServices(options.profile || 'generic', {
    stateDir: options.stateDir || path.join(root, '.state', 'host'),
    sharedDir: resolvedShared, providers: options.providers, plugins: options.plugins, api: options.api,
  });
  const {cert, key} = options;
  let host, entry, v6;
  const catalogBase = options.catalogBase || process.env.BRIDGE_CATALOG_API || 'http://127.0.0.1:3000';
  const credOpts = typeof services.credentialsFor === 'function' ? {
    transport: (name) => createTransport({base: catalogBase, credentials: () => services.credentialsFor(name)}),
    pluginOptions: (name) => ({cookieProvider: () => services.credentialsFor(name)}),
  } : {};
  try {
    host = await startPluginHost({
      root, services, bindings: options.bindings, port: options.port, catalogBase,
      quiet: true, allowEmpty: options.allowEmpty === true, ...credOpts,
    });
    if (!host) throw new Error('曲库路由未启动');
    options.onCatalog?.(host);
    if (!cert || !key) throw new Error('入口服务需要证书：cert 与 key');
    const peer = options.resolveClient ? {resolveClient: options.resolveClient, close() {}} : createPeerClientResolver(clientFromExecPath);
    entry = createEntryServer({
      services, bindingStore: host.bindings, cert, key, tidalProvider: null, soundcloudProvider: null,
      audioDir: options.audioDir, log: options.log, resolveClient: peer.resolveClient,
      tidalUpstream: options.tidalUpstream, soundcloudUpstream: options.soundcloudUpstream, kuvoUpstream: options.kuvoUpstream,
      skipAutoVerify: options.quiet === true,
    });
    entry.once('close', () => peer.close());
    const entryPort = Number(options.entryPort ?? process.env.ENTRY_PORT ?? 443);
    const entryHost = options.entryHost || '127.0.0.1';
    if (!Number.isInteger(entryPort) || entryPort < 0 || entryPort > 65535) throw new Error('入口端口无效');
    await listenServer(entry, entryPort, entryHost);
    if (entryHost === '127.0.0.1') v6 = await attachIpv6(entry, key, cert);
    const pidFile = options.pidFile ? path.resolve(options.pidFile) : null;
    if (pidFile) {
      fs.mkdirSync(path.dirname(pidFile), {recursive: true});
      fs.writeFileSync(pidFile, JSON.stringify({
        pid: process.pid, port: entry.address().port, catalogPort: host.server.address().port,
        root, startedAt: new Date().toISOString(),
      }) + '\n', {mode: 0o644});
    }
    if (!options.quiet) {
      console.log('统一宿主 曲库 http://127.0.0.1:' + host.server.address().port + '/v1/slots');
      console.log('统一宿主 入口 https://' + entryHost + ':' + entry.address().port);
    }
    return {
      services, bindings: host.bindings, catalog: host, entry,
      async close() {
        await closeServer(entry);
        if (v6) await closeServer(v6);
        await host.close();
        if (!options.services) services.close?.();
        if (pidFile) try { fs.rmSync(pidFile, {force: true}); } catch {}
      },
    };
  } catch (error) {
    if (v6) await closeServer(v6);
    if (entry) await closeServer(entry);
    if (host) await host.close();
    if (!options.services) services.close?.();
    throw error;
  }
}

module.exports = {startUnifiedHost, attachIpv6, createPeerClientResolver, listenServer};
