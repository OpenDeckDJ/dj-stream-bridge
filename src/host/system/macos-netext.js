'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const CLIENT_SIGNING_IDS = Object.freeze({
  djay: [
    'com.algoriddim.djay-iphone-free',
    'com.algoriddim.djay-pro-mac',
    'com.algoriddim.djay-pro-2-mac',
  ],
  serato: [
    'com.serato.seratodj',
    'com.serato.seratodjlite',
  ],
  rekordbox: [
    'com.pioneerdj.rekordboxdj',
  ],
  virtualdj: [
    'com.atomixproductions.virtualdj',
  ],
  crossdj: [
    'com.mixvibes.CrossDJiPhone',
    'com.mixvibes.CrossDJ',
    'com.mixvibes.crossdj',
  ],
  traktor: [
    'com.native-instruments.Traktor',
    'com.native-instruments.TraktorPro3',
    'com.native-instruments.TraktorPro4',
  ],
});

const KNOWN_CLIENTS = Object.keys(CLIENT_SIGNING_IDS);
const AUX_SLOT = /^(?:vhost|ext)-/;

function bundlePrefixOf(executablePath) {
  const text = String(executablePath || '').trim();
  if (!text) return null;
  const idx = text.toLowerCase().indexOf('.app/contents/');
  if (idx <= 0) return null;
  return text.slice(0, idx + 5); // includes trailing ".app/"
}

function collectClientExecutableRules(discoveredEntries = []) {
  const byClient = new Map();
  for (const c of KNOWN_CLIENTS) byClient.set(c, new Set());
  for (const item of Array.isArray(discoveredEntries) ? discoveredEntries : []) {
    if (!item?.profile || !item?.file || !byClient.has(item.profile)) continue;
    const set = byClient.get(item.profile);
    set.add(item.file);
    const bundlePrefix = bundlePrefixOf(item.file);
    if (bundlePrefix) set.add(bundlePrefix);
  }
  return byClient;
}

function buildNetExtPolicy({
  bindings = null,
  registry = null,
  discoveredEntries = [],
  clientExtraDomains = null,
  standaloneDomains = [],
  entryPort = 0,
  handshakeToken = '',
  revision = 1,
  enabled = true,
  oauthAssistUntilMs = 0,
} = {}) {
  const exeByClient = collectClientExecutableRules(discoveredEntries);
  const clientRules = [];
  const oauthSet = new Set();

  for (const client of KNOWN_CLIENTS) {
    if (!bindings || typeof bindings.hasClient !== 'function' || !bindings.hasClient(client)) continue;
    const boundList = bindings.list(client).filter((item) => item?.provider);
    if (!boundList.length) continue;

    const extra = typeof clientExtraDomains === 'function' ? (clientExtraDomains(client, boundList) || []) : [];
    const plan = registry && typeof registry.networkPlan === 'function'
      ? registry.networkPlan(bindings, {clients: [client], extraDomains: extra, includeOauthBrowser: true})
      : {interceptDomains: [...extra], oauthBrowserDomains: []};

    // Native-only VirtualDJ slots without virtual-host domains use the C++ OnlineSource plugin directly.
    const onlyNativeVdj = client === 'virtualdj'
      && boundList.every((item) => !AUX_SLOT.test(String(item.slot || '')))
      && !(plan.interceptDomains && plan.interceptDomains.length);
    if (onlyNativeVdj) continue;

    const domains = [...new Set((plan.interceptDomains || []).map((d) => String(d || '').trim().toLowerCase()).filter(Boolean))].sort();
    if (!domains.length) continue;

    for (const d of plan.oauthBrowserDomains || []) {
      const clean = String(d || '').trim().toLowerCase();
      if (clean) oauthSet.add(clean);
    }

    clientRules.push({
      client,
      signingIdentifiers: [...(CLIENT_SIGNING_IDS[client] || [])],
      executablePaths: [...(exeByClient.get(client) || [])].sort(),
      interceptDomains: domains,
    });
  }

  const cleanStandalone = [...new Set((standaloneDomains || []).map((d) => String(d || '').trim().toLowerCase()).filter(Boolean))].sort();
  const allDomains = [...new Set([...clientRules.flatMap((r) => r.interceptDomains), ...cleanStandalone])].sort();

  return {
    policy: {
      schemaVersion: 2,
      revision: Number.isInteger(revision) && revision > 0 ? revision : 1,
      enabled: Boolean(enabled && Number(entryPort) > 0 && allDomains.length > 0),
      entryPort: Number(entryPort) || 0,
      handshakeToken: String(handshakeToken || ''),
      clients: clientRules,
      oauthBrowserDomains: [...oauthSet].sort(),
      standaloneDomains: cleanStandalone,
      oauthAssistUntilMs: Number(oauthAssistUntilMs) || 0,
      excludedSigningIdentifiers: [
        'com.opendeck.djmusicbridge',
        'com.opendeck.djmusicbridge.netext',
        'com.electron.rekordboxagent',
      ],
    },
    domains: allDomains,
  };
}

