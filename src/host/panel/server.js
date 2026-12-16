'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {randomBytes, randomUUID} = require('node:crypto');
const {discoverEntryModules} = require('../entries');
const {installedPluginsInDir, installPluginBuffer} = require('../plugins');
const {createAudioSettingsStore} = require('../catalog/audio-settings');
const {createSlotAccountsStore} = require('../accounts/slot-accounts');

const BODY_LIMIT = 64 * 1024;
const PLUGIN_UPLOAD_LIMIT = 2 * 1024 * 1024;
const STATIC_TYPES = {'index.html': 'text/html; charset=utf-8', 'style.css': 'text/css; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8'};
const SENSITIVE_KEY = /cookie|token|password|secret|authorization|credential|private.?key|set-cookie/i;
const CLIENT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PROVIDER_NAME = /^[a-z0-9][a-z0-9-]{1,31}$/;
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
};

const inside = (file, root) => { const t = path.resolve(file), b = path.resolve(root); return t === b || t.startsWith(b + path.sep); };

function redactDiagnostics(value, depth = 0) {
  if (depth > 6) return null;
  if (Array.isArray(value)) return value.map((i) => redactDiagnostics(i, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (!SENSITIVE_KEY.test(k)) out[k] = redactDiagnostics(v, depth + 1);
    return out;
  }
  if (typeof value !== 'string') return value;
  if (value.includes('-----BEGIN ') && value.includes('PRIVATE KEY')) return '[redacted]';
  if (/^https?:\/\//i.test(value)) return '[redacted-url]';
  return /^\/Users\/|^\/home\/|^[A-Za-z]:\\Users\\/.test(value) ? '[path]' : value;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function createDiskCache(root, activeFiles) {
  const files = (scope) => {
    const dir = path.join(root, scope);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).map((n) => path.join(dir, n)).filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
  };
  const bytes = (list) => list.reduce((sum, f) => sum + fs.statSync(f).size, 0);
  return {
    status() {
      const audio = files('audio'), catalog = files('catalog');
      return {audioBytes: bytes(audio), catalogBytes: bytes(catalog), audioEntries: audio.length, catalogEntries: catalog.length};
    },
    async clear(scope) {
      if (!['audio', 'catalog', 'all'].includes(scope)) throw Object.assign(new Error('缓存范围无效'), {status: 422, code: 'INVALID_SCOPE'});
      const active = new Set((await activeFiles()).flatMap((i) => [path.resolve(String(i)), path.basename(String(i))]));
      const result = {removedBytes: 0, removedEntries: 0, skippedActive: 0, failedEntries: 0};
      for (const name of scope === 'all' ? ['audio', 'catalog'] : [scope]) {
        for (const file of files(name)) {
          if (active.has(path.resolve(file)) || active.has(path.basename(file))) { result.skippedActive += 1; continue; }
          try { result.removedBytes += fs.statSync(file).size; fs.rmSync(file, {force: true}); result.removedEntries += 1; }
          catch { result.failedEntries += 1; }
        }
      }
      return result;
    },
  };
}

const publicClient = (c) => ({
  clientId: c.clientId, displayName: c.displayName || c.clientId, version: c.version || null,
  versions: Array.isArray(c.versions) ? c.versions : [], installCount: Number.isInteger(c.installCount) ? c.installCount : 1,
  architecture: c.architecture || null, running: Boolean(c.running), edition: c.edition || 'unknown',
  pluginState: c.pluginState || 'not_tested', availableModes: c.availableModes || [],
});

function createPanelServer(options = {}) {
  const launchToken = randomBytes(32).toString('base64url');
  const launchTokens = new Set([launchToken]);
  const sessions = new Map(), streams = new Set(), events = [];
  const staticDir = options.staticDir || path.join(__dirname, 'public');
  const integration = options.integration || {}, recovery = options.recovery || null;
  const bindings = options.bindings || {
    snapshot: () => ({revision: 0, clients: []}),
    write: async () => { throw Object.assign(new Error('当前没有可切换的槽位'), {status: 404, code: 'SLOT_NOT_FOUND'}); },
  };
  const registry = options.registry || discoverEntryModules();
  const networkPlan = options.networkPlan || (() => registry.networkPlan(bindings.snapshot()));
  const accounts = options.accounts || {list: () => [], logout: async () => ({affected: []})};
  const audioSettings = options.audioSettings || createAudioSettingsStore(
    options.audioSettingsFile || (options.stateDir ? path.join(options.stateDir, 'audio-settings.json') : null),
  );
  const slotAccounts = options.slotAccounts || createSlotAccountsStore(
    options.slotAccountsFile || (options.stateDir ? path.join(options.stateDir, 'slot-accounts.json') : null),
  );
  const gateway = options.gateway || {
    status: async () => {
      const network = networkPlan();
      return {
        supported: false, running: false, managedByPanel: false, external: false, elevated: false,
        pid: null, port: 443, hostsManaged: false, domains: network?.interceptDomains || [],
        needsGateway: Boolean(network?.needsHosts), reason: '当前模式不含流媒体替换网关',
      };
    },
    start: async () => { throw Object.assign(new Error('当前模式不支持启动流媒体替换网关'), {status: 501, code: 'GATEWAY_UNSUPPORTED'}); },
    stop: async () => ({status: 'pass', already: true}),
  };
  const cache = options.cache || createDiskCache(
    options.cacheRoot || path.join(options.stateDir || path.join(__dirname, '..', '.state'), 'cache'),
    async () => (typeof options.activeFiles === 'function' ? options.activeFiles() : []),
  );
  let discovered = [], selected = [], lastCert = null, lastPlugin = null, lastHealth = null, boundPort = 0;

  function note(entry) {
    const safe = redactDiagnostics({at: Date.now(), ...entry});
    events.push(safe);
    if (events.length > 200) events.shift();
    const payload = 'data: ' + JSON.stringify(safe) + '\n\n';
    for (const s of streams) s.write(payload);
  }

  function plan() {
    const chosen = discovered.filter((c) => selected.includes(c.clientId));
    const nativeOnly = chosen.length > 0 && chosen.every((c) => c.clientId === 'virtualdj' && c.edition === 'pro');
    const certTrusted = lastCert?.systemTrusted === true;
    const network = networkPlan();
    const skipReason = nativeOnly ? '纯 VirtualDJ Pro 模式跳过系统信任' : '当前绑定无需配置证书或 hosts';
    const certStatus = certTrusted && !nativeOnly ? 'pass'
      : !network.needsCert ? 'skipped'
        : lastCert?.status === 'fail' && lastCert.filesPresent ? 'fail' : 'pending';
    const healthChecks = Array.isArray(lastHealth?.checks) ? lastHealth.checks : [];
    const healthFails = healthChecks.filter((i) => i?.status === 'fail');
    const healthStatus = !healthChecks.length ? 'pending' : healthFails.length ? 'fail' : 'pass';
    const signedInCount = (accounts.list() || []).filter((i) => i?.signedIn).length;
    const steps = [
      {id: 'discover', title: '选择你使用的 DJ 软件', status: chosen.length ? 'pass' : 'pending'},
      {id: 'certificate', title: '准备所需组件', status: certStatus, reason: certStatus === 'skipped' ? skipReason : certTrusted ? '本地根证书已通过系统信任验证' : null},
      {id: 'health', title: '检查连接与插件', status: healthStatus, reason: healthFails.length ? '还有 ' + healthFails.length + ' 项未通过，请查看下方提示或自检页' : null},
      {id: 'login', title: '登录音乐账号，播放第一首歌', status: signedInCount > 0 ? 'pass' : 'pending'},
    ];
    const next = steps.find((s) => s.status !== 'pass' && s.status !== 'skipped');
    return {
      selected, networkPlan: network,
      certificate: certStatus === 'pending' || certStatus === 'fail' ? 'required' : certStatus,
      plugin: chosen.some((c) => c.clientId === 'virtualdj') ? (lastPlugin?.state === 'installed' ? 'pass' : 'required') : 'skipped',
      certTrusted, certFingerprint: lastCert?.fingerprint || null, signedInCount,
      nextStep: next ? next.id : 'done',
      reason: certStatus === 'skipped' ? skipReason : certTrusted ? '本地根证书已就绪，可直接进入下一步。' : null,
      steps,
    };
  }

  function send(res, status, payload, extra) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...extra});
    res.end(body);
  }
  const ok = (res, data, status = 200) => send(res, status, {ok: true, data, requestId: randomUUID()});
  const fail = (res, status, code, message, retryable = false) => send(res, status, {ok: false, error: {code, message, retryable}, requestId: randomUUID()});
  const expectedHost = () => '127.0.0.1:' + boundPort;

  async function jsonBody(req, limit = BODY_LIMIT) {
    if (Number(req.headers['content-length'] || 0) > limit) throw Object.assign(new Error('请求正文过大'), {status: 413, code: 'BODY_TOO_LARGE'});
    const raw = await new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        if ((size += c.length) > limit) { reject(Object.assign(new Error('请求正文过大'), {status: 413, code: 'BODY_TOO_LARGE'})); req.destroy(); }
        else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
    if (!raw.length) return {};
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw Object.assign(new Error('需要 JSON 正文'), {status: 415, code: 'UNSUPPORTED_TYPE'});
    try { return JSON.parse(raw.toString('utf8')); } catch { throw Object.assign(new Error('JSON 无法解析'), {status: 400, code: 'BAD_JSON'}); }
  }

  function authorize(req, write) {
    if (req.headers.host !== expectedHost()) return {status: 403, code: 'BAD_HOST', message: '仅允许本机面板地址'};
    const site = req.headers['sec-fetch-site'];
    if (site === 'cross-site') return {status: 403, code: 'BAD_ORIGIN', message: '已拒绝跨站请求'};
    const sid = parseCookies(req.headers.cookie).panel_session;
    const session = sid && sessions.has(sid) ? {sid, ...sessions.get(sid)} : null;
    if (!session) return {status: 401, code: 'NO_SESSION', message: '请从本机启动地址重新进入'};
    if (!write) return {session};
    if (req.headers.origin !== 'http://' + expectedHost() || site !== 'same-origin') return {status: 403, code: 'BAD_ORIGIN', message: '来源校验失败'};
    if (req.headers['x-panel-csrf'] !== session.csrf) return {status: 403, code: 'BAD_CSRF', message: '缺少或错误的校验值'};
    return {session};
  }

  function bindingsView() {
    const base = bindings.snapshot() || {revision: 0, clients: []};
    const byClient = new Map((base.clients || []).map((i) => [i.client, {...i, slots: Array.isArray(i.slots) ? i.slots.map((s) => ({...s})) : []}]));
    for (const clientId of selected.length ? selected : discovered.map((i) => i.clientId)) {
      const meta = discovered.find((i) => i.clientId === clientId);
      if (!byClient.has(clientId)) {
        byClient.set(clientId, {client: clientId, displayName: meta?.displayName || clientId, slots: [{slot: 'one', providerId: null}, {slot: 'two', providerId: null}]});
      } else {
        const entry = byClient.get(clientId);
        if (meta && !entry.displayName) entry.displayName = meta.displayName;
        for (const s of ['one', 'two']) if (!entry.slots.some((x) => x.slot === s)) entry.slots.push({slot: s, providerId: null});
      }
    }
    for (const entry of byClient.values()) {
      const slotMeta = bindings.slotMeta?.(entry.client) || registry.slotMetaFor(entry.client);
      for (const s of entry.slots) {
        const info = slotMeta[s.slot];
        if (info) { s.label = info.label; s.detail = info.detail || null; }
        s.accountConfig = slotAccounts.get(entry.client, s.slot);
      }
    }
    const providerMap = new Map();
    for (const item of bindings.providers?.() || []) {
      if (typeof item === 'string') providerMap.set(item, item);
      else if (item?.id) providerMap.set(item.id, item.displayName || item.id);
    }
    for (const acc of accounts.list() || []) {
      if (acc?.providerId && !providerMap.has(acc.providerId)) providerMap.set(acc.providerId, acc.displayName || acc.providerId);
    }
    const installed = options.pluginsDir
      ? installedPluginsInDir(options.pluginsDir).map(({id, displayName, fileName, size, updatedAt}) => ({id, displayName, fileName, size, updatedAt}))
      : [];
    for (const item of installed) {
      if (!providerMap.has(item.id)) providerMap.set(item.id, item.displayName || item.id);
    }
    return {
      revision: base.revision || 0, clients: [...byClient.values()],
      providers: [...providerMap.keys()],
      providerOptions: [...providerMap.entries()].map(([id, displayName]) => ({id, displayName})),
      installedPlugins: installed,
      slotAccounts: slotAccounts.getAll(),
      pluginsDir: options.pluginsDir || null,
    };
  }

  async function saveBindings(res, client, slots, expectedRevision, singleSlot, slotAccountsPatch) {
    if (!Number.isInteger(expectedRevision)) return fail(res, 422, 'REVISION_REQUIRED', '需要当前版本号', true);
    const entries = Object.entries(slots);
    if (!entries.length) return fail(res, 422, 'BAD_PROVIDER', '缺少要保存的槽位配置');
    for (const [s, p] of entries) {
      if (!CLIENT_NAME.test(s) || !(p === null || (typeof p === 'string' && PROVIDER_NAME.test(p)))) return fail(res, 422, 'BAD_PROVIDER', '槽位目标无效');
    }
    if (bindings.snapshot().revision !== expectedRevision) return fail(res, 409, 'REVISION_MISMATCH', '设置已更新，请刷新后重试', true);
    let saved;
    if (singleSlot) {
      saved = await bindings.write(client, singleSlot, slots[singleSlot], expectedRevision);
      note({kind: 'binding', client, slot: singleSlot, bound: slots[singleSlot] !== null});
    } else if (typeof bindings.writeClient === 'function') {
      saved = await bindings.writeClient(client, slots, expectedRevision);
      note({kind: 'binding', client, count: entries.length});
    } else {
      let rev = expectedRevision;
      for (const [s, p] of entries) rev = (await bindings.write(client, s, p, rev))?.revision || rev + 1;
      saved = {revision: rev, client, slots};
      note({kind: 'binding', client, count: entries.length});
    }
    if (slotAccountsPatch && typeof slotAccountsPatch === 'object' && !Array.isArray(slotAccountsPatch)) {
      slotAccounts.setClient(client, slotAccountsPatch);
    }
    return ok(res, saved || bindings.snapshot());
  }

  async function handleApi(req, res, url) {
    const auth = authorize(req, req.method !== 'GET' && req.method !== 'HEAD');
    if (auth.status) return fail(res, auth.status, auth.code, auth.message, auth.status === 409);
    const r = url.pathname, m = req.method;

    if (m === 'GET' && r === '/panel/v1/bootstrap') return ok(res, {csrfToken: auth.session.csrf, wizard: plan(), environment: {platform: process.platform, panelPort: boundPort}});
    if (m === 'GET' && r === '/panel/v1/overview') return ok(res, {clients: discovered.map(publicClient), health: lastHealth, playback: {active: options.activeReaders?.() || 0}, pending: plan().steps.filter((s) => s.status === 'pending').map((s) => s.id)});
    if (m === 'POST' && r === '/panel/v1/discovery/scan') {
      const body = await jsonBody(req);
      if (Array.isArray(body.select)) selected = body.select.filter((i) => typeof i === 'string' && CLIENT_NAME.test(i));
      const snap = typeof integration.inspect === 'function' ? await integration.inspect() : {clients: []};
      discovered = (snap.clients || []).map(publicClient);
      if (snap.certificate) lastCert = snap.certificate;
      if (snap.plugin) lastPlugin = snap.plugin;
      note({kind: 'scan', count: discovered.length});
      return ok(res, {clients: discovered, selected, environment: snap.externalProxy || null, wizard: plan()});
    }
    if (m === 'GET' && r === '/panel/v1/integration/plan') return ok(res, plan());
    if (m === 'POST' && r === '/panel/v1/integration/install-cert') {
      const network = networkPlan();
      if (!network.needsCert) return ok(res, {status: 'skipped', code: 'NO_DOMAINS', message: '当前绑定无需安装证书', wizard: plan()});
      const result = lastCert = await integration.installCert({domains: network.interceptDomains});
      note({kind: 'certificate', status: result.status});
      return ok(res, {...result, wizard: plan()});
    }
    if (m === 'POST' && r === '/panel/v1/integration/verify-cert') { lastCert = await integration.verifyCert(); return ok(res, {...lastCert, wizard: plan()}); }
    if (m === 'POST' && r === '/panel/v1/integration/install-vdj-plugin') {
      const resP = await integration.installVirtualDJPlugin();
      if (resP?.plugin) lastPlugin = resP.plugin;
      note({kind: 'plugin', status: resP.status});
      return ok(res, {...resP, wizard: plan()});
    }
    if (m === 'POST' && r === '/panel/v1/integration/uninstall-vdj-plugin') {
      const resP = await integration.uninstallVirtualDJPlugin();
      if (resP?.plugin) lastPlugin = resP.plugin;
      return ok(res, {...resP, wizard: plan()});
    }
    if (m === 'POST' && r === '/panel/v1/health/run') {
      lastHealth = typeof integration.health === 'function' ? await integration.health({selectedClients: selected, networkPlan: networkPlan()}) : {checks: plan().steps};
      if ((lastHealth.checks || []).find((i) => i.id === 'certificate')?.status === 'pass' && !lastCert) {
        lastCert = {status: 'pass', filesPresent: true, chainTrusted: true, systemTrusted: true};
      }
      note({kind: 'health', status: (lastHealth.checks || []).some((c) => c.status === 'fail') ? 'fail' : 'pass'});
      return ok(res, {...lastHealth, wizard: plan()});
    }
    if (m === 'GET' && r === '/panel/v1/bindings') return ok(res, bindingsView());
    if (m === 'POST' && r === '/panel/v1/plugins/open-dir') {
      if (!options.pluginsDir || typeof options.onOpenPluginsDir !== 'function') {
        return fail(res, 501, 'UNSUPPORTED', '当前运行模式不支持直接打开插件目录');
      }
      await options.onOpenPluginsDir();
      return ok(res, {opened: true, path: options.pluginsDir});
    }
    if (m === 'POST' && r === '/panel/v1/plugins/install') {
      if (!options.pluginsDir && typeof options.onInstallPlugin !== 'function') {
        return fail(res, 501, 'UNSUPPORTED', '当前运行模式不支持直接上传插件');
      }
      const body = await jsonBody(req, PLUGIN_UPLOAD_LIMIT);
      const list = Array.isArray(body.files)
        ? body.files
        : (typeof body.content === 'string' ? [{fileName: body.fileName || 'plugin.js', content: body.content}] : []);
      if (!list.length) return fail(res, 422, 'BAD_PLUGIN', '请选择或拖入至少一个 .js 插件文件');
      if (list.length > 10) return fail(res, 422, 'BAD_PLUGIN', '单次最多上传 10 个插件文件');
      const installer = typeof options.onInstallPlugin === 'function'
        ? options.onInstallPlugin
        : (item) => installPluginBuffer(options.pluginsDir, item);
      const installed = [];
      for (const item of list) {
        if (!item || typeof item.content !== 'string') return fail(res, 422, 'BAD_PLUGIN', '插件文件内容无效');
        try {
          const saved = await installer({fileName: typeof item.fileName === 'string' ? item.fileName : 'plugin.js', content: item.content});
          installed.push({
            id: saved.id, displayName: saved.displayName, fileName: saved.fileName,
            replaced: Boolean(saved.replaced), previousFileName: saved.previousFileName || null,
            size: saved.size || 0, hostReloaded: Boolean(saved.hostReloaded),
            gatewayReloaded: Boolean(saved.gatewayReloaded), needsGatewayRestart: Boolean(saved.needsGatewayRestart),
          });
          note({kind: 'plugin_install', id: saved.id, replaced: Boolean(saved.replaced)});
        } catch (err) {
          return fail(res, 422, err.code || 'PLUGIN_INVALID', (item.fileName ? item.fileName + '：' : '') + (err.message || '插件校验失败'));
        }
      }
      return ok(res, {installed, bindings: bindingsView()});
    }
    if (m === 'GET' && r === '/panel/v1/audio') return ok(res, audioSettings.get());
    if (m === 'PUT' && r === '/panel/v1/audio') {
      const saved = audioSettings.save(await jsonBody(req));
      note({kind: 'audio', quality: saved.quality, ignoreClientQuality: saved.ignoreClientQuality});
      return ok(res, saved);
    }
    if (m === 'GET' && r === '/panel/v1/gateway') return ok(res, await gateway.status());
    if (m === 'POST' && r === '/panel/v1/gateway/start') {
      const started = await gateway.start();
      const state = started?.gateway || await gateway.status();
      note({kind: 'gateway', action: 'start', running: state.running === true, port: state.port});
      return ok(res, {...started, gateway: state, wizard: plan()});
    }
    if (m === 'POST' && r === '/panel/v1/gateway/stop') {
      const stopped = await gateway.stop();
      const state = stopped?.gateway || await gateway.status();
      note({kind: 'gateway', action: 'stop', running: state.running === true});
      return ok(res, {...stopped, gateway: state, wizard: plan()});
    }

    let match;
    if (m === 'GET' && r === '/panel/v1/slot-accounts') return ok(res, slotAccounts.getAll());
    if (m === 'PUT' && (match = r.match(/^\/panel\/v1\/clients\/([a-z0-9][a-z0-9-]{0,31})\/slot-accounts$/))) {
      const body = await jsonBody(req);
      const saved = slotAccounts.setClient(match[1], body.slots || body);
      note({kind: 'slot_accounts', client: match[1]});
      return ok(res, {client: match[1], slots: saved, all: slotAccounts.getAll()});
    }
    if (m === 'PUT' && (match = r.match(/^\/panel\/v1\/clients\/([a-z0-9][a-z0-9-]{0,31})\/slots$/))) {
      const body = await jsonBody(req);
      if (!body.slots || typeof body.slots !== 'object' || Array.isArray(body.slots)) return fail(res, 422, 'BAD_PROVIDER', '缺少要保存的槽位配置');
      return saveBindings(res, match[1], body.slots, body.expectedRevision, null, body.slotAccounts);
    }
    if (m === 'PUT' && (match = r.match(/^\/panel\/v1\/clients\/([a-z0-9][a-z0-9-]{0,31})\/slots\/([a-z0-9][a-z0-9-]{0,31})$/))) {
      const body = await jsonBody(req);
      return saveBindings(res, match[1], {[match[2]]: body.providerId}, body.expectedRevision, match[2]);
    }
    if (m === 'GET' && r === '/panel/v1/accounts') return ok(res, {accounts: accounts.list(), lastVerify: accounts.lastVerify?.() || null});
    if (m === 'POST' && (r === '/panel/v1/accounts/verify' || (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/verify$/)))) {
      if (typeof accounts.verify !== 'function') return ok(res, {results: [], accounts: accounts.list()});
      const provider = match ? match[1] : undefined;
      const results = await accounts.verify(provider);
      note({kind: 'verify', ...(provider ? {provider} : {}), count: results.length});
      return ok(res, {results, accounts: accounts.list(), lastVerify: accounts.lastVerify?.() || null});
    }
    if (m === 'POST' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/login$/))) {
      if (typeof accounts.startLogin !== 'function') return fail(res, 501, 'UNSUPPORTED', '当前模式不支持扫码登录');
      const body = await jsonBody(req);
      const started = await accounts.startLogin(match[1], {
        method: typeof body.method === 'string' ? body.method : '',
        label: typeof body.label === 'string' ? body.label : '',
        activate: body.activate !== false,
      });
      note({kind: 'account_qr_login', action: 'start', provider: match[1]});
      return ok(res, started);
    }
    if (m === 'GET' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/login\/([A-Za-z0-9_-]{8,64})$/))) {
      if (typeof accounts.pollLogin !== 'function') return fail(res, 501, 'UNSUPPORTED', '当前模式不支持扫码登录');
      const state = await accounts.pollLogin(match[1], match[2]);
      return ok(res, state.status === 'authorized' ? {...state, accounts: accounts.list()} : state);
    }
    if (m === 'DELETE' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/login\/([A-Za-z0-9_-]{8,64})$/))) {
      if (typeof accounts.cancelLogin !== 'function') return ok(res, {cancelled: true});
      return ok(res, await accounts.cancelLogin(match[1], match[2]));
    }
    if (m === 'POST' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/profiles$/))) {
      if (typeof accounts.addProfile !== 'function') return fail(res, 501, 'UNSUPPORTED', '当前模式不支持添加账号');
      const body = await jsonBody(req);
      const saved = await accounts.addProfile(match[1], {
        profileId: typeof body.profileId === 'string' ? body.profileId : null,
        label: typeof body.label === 'string' ? body.label : '',
        cookie: typeof body.cookie === 'string' ? body.cookie : '',
        activate: body.activate !== false,
      });
      note({kind: 'account_profile', action: body.profileId ? 'update' : 'add', provider: match[1]});
      return ok(res, {profile: saved, accounts: accounts.list()});
    }
    if (m === 'PUT' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/active$/))) {
      if (typeof accounts.switchProfile !== 'function') return fail(res, 501, 'UNSUPPORTED', '当前模式不支持切换账号');
      const body = await jsonBody(req);
      if (typeof body.profileId !== 'string' || !body.profileId) return fail(res, 422, 'BAD_PROFILE', '缺少目标账号标识');
      const active = await accounts.switchProfile(match[1], body.profileId);
      note({kind: 'account_profile', action: 'switch', provider: match[1]});
      return ok(res, {profile: active, accounts: accounts.list()});
    }
    if (m === 'DELETE' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/profiles\/([A-Za-z0-9_-]{1,64})$/))) {
      if (typeof accounts.removeProfile !== 'function') return fail(res, 501, 'UNSUPPORTED', '当前模式不支持删除账号');
      const removed = await accounts.removeProfile(match[1], match[2]);
      note({kind: 'account_profile', action: 'remove', provider: match[1]});
      return ok(res, {removed, accounts: accounts.list()});
    }
    if (m === 'POST' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/logout$/))) {
      const result = await accounts.logout(match[1]);
      note({kind: 'logout', affected: (result.affected || []).length});
      return ok(res, {...result, bindings: bindings.snapshot()});
    }
    if (m === 'GET' && r === '/panel/v1/cache') return ok(res, cache.status());
    if (m === 'POST' && r === '/panel/v1/cache/clear') {
      const cleared = await cache.clear((await jsonBody(req)).scope);
      note({kind: 'cache', removedEntries: cleared.removedEntries, skippedActive: cleared.skippedActive});
      return ok(res, cleared);
    }
    if (m === 'GET' && r === '/panel/v1/events') {
      res.writeHead(200, {...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive'});
      for (const entry of events) res.write('data: ' + JSON.stringify(entry) + '\n\n');
      streams.add(res);
      req.on('close', () => streams.delete(res));
      return;
    }
    if (m === 'POST' && r === '/panel/v1/diagnostics/export') {
      const extra = typeof options.diagnostics === 'function' ? await options.diagnostics() : {};
      const pack = redactDiagnostics({
        version: '1.0.0', platform: process.platform, wizard: plan(), health: lastHealth, events: events.slice(-50),
        recovery: recovery ? recovery.receipts().map((rc) => ({state: rc.state, mode: rc.mode, resources: rc.resources.map((i) => ({kind: i.kind, scope: i.scope, state: i.state, errorCode: i.errorCode}))})) : [],
        extra,
      });
      note({kind: 'diagnostic'});
      return ok(res, pack);
    }
    if (m === 'GET' && r === '/panel/v1/recovery') return ok(res, {receipts: recovery ? recovery.receipts() : []});
    if (m === 'POST' && (r === '/panel/v1/recovery/restore' || r === '/panel/v1/maintenance/uninstall')) {
      if (!recovery) return fail(res, 503, 'NO_RECOVERY', '恢复引擎不可用');
      await gateway.stop?.().catch(() => {});
      const isRestore = r.endsWith('/restore');
      const result = isRestore
        ? {report: await recovery.restore(null, {kinds: ['hosts', 'ca', 'service', 'network', 'proxyBackup']}), exiting: true}
        : await recovery.uninstall({removeUserData: (await jsonBody(req)).removeUserData === true});
      note({kind: isRestore ? 'restore' : 'uninstall', ...(isRestore ? {} : {ok: result.ok})});
      ok(res, result);
      if (typeof options.onShutdown === 'function') setImmediate(() => options.onShutdown(isRestore ? 'restore' : 'uninstall'));
      return;
    }
    return fail(res, 404, 'NOT_FOUND', '没有这个面板功能');
  }

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return fail(res, 400, 'BAD_REQUEST', '请求地址无效'); }
    if (req.headers.host !== expectedHost() && boundPort) return fail(res, 403, 'BAD_HOST', '仅允许本机面板地址');
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
      const token = url.searchParams.get('token');
      if (!launchTokens.has(token) || sessions.has('used:' + token)) return fail(res, 401, 'BAD_TOKEN', '启动地址已失效');
      launchTokens.delete(token);
      sessions.set('used:' + token, true);
      const sid = randomBytes(32).toString('base64url'), csrf = randomBytes(32).toString('base64url');
      sessions.set(sid, {csrf});
      res.writeHead(302, {...SECURITY_HEADERS, Location: '/', 'Set-Cookie': 'panel_session=' + sid + '; HttpOnly; SameSite=Strict; Path=/'});
      return res.end();
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/style.css' || url.pathname === '/app.js')) {
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const file = path.join(staticDir, name);
      if (STATIC_TYPES[name] && inside(file, staticDir) && fs.existsSync(file)) {
        const body = fs.readFileSync(file);
        res.writeHead(200, {...SECURITY_HEADERS, 'Content-Type': STATIC_TYPES[name], 'Content-Length': body.length});
        return res.end(body);
      }
    }
    if (url.pathname.startsWith('/panel/v1/')) {
      return handleApi(req, res, url).catch((e) => {
        if (!res.headersSent) fail(res, e.status || 500, e.code || 'INTERNAL', e.message || '面板请求失败', e.status === 409);
      });
    }
    fail(res, 404, 'NOT_FOUND', '没有这个面板功能');
  });

  server.on('close', () => { for (const s of streams) s.end(); streams.clear(); });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port || 0, '127.0.0.1', () => {
      boundPort = server.address().port;
      resolve({
        server, token: launchToken, port: boundPort, url: 'http://127.0.0.1:' + boundPort + '/?token=' + launchToken,
        mintOpenUrl() {
          const fresh = randomBytes(32).toString('base64url');
          launchTokens.add(fresh);
          return 'http://127.0.0.1:' + boundPort + '/?token=' + fresh;
        },
        close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.(); }),
      });
    });
  });
}

module.exports = {createPanelServer};
