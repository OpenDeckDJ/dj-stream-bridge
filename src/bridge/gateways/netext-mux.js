'use strict';

const {AsyncLocalStorage} = require('node:async_hooks');
const crypto = require('node:crypto');
const net = require('node:net');
const {Duplex} = require('node:stream');

const MAX_PREFACE_BYTES = 512;
const PREFACE_TIMEOUT_MS = 2500;
const KNOWN_CLIENTS = new Set(['djay', 'rekordbox', 'serato', 'traktor', 'virtualdj', 'crossdj']);

function safeTokenMatch(expected, actual) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(actual || ''), 'utf8');
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createPrefacedStream(socket, als, meta) {
  const stream = new Duplex({
    allowHalfOpen: true,
    read() {
      socket.resume();
    },
    write(chunk, encoding, callback) {
      socket.write(chunk, encoding, callback);
    },
    final(callback) {
      socket.end(callback);
    },
    destroy(err, callback) {
      socket.destroy(err || undefined);
      callback(err || null);
    },
  });

  stream.remoteAddress = socket.remoteAddress;
  stream.remoteFamily = socket.remoteFamily;
  stream.remotePort = socket.remotePort;
  stream.localAddress = socket.localAddress;
  stream.localPort = socket.localPort;
  stream.setTimeout = (ms, cb) => {
    socket.setTimeout(ms, cb);
    return stream;
  };
  stream.setNoDelay = (noDelay) => {
    socket.setNoDelay(noDelay);
    return stream;
  };
  stream.setKeepAlive = (enable, delay) => {
    socket.setKeepAlive(enable, delay);
    return stream;
  };

  socket.on('data', (chunk) => {
    als.run(meta, () => {
      if (!stream.push(chunk)) {
        socket.pause();
      }
    });
  });
  socket.on('end', () => {
    als.run(meta, () => stream.push(null));
  });
  socket.on('error', (err) => {
    als.run(meta, () => stream.destroy(err));
  });
  socket.on('close', () => {
    if (!stream.destroyed) als.run(meta, () => stream.destroy());
  });

  return stream;
}

/**
 * Multiplexes authenticated DJB1 client-metadata prefaces from the macOS
 * TransparentProxyProvider System Extension onto an existing https.Server.
 *
 * Wire format sent by TransparentProxyProvider before raw TLS ClientHello:
 *   DJB1 <handshakeToken> <clientOrDash> <signingIdOrDash> <targetHost>\r\n
 */
function createNetExtTlsMux({httpsServer, handshakeToken, log = null} = {}) {
  if (!httpsServer || typeof httpsServer.emit !== 'function') {
    throw new Error('createNetExtTlsMux requires an httpsServer instance');
  }
  if (!handshakeToken || String(handshakeToken).length < 16) {
    throw new Error('createNetExtTlsMux requires a non-empty handshakeToken');
  }

  const als = new AsyncLocalStorage();
  const sockets = new Set();

  const onSecureConnection = (tlsSocket) => {
    const meta = als.getStore();
    if (meta) {
      tlsSocket._bridgeNetextClient = meta.client;
      tlsSocket._bridgeNetextSigningId = meta.signingId;
      tlsSocket._bridgeNetextTargetHost = meta.targetHost;
    }
  };
  httpsServer.on('secureConnection', onSecureConnection);

  const server = net.createServer({allowHalfOpen: true}, (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));

    let buf = Buffer.alloc(0);
    let handedOff = false;

    const timer = setTimeout(() => {
      if (!handedOff) {
        socket.destroy();
      }
    }, PREFACE_TIMEOUT_MS);
    timer.unref?.();

    const failAndClose = (reason) => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      if (typeof log === 'function') log('[netext-mux] rejected: ' + reason);
      socket.destroy();
    };

    const onData = (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const nl = buf.indexOf('\r\n');
      if (nl === -1) {
        if (buf.length > MAX_PREFACE_BYTES) {
          failAndClose('preface_too_long');
        }
        return;
      }

      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.pause();

      const line = buf.subarray(0, nl).toString('utf8');
      const rest = buf.subarray(nl + 2);
      const parts = line.split(' ');
      if (parts.length < 5 || parts[0] !== 'DJB1') {
        return failAndClose('bad_magic');
      }
      const [, tok, rawClient, rawSigningId, rawHost] = parts;
      if (!safeTokenMatch(handshakeToken, tok)) {
        return failAndClose('bad_token');
      }

      const meta = {
        client: rawClient && rawClient !== '-' && KNOWN_CLIENTS.has(rawClient) ? rawClient : null,
        signingId: rawSigningId && rawSigningId !== '-' ? rawSigningId : null,
        targetHost: rawHost && rawHost !== '-' ? rawHost : null,
      };
      const wrapped = createPrefacedStream(socket, als, meta);
      handedOff = true;

      als.run(meta, () => {
        httpsServer.emit('connection', wrapped);
        if (rest.length > 0) {
          wrapped.push(rest);
        }
      });
      socket.resume();
    };

    socket.on('data', onData);
    socket.on('error', () => {
      clearTimeout(timer);
    });
  });

  async function listen(host = '127.0.0.1', port = 0) {
    await new Promise((resolve, reject) => {
      const onErr = (err) => { server.removeListener('listening', onOk); reject(err); };
      const onOk = () => { server.removeListener('error', onErr); resolve(); };
      server.once('error', onErr);
      server.listen(port, host, onOk);
    });
    return server.address().port;
  }

  async function close({force = false} = {}) {
    httpsServer.removeListener('secureConnection', onSecureConnection);
    if (force) {
      for (const sock of sockets) {
        try { sock.destroy(); } catch {}
      }
      sockets.clear();
    }
    if (!server.listening) return;
    await new Promise((resolve) => server.close(() => resolve()));
  }

  function resolveClient(req) {
    const sock = req?.socket;
    if (sock && Object.hasOwn(sock, '_bridgeNetextClient')) {
      return sock._bridgeNetextClient;
    }
    const meta = als.getStore();
    return meta ? meta.client : null;
  }

  return {
    server,
    listen,
    close,
    resolveClient,
    port: () => (server.listening ? server.address()?.port || 0 : 0),
  };
}

module.exports = {createNetExtTlsMux};