function defaultSendNetExtRequest(socketPath, payload, timeoutMs = 12000) {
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
      done(Object.assign(new Error('macOS 网络扩展宿主响应超时'), {code: 'NETEXT_TIMEOUT', transient: true}));
    }, timeoutMs);
    timer.unref?.();

    sock.once('error', (err) => {
      done(Object.assign(new Error('无法连接 macOS 网络扩展宿主：' + (err.code || err.message)), {
        code: 'NETEXT_UNAVAILABLE', causeCode: err.code, transient: true,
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
          return done(Object.assign(new Error('网络扩展宿主返回格式无效'), {code: 'NETEXT_BAD_RESPONSE', transient: true}));
        }
        if (parsed.ok === false) {
          const status = parsed.code === 'NEEDS_USER_APPROVAL' || parsed.code === 'NOT_IN_APPLICATIONS' || parsed.code === 'VPN_CONFIG_DENIED' ? 422 : 500;
          return done(Object.assign(new Error(parsed.error || '网络扩展操作未完成'), {
            status,
            code: parsed.code || 'NETEXT_ERROR',
            needsApproval: Boolean(parsed.needsApproval),
            details: parsed,
          }));
        }
        done(null, parsed);
      } catch {
        done(Object.assign(new Error('网络扩展宿主返回内容无法解析'), {code: 'NETEXT_BAD_RESPONSE', transient: true}));
      }
    });
    sock.once('end', () => {
      if (!settled) done(Object.assign(new Error('网络扩展宿主提前关闭连接'), {code: 'NETEXT_UNAVAILABLE', transient: true}));
    });
  });
}

