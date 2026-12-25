'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {execFile, spawn} = require('node:child_process');
const {promisify} = require('node:util');
const {peerBinary} = require('../../native/routepeer/location');

const execute = promisify(execFile);
const profiles = new Set(['djay', 'rekordbox', 'serato', 'traktor', 'virtualdj', 'crossdj']);

function pathKey(file) {
  // Windows can report the 8.3 spelling of a path used to launch a client.
  return process.platform === 'win32' ? fs.realpathSync.native(file).toLowerCase() : file;
}

function registerClients(args) {
  const clients = new Map();
  if (!args.length || args.length % 2) throw new Error('每个曲库配置都需要指定软件名和可执行文件绝对路径');
  for (let i = 0; i < args.length; i += 2) {
    const [profile, file] = args.slice(i, i + 2);
    if (!profiles.has(profile) || !path.isAbsolute(file)) throw new Error('需要支持的软件名和绝对路径');
    const resolved = fs.realpathSync.native(file);
    if (!fs.statSync(resolved).isFile()) throw new Error('请选择应用内的可执行文件');
    fs.accessSync(resolved, fs.constants.X_OK);
    const key = pathKey(resolved);
    if (clients.has(key)) throw new Error('同一个可执行文件只能登记一次');
    clients.set(key, profile);
  }
  return clients;
}

function sendClosedJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  }).end(body);
}

// 复用常驻的 routepeer --daemon 管道，消除每条新 TCP 连接的 fork/exec 开销。
function createPeerResolver(helper) {
  let child = null;
  let buffer = '';
  let closed = false;
  let daemonReplied = false;
  let daemonUnsupported = false;
  const pending = [];

  function failAll(error) {
    while (pending.length) {
      const item = pending.shift();
      clearTimeout(item.timer);
      item.reject(error);
    }
  }

  function retryAllOneShot() {
    while (pending.length) {
      const item = pending.shift();
      clearTimeout(item.timer);
      oneShot(item.remotePort, item.localPort).then(item.resolve, item.reject);
    }
  }

  function ensureDaemon() {
    if (closed || daemonUnsupported) return null;
    if (child && !child.killed && child.exitCode === null && child.stdin.writable) return child;
    const proc = spawn(helper, ['--daemon'], {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
    child = proc;
    buffer = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const item = pending.shift();
        if (!item) continue;
        clearTimeout(item.timer);
        try {
          const parsed = JSON.parse(line);
          daemonReplied = true;
          if (parsed && typeof parsed.path === 'string' && parsed.path) item.resolve(pathKey(parsed.path));
          else item.reject(new Error((parsed && parsed.error) || 'client socket owner unavailable'));
        } catch (err) {
          item.reject(err);
        }
      }
    });
    proc.stderr.resume();
    proc.stdin.on('error', () => {});
    const onStop = (err) => {
      if (child === proc) child = null;
      if (!closed && !daemonReplied) {
        daemonUnsupported = true;
        retryAllOneShot();
        return;
      }
      failAll(err || new Error('peer helper exited'));
    };
    proc.once('error', onStop);
    proc.once('exit', () => onStop());
    return proc;
  }

  async function oneShot(remotePort, localPort) {
    const {stdout} = await execute(helper, [String(remotePort), String(localPort)],
      {windowsHide: true, timeout: 5000, maxBuffer: 65536});
    return pathKey(JSON.parse(stdout));
  }

  function lookup(remotePort, localPort) {
    const proc = ensureDaemon();
    if (!proc) return oneShot(remotePort, localPort);
    return new Promise((resolve, reject) => {
      const entry = {
        remotePort,
        localPort,
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = pending.indexOf(entry);
          if (idx !== -1) pending.splice(idx, 1);
          reject(new Error('peer lookup timeout'));
          try { proc.kill(); } catch {}
        }, 5000),
      };
      pending.push(entry);
      proc.stdin.write(remotePort + ' ' + localPort + '\n', (err) => {
        if (!err) return;
        const idx = pending.indexOf(entry);
        if (idx !== -1) pending.splice(idx, 1);
        clearTimeout(entry.timer);
        oneShot(remotePort, localPort).then(resolve, reject);
      });
    });
  }

  function close() {
    closed = true;
    const proc = child;
    child = null;
    failAll(new Error('router closed'));
    if (proc && proc.exitCode === null) {
      try { proc.stdin.end(); } catch {}
      const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 250);
      if (timer.unref) timer.unref();
    }
  }

  return {lookup, close};
}

