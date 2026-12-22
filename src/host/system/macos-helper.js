'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');

const execFileAsync = promisify(execFile);

function resolveMacHelperBinary(platform = process.platform) {
  if (platform !== 'darwin') return null;
  try {
    const {macHelperBinary} = require('../../../native/helper/macos/location');
    return typeof macHelperBinary === 'function' ? macHelperBinary(platform) : null;
  } catch (error) {
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

const HELPER_LABEL = 'com.opendeck.dj-music-bridge.helper';
const HELPER_PROTOCOL = 1;
const HELPER_PLIST = '/Library/LaunchDaemons/com.opendeck.dj-music-bridge.helper.plist';
const HELPER_BIN = '/Library/PrivilegedHelperTools/com.opendeck.dj-music-bridge.helper';
const HELPER_CONFIG = '/Library/PrivilegedHelperTools/com.opendeck.dj-music-bridge.helper.json';
const HELPER_SOCKET = '/var/run/dj-music-bridge-helper.sock';
const HELPER_LOG = '/var/log/dj-music-bridge-helper.log';

const shellQuote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function sha256File(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

function buildLaunchDaemonPlist({label = HELPER_LABEL, binPath = HELPER_BIN, logPath = HELPER_LOG} = {}) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>' + esc(label) + '</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>' + esc(binPath) + '</string>',
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardErrorPath</key>',
    '  <string>' + esc(logPath) + '</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

async function defaultRunDarwinAdmin(scriptBody, stateDir) {
  const dir = stateDir || require('node:os').tmpdir();
  const tmp = path.join(dir, '.helper-admin-' + process.pid + '-' + Date.now() + '.sh');
  await fsp.mkdir(dir, {recursive: true});
  await fsp.writeFile(tmp, '#!/bin/bash\nset -euo pipefail\n' + scriptBody + '\n', {mode: 0o700});
  try {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      await execFileAsync('/bin/bash', [tmp], {timeout: 180000});
    } else {
      await execFileAsync('/usr/bin/osascript', ['-e',
        'on run argv\ndo shell script "/bin/bash " & quoted form of (item 1 of argv) with administrator privileges\nend run', tmp],
      {timeout: 180000});
    }
  } catch (err) {
    const msg = String(err?.stderr || err?.message || '');
    if (/canceled|cancelled|-128|user interaction/i.test(msg)) {
      throw Object.assign(new Error('未完成管理员授权。您仍可直接使用原有的密码授权方式启动网关。'), {
        status: 422, code: 'HELPER_AUTH_DENIED',
      });
    }
    throw err;
  } finally {
    await fsp.rm(tmp, {force: true}).catch(() => {});
  }
}

function sendUnixRequest(socketPath, payload, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = '';
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      if (err) reject(err);
      else resolve(value);
    };
    const sock = net.createConnection({path: socketPath});
    const timer = setTimeout(() => {
      done(Object.assign(new Error('免密助手响应超时'), {code: 'HELPER_UNAVAILABLE', transient: true}));
    }, timeoutMs);
    timer.unref?.();

    sock.once('error', (err) => {
      done(Object.assign(new Error('无法连接免密助手：' + (err.code || err.message)), {
        code: 'HELPER_UNAVAILABLE', causeCode: err.code, transient: true,
      }));
    });
    sock.once('connect', () => {
      sock.write(JSON.stringify(payload) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl).trim();
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object') {
          return done(Object.assign(new Error('免密助手返回格式无效'), {code: 'HELPER_UNAVAILABLE', transient: true}));
        }
        if (parsed.ok === false) {
          const status = parsed.code === 'PORT_IN_USE' ? 409
            : parsed.code === 'DOMAIN_SCOPE' || parsed.code === 'BAD_REQUEST' ? 422
              : parsed.code === 'FORBIDDEN' || parsed.code === 'FORBIDDEN_PORT' || parsed.code === 'FORBIDDEN_TARGET' ? 403
                : 500;
          return done(Object.assign(new Error(parsed.error || '免密助手请求失败'), {
            status, code: parsed.code || 'HELPER_ERROR',
          }));
        }
        done(null, parsed);
      } catch {
        done(Object.assign(new Error('免密助手返回内容无法解析'), {code: 'HELPER_UNAVAILABLE', transient: true}));
      }
    });
    sock.once('end', () => {
      if (!settled) done(Object.assign(new Error('免密助手提前关闭连接'), {code: 'HELPER_UNAVAILABLE', transient: true}));
    });
  });
}