function createMacNetExtClient({
  platform = process.platform,
  stateDir = null,
  rootDir = null,
  socketPath = null,
  sendRequest = defaultSendNetExtRequest,
} = {}) {
  const prefFile = stateDir ? path.join(stateDir, 'netext-preferences.json') : null;

  function readPref() {
    if (!prefFile || !fs.existsSync(prefFile)) return {preferred: false};
    try {
      const data = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
      return {preferred: Boolean(data?.preferred)};
    } catch {
      return {preferred: false};
    }
  }

  function writePref(patch) {
    const next = {...readPref(), ...patch};
    if (prefFile) {
      fs.mkdirSync(path.dirname(prefFile), {recursive: true});
      const tmp = prefFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(next) + '\n', {mode: 0o600});
      fs.renameSync(tmp, prefFile);
    }
    return next;
  }

  function resolveSocket() {
    if (socketPath) return socketPath;
    if (process.env.BRIDGE_NETEXT_SOCK) return process.env.BRIDGE_NETEXT_SOCK;
    const candidates = [
      rootDir ? path.join(rootDir, '.state', 'netext-host.sock') : null,
      stateDir ? path.join(path.dirname(stateDir), 'netext-host.sock') : null,
      stateDir ? path.join(stateDir, 'netext-host.sock') : null,
    ].filter(Boolean);
    return candidates.find((p) => fs.existsSync(p)) || candidates[0] || null;
  }

  async function status() {
    if (platform !== 'darwin') {
      return {
        supported: false,
        available: false,
        preferred: false,
        running: false,
        ready: false,
        extensionApproved: false,
        steps: {appReady: false, extensionApproved: false, proxyConfigured: false, tunnelRunning: false},
      };
    }
    const preferred = readPref().preferred;
    const sock = resolveSocket();
    if (!sock || !fs.existsSync(sock)) {
      return {
        supported: true,
        available: false,
        preferred,
        inApplications: false,
        extensionApproved: false,
        configured: false,
        enabled: false,
        running: false,
        ready: false,
        needsApproval: false,
        tunnelStatus: 'unavailable',
        steps: {appReady: false, extensionApproved: false, proxyConfigured: false, tunnelRunning: false},
        reason: '当前未通过已签名的 DJ Streaming Bridge.app 启动，已自动使用标准 443 网关模式。',
      };
    }
    try {
      const res = await sendRequest(sock, {action: 'status'}, 5000);
      const available = Boolean(res.available);
      const inApplications = Boolean(res.inApplications);
      const needsApproval = Boolean(res.needsApproval);
      const configured = Boolean(res.configured);
      const running = Boolean(res.running);
      const extState = res.systemExtensionState || 'unknown';
      const extensionApproved = typeof res.extensionApproved === 'boolean'
        ? res.extensionApproved
        : Boolean(extState === 'activated' || (configured && !needsApproval));
      return {
        supported: true,
        available,
        preferred,
        inApplications,
        bundlePath: res.bundlePath || null,
        extensionBundleId: res.extensionBundleId || 'com.opendeck.djmusicbridge.netext',
        systemExtensionState: extState,
        extensionApproved,
        needsApproval,
        configured,
        enabled: Boolean(res.enabled),
        tunnelStatus: res.tunnelStatus || 'disconnected',
        running,
        ready: Boolean(available && inApplications && !needsApproval),
        steps: {
          appReady: Boolean(available && inApplications),
          extensionApproved,
          proxyConfigured: configured,
          tunnelRunning: running,
        },
        live: res.live || null,
        lastError: res.lastError || null,
      };
    } catch (err) {
      return {
        supported: true,
        available: false,
        preferred,
        inApplications: false,
        extensionApproved: false,
        configured: false,
        enabled: false,
        running: false,
        ready: false,
        needsApproval: false,
        tunnelStatus: 'error',
        steps: {appReady: false, extensionApproved: false, proxyConfigured: false, tunnelRunning: false},
        lastError: err.message,
      };
    }
  }

  async function shouldUse() {
    if (platform !== 'darwin' || !readPref().preferred) return false;
    const st = await status();
    return Boolean(st.available && st.inApplications && !st.needsApproval);
  }

  async function enable() {
    if (platform !== 'darwin') {
      throw Object.assign(new Error('仅 macOS 支持系统网络扩展透明接管。'), {status: 501, code: 'NETEXT_UNSUPPORTED'});
    }
    const sock = resolveSocket();
    if (!sock || !fs.existsSync(sock)) {
      throw Object.assign(new Error('请通过已签名的 /Applications/DJ Streaming Bridge.app 启动后再开启进程透明接管。'), {
        status: 422, code: 'NETEXT_HOST_UNAVAILABLE',
      });
    }
    const res = await sendRequest(sock, {action: 'activate'}, 30000);
    if (res.needsApproval) {
      const next = await status();
      return {
        status: 'pending_approval',
        needsApproval: true,
        netext: next,
        message: res.message || '请在「系统设置 → 通用 → 登录项与扩展 → 网络扩展」中开启 DJ Streaming Bridge，然后点击「我已允许，继续启用」。',
      };
    }
    writePref({preferred: true});
    const next = await status();
    if (next.needsApproval) {
      writePref({preferred: false});
      return {
        status: 'pending_approval',
        needsApproval: true,
        netext: {...next, preferred: false},
        message: res.message || '请在「系统设置 → 通用 → 登录项与扩展 → 网络扩展」中开启 DJ Streaming Bridge，然后点击「我已允许，继续启用」。',
      };
    }
    return {
      status: 'pass',
      needsApproval: false,
      netext: next,
      message: '已启用 macOS 进程透明接管模式（免改 hosts，不与代理或 TUN 软件冲突）。',
    };
  }

  async function disable() {
    writePref({preferred: false});
    const sock = resolveSocket();
    if (platform === 'darwin' && sock && fs.existsSync(sock)) {
      await sendRequest(sock, {action: 'stop'}, 10000).catch(() => {});
    }
    return {
      status: 'pass',
      netext: await status(),
      message: '已停用进程透明接管，切回标准 443 网关模式。',
    };
  }

  async function start({policy}) {
    const sock = resolveSocket();
    if (!sock || !fs.existsSync(sock)) {
      throw Object.assign(new Error('未检测到 macOS 网络扩展宿主连接'), {status: 503, code: 'NETEXT_UNAVAILABLE'});
    }
    return sendRequest(sock, {action: 'start', policy}, 25000);
  }

  async function updatePolicy({policy}) {
    const sock = resolveSocket();
    if (!sock || !fs.existsSync(sock)) {
      throw Object.assign(new Error('未检测到 macOS 网络扩展宿主连接'), {status: 503, code: 'NETEXT_UNAVAILABLE'});
    }
    return sendRequest(sock, {action: 'updatePolicy', policy}, 10000);
  }

  async function stop() {
    const sock = resolveSocket();
    if (!sock || !fs.existsSync(sock)) return {ok: true, already: true};
    return sendRequest(sock, {action: 'stop'}, 10000);
  }

  async function deactivate() {
    writePref({preferred: false});
    const sock = resolveSocket();
    if (platform !== 'darwin' || !sock || !fs.existsSync(sock)) return {ok: true};
    return sendRequest(sock, {action: 'deactivate'}, 15000).catch(() => ({ok: true}));
  }

  async function openSettings() {
    const sock = resolveSocket();
    if (platform !== 'darwin' || !sock || !fs.existsSync(sock)) {
      throw Object.assign(new Error('当前环境无法调用系统设置面板'), {status: 501, code: 'NETEXT_UNSUPPORTED'});
    }
    return sendRequest(sock, {action: 'openSettings'}, 5000);
  }

  return {
    status,
    shouldUse,
    isPreferred: () => readPref().preferred,
    setPreferred: (preferred) => writePref({preferred: Boolean(preferred)}),
    enable,
    disable,
    start,
    updatePolicy,
    stop,
    deactivate,
    openSettings,
  };
}

module.exports = {
  CLIENT_SIGNING_IDS,
  KNOWN_CLIENTS,
  bundlePrefixOf,
  buildNetExtPolicy,
  createMacNetExtClient,
};