function catalogRouter(clients, handlerFor, fallback, bindings, options = {}) {
  const crlFile = options.crlFile || null;
  const dynamic = Boolean(bindings && typeof bindings.current === 'function');
  const handlers = new Map();
  const helper = peerBinary();
  try { fs.accessSync(helper, fs.constants.X_OK); }
  catch { throw new Error('缺少本平台的进程识别程序，请执行 npm run build:router'); }
  if (!dynamic) {
    for (const profile of new Set(clients.values())) {
      handlers.set(profile, handlerFor(profile));
    }
  }
  function handlerForProfile(profile) {
    if (!handlers.has(profile)) handlers.set(profile, handlerFor(profile));
    return handlers.get(profile);
  }

  const resolver = createPeerResolver(helper);
  const connections = new WeakMap();
  async function peerPath(socket) {
    return resolver.lookup(socket.remotePort, socket.localPort);
  }
  async function owner(socket) {
    return clients.get(await peerPath(socket));
  }

  const server = http.createServer(async (req, res) => {
    const socket = req.socket;
    if (!req.url.startsWith('/') || req.url.startsWith('//')) {
      sendClosedJson(res, 400, {code: 'invalid_path', error: '请求路径不合法'});
      return;
    }
    if (socket.remoteAddress !== '127.0.0.1') {
      if (fallback) return fallback(req, res);
      sendClosedJson(res, 403, {code: 'forbidden', error: '拒绝外部来源'});
      return;
    }
    if (crlFile && req.url === '/ca.crl' && (req.method === 'GET' || req.method === 'HEAD')) {
      let der = null;
      try { der = fs.readFileSync(crlFile); } catch {}
      if (!der || !der.length) {
        sendClosedJson(res, 404, {code: 'not_found', error: '请求的资源不存在'});
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/pkix-crl',
        'Content-Length': der.length,
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        Connection: 'close',
      });
      res.end(req.method === 'HEAD' ? undefined : der);
      return;
    }
    if (!connections.has(socket)) connections.set(socket, dynamic ? peerPath(socket) : owner(socket));
    let identity;
    try { identity = await connections.get(socket); }
    catch (error) {
      if (!socket.destroyed) {
        console.error('读取本机连接归属失败：' + (error.stderr?.trim() || error.message));
        if (fallback) return fallback(req, res);
        sendClosedJson(res, 503, {code: 'client_lookup_failed', error: '无法识别本机客户端进程'});
      }
      return;
    }
    if (socket.destroyed) return;
    let profile = identity;
    if (dynamic) {
      const snapshot = bindings.current();
      req.bindingSnapshot = snapshot;
      profile = snapshot.clientForExecutable(identity);
    }
    const handler = dynamic ? (profile ? handlerForProfile(profile) : fallback) : (handlers.get(profile) || fallback);
    if (!handler) {
      sendClosedJson(res, 403, {code: 'forbidden', error: '未登记的应用'});
      return;
    }
    await handler(req, res);
  });
  server.once('close', () => resolver.close());
  return server;
}

async function listenCatalogRouter(clients, handlerFor, options = {}) {
  const port = Number(options.port ?? process.env.BRIDGE_PORT ?? 17650);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('BRIDGE_PORT 无效');
  const server = catalogRouter(clients, handlerFor, options.fallback, options.bindings, {crlFile: options.crlFile});
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

module.exports = {profiles, registerClients, catalogRouter, listenCatalogRouter, createPeerResolver};