function createPersistentLookupClient(socketPath) {
  let sock = null;
  let connecting = false;
  let closed = false;
  let buf = '';
  const queue = [];

  function flushError() {
    while (queue.length) {
      const item = queue.shift();
      clearTimeout(item.timer);
      item.resolve(null);
    }
  }

  function dropSocket() {
    if (sock) {
      try { sock.destroy(); } catch {}
      sock = null;
    }
    connecting = false;
    buf = '';
    flushError();
  }

  function pump() {
    if (closed || !queue.length) return;
    if (sock && !connecting) {
      for (const item of queue) {
        if (item.sent) continue;
        item.sent = true;
        try {
          sock.write(JSON.stringify({op: 'lookup', localPort: item.localPort}) + '\n');
        } catch {
          dropSocket();
          return;
        }
      }
      return;
    }
    if (connecting) return;
    connecting = true;
    const conn = net.createConnection({path: socketPath});
    sock = conn;
    conn.once('connect', () => {
      if (conn !== sock || closed) { try { conn.destroy(); } catch {} return; }
      connecting = false;
      pump();
    });
    conn.on('data', (chunk) => {
      if (conn !== sock) return;
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        const item = queue.shift();
        if (!item) continue;
        clearTimeout(item.timer);
        try {
          const parsed = JSON.parse(line);
          item.resolve(parsed?.ok && typeof parsed.path === 'string' && parsed.path ? parsed.path : null);
        } catch {
          item.resolve(null);
        }
      }
    });
    conn.once('error', () => { if (conn === sock) dropSocket(); });
    conn.once('close', () => { if (conn === sock) dropSocket(); });
  }

  return {
    lookupPeer(localPort) {
      if (closed || !Number.isInteger(localPort) || localPort <= 0 || localPort > 65535) return Promise.resolve(null);
      return new Promise((resolve) => {
        const item = {localPort, sent: false, resolve, timer: null};
        item.timer = setTimeout(() => {
          const idx = queue.indexOf(item);
          if (idx >= 0) queue.splice(idx, 1);
          resolve(null);
        }, 1200);
        item.timer.unref?.();
        queue.push(item);
        pump();
      });
    },
    close() {
      closed = true;
      dropSocket();
    },
  };
}

function createMacHelperClient(options = {}) {
  const platform = options.platform || process.platform;
  const label = options.label || HELPER_LABEL;
  const socketPath = options.socketPath || HELPER_SOCKET;
  const plistPath = options.plistPath || HELPER_PLIST;
  const binPath = options.binPath || HELPER_BIN;
  const configPath = options.configPath || HELPER_CONFIG;
  const logPath = options.logPath || HELPER_LOG;
  const sourceBinPath = options.sourceBinPath !== undefined ? options.sourceBinPath : resolveMacHelperBinary(platform);
  const stateDir = options.stateDir || null;
  const version = options.version || '1.0.0';
  const installReadyTimeoutMs = Number.isFinite(options.installReadyTimeoutMs) ? options.installReadyTimeoutMs : 4500;
  const runAdmin = options.runAdmin || ((script) => defaultRunDarwinAdmin(script, stateDir));

  async function ping({timeoutMs = 450} = {}) {
    if (platform !== 'darwin') return null;
    try {
      const resp = await sendUnixRequest(socketPath, {op: 'ping'}, timeoutMs);
      return resp?.ok ? resp : null;
    } catch {
      return null;
    }
  }

  async function isReady() {
    const p = await ping();
    return Boolean(p && p.protocol === HELPER_PROTOCOL);
  }

  const normalizeExtra = (list) => [...new Set(
    (Array.isArray(list) ? list : [])
      .map((d) => String(d || '').trim().toLowerCase())
      .filter((d) => /^[a-z0-9.-]+$/.test(d)),
  )].sort();

  async function status({extraDomains = []} = {}) {
    if (platform !== 'darwin') {
      return {
        supported: false, available: false, installed: false, running: false, ready: false,
        needsUpdate: false, gatewayRunning: false, port: null, domains: [], extraDomains: [], protocol: null, version: null, label,
      };
    }
    const available = Boolean(sourceBinPath && fs.existsSync(sourceBinPath));
    const installed = fs.existsSync(plistPath) || fs.existsSync(binPath);
    const p = await ping();
    const running = Boolean(p?.ok);
    const protocolMatch = Boolean(running && p.protocol === HELPER_PROTOCOL);
    const helperExtra = normalizeExtra(p?.extraDomains);
    let needsUpdate = false;
    if (installed && available && fs.existsSync(binPath)) {
      const srcHash = sha256File(sourceBinPath);
      const dstHash = sha256File(binPath);
      if (srcHash && dstHash && srcHash !== dstHash) needsUpdate = true;
    }
    if (running && !protocolMatch) needsUpdate = true;
    return {
      supported: true,
      available,
      installed,
      running,
      ready: protocolMatch,
      needsUpdate,
      gatewayRunning: Boolean(p?.running),
      hostsManaged: Boolean(p?.hostsManaged),
      port: p?.port || null,
      domains: Array.isArray(p?.domains) ? p.domains : [],
      extraDomains: helperExtra,
      protocol: p?.protocol || null,
      version: p?.version || null,
      bundledVersion: version,
      label,
    };
  }

  async function start({port = 443, targetPort, domains, ownerPid = process.pid}) {
    if (platform !== 'darwin') throw Object.assign(new Error('仅 macOS 支持免密助手'), {status: 501, code: 'HELPER_UNSUPPORTED'});
    return sendUnixRequest(socketPath, {op: 'start', port, targetPort, domains, ownerPid}, 12000);
  }

  async function stop() {
    if (platform !== 'darwin') return {ok: true, running: false};
    return sendUnixRequest(socketPath, {op: 'stop'}, 10000);
  }

  async function hostsOff() {
    if (platform !== 'darwin') return {ok: true, hostsManaged: false};
    return sendUnixRequest(socketPath, {op: 'hosts_off'}, 10000);
  }

  function createLookupClient() {
    return createPersistentLookupClient(socketPath);
  }

  async function install({legacyPid = null, legacyPidFile = null, extraDomains = []} = {}) {
    if (platform !== 'darwin') {
      throw Object.assign(new Error('仅 macOS 支持免密助手。'), {status: 501, code: 'HELPER_UNSUPPORTED'});
    }
    if (!sourceBinPath || !fs.existsSync(sourceBinPath)) {
      throw Object.assign(new Error('当前安装包中未包含 macOS 免密助手程序，请继续使用原有密码授权方式。'), {
        status: 501, code: 'HELPER_UNSUPPORTED',
      });
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const gid = typeof process.getgid === 'function' ? process.getgid() : 0;
    const workDir = stateDir || require('node:os').tmpdir();
    await fsp.mkdir(workDir, {recursive: true});
    const stamp = process.pid + '-' + Date.now();
    const cfgTmp = path.join(workDir, '.helper-cfg-' + stamp + '.json');
    const plistTmp = path.join(workDir, '.helper-plist-' + stamp + '.plist');
    const extra = normalizeExtra(extraDomains);
    const cfgPayload = extra.length ? {ownerUid: uid, version, extraDomains: extra} : {ownerUid: uid, version};
    await fsp.writeFile(cfgTmp, JSON.stringify(cfgPayload, null, 2) + '\n', {mode: 0o644});
    await fsp.writeFile(plistTmp, buildLaunchDaemonPlist({label, binPath, logPath}), {mode: 0o644});

    const legacyCleanup = [];
    if (Number.isInteger(legacyPid) && legacyPid > 1) {
      legacyCleanup.push(
        'if kill -0 ' + legacyPid + ' 2>/dev/null; then kill -TERM ' + legacyPid + ' 2>/dev/null || true; '
        + 'for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 ' + legacyPid + ' 2>/dev/null || break; sleep 0.2; done; '
        + 'kill -KILL ' + legacyPid + ' 2>/dev/null || true; fi',
      );
    }
    if (typeof legacyPidFile === 'string' && legacyPidFile && (!stateDir || path.resolve(legacyPidFile).startsWith(path.resolve(stateDir) + path.sep))) {
      legacyCleanup.push('rm -f ' + shellQuote(legacyPidFile));
    }
    if (uid > 0) {
      const ownerSpec = uid + ':' + gid;
      const tmpBase = require('node:os').tmpdir();
      for (const dirToFix of [
        stateDir,
        path.join(tmpBase, 'dj-bridge-hls'),
        path.join(tmpBase, 'dj-bridge-gateway'),
      ]) {
        if (dirToFix) {
          legacyCleanup.push('if [ -d ' + shellQuote(dirToFix) + ' ]; then chown -R ' + ownerSpec + ' ' + shellQuote(dirToFix) + ' 2>/dev/null || true; fi');
        }
      }
    }

    const script = [
      ...legacyCleanup,
      'mkdir -p ' + shellQuote(path.dirname(binPath)) + ' ' + shellQuote(path.dirname(plistPath)),
      '/bin/launchctl bootout system/' + label + ' 2>/dev/null || true',
      'cp ' + shellQuote(sourceBinPath) + ' ' + shellQuote(binPath + '.tmp'),
      '/usr/bin/xattr -d com.apple.quarantine ' + shellQuote(binPath + '.tmp') + ' 2>/dev/null || true',
      'chown root:wheel ' + shellQuote(binPath + '.tmp'),
      'chmod 0755 ' + shellQuote(binPath + '.tmp'),
      'mv -f ' + shellQuote(binPath + '.tmp') + ' ' + shellQuote(binPath),
      'cp ' + shellQuote(cfgTmp) + ' ' + shellQuote(configPath + '.tmp'),
      'chown root:wheel ' + shellQuote(configPath + '.tmp'),
      'chmod 0644 ' + shellQuote(configPath + '.tmp'),
      'mv -f ' + shellQuote(configPath + '.tmp') + ' ' + shellQuote(configPath),
      'cp ' + shellQuote(plistTmp) + ' ' + shellQuote(plistPath + '.tmp'),
      'chown root:wheel ' + shellQuote(plistPath + '.tmp'),
      'chmod 0644 ' + shellQuote(plistPath + '.tmp'),
      'mv -f ' + shellQuote(plistPath + '.tmp') + ' ' + shellQuote(plistPath),
      '/bin/launchctl enable system/' + label + ' 2>/dev/null || true',
      '/bin/launchctl bootstrap system ' + shellQuote(plistPath),
      '/bin/launchctl kickstart -k system/' + label + ' 2>/dev/null || true',
    ].join('\n');

    try {
      await runAdmin(script);
    } finally {
      await fsp.rm(cfgTmp, {force: true}).catch(() => {});
      await fsp.rm(plistTmp, {force: true}).catch(() => {});
    }

    const deadline = Date.now() + installReadyTimeoutMs;
    let st = await status();
    while (!st.ready && Date.now() < deadline) {
      await delay(150);
      st = await status();
    }
    return {
      status: st.ready ? 'pass' : 'pending',
      helper: st,
      message: st.ready
        ? 'macOS 免密助手已安装并运行。后续开关 443 网关、切换曲库与退出还原 hosts 不再反复询问密码。'
        : '免密助手已写入系统，但 macOS 尚未允许其后台运行。请前往「系统设置 → 通用 → 登录项与扩展」放行后刷新；在此之前您仍可正常使用密码弹窗。',
    };
  }

  async function uninstall() {
    if (platform !== 'darwin') {
      return {status: 'skipped', already: true, helper: await status()};
    }
    await stop().catch(() => {});
    const anyFile = [plistPath, binPath, configPath, socketPath].some((p) => fs.existsSync(p));
    if (!anyFile) {
      return {status: 'pass', already: true, helper: await status()};
    }
    const script = [
      '/bin/launchctl bootout system/' + label + ' 2>/dev/null || true',
      'rm -f ' + [plistPath, binPath, binPath + '.tmp', configPath, configPath + '.tmp', socketPath, logPath].map(shellQuote).join(' '),
    ].join('\n');
    await runAdmin(script);
    const st = await status();
    return {
      status: 'pass',
      uninstalled: true,
      helper: st,
      message: '已彻底卸载 macOS 免密助手。后续开关 443 网关将自动回退为系统密码授权。',
    };
  }

  return {
    label,
    socketPath,
    plistPath,
    binPath,
    ping,
    isReady,
    status,
    start,
    stop,
    hostsOff,
    createLookupClient,
    install,
    uninstall,
  };
}

module.exports = {
  HELPER_LABEL,
  HELPER_PROTOCOL,
  HELPER_PLIST,
  HELPER_BIN,
  HELPER_CONFIG,
  HELPER_SOCKET,
  HELPER_LOG,
  buildLaunchDaemonPlist,
  createMacHelperClient,
};
