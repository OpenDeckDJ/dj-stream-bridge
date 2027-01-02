'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {randomBytes, randomUUID} = require('node:crypto');
const {discoverEntryModules} = require('../entries');
const {installedPluginsInDir, installPluginBuffer} = require('../plugins');
const {createAudioSettingsStore} = require('../catalog/audio-settings');
const {createUnavailablePolicyStore} = require('../catalog/unavailable-policy');
const {createSlotAccountsStore} = require('../accounts/slot-accounts');
const {createPlaylistOrderStore} = require('../catalog/playlist-order');
const {createSectionRoutesStore, normalizeRoute} = require('../section-routes');
const {createClientPathsStore} = require('../system/client-paths');
const {recordDiagnostic, readDiagnostics} = require('../diagnostics');
const {writeDesktopLog} = require('./desktop-log');
const {version: APP_VERSION = '1.3.0'} = require('../../../package.json');

const BODY_LIMIT = 64 * 1024;
const PLUGIN_UPLOAD_LIMIT = 2 * 1024 * 1024;
const STATIC_TYPES = {
  'index.html': 'text/html; charset=utf-8', 'style.css': 'text/css; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8', 'logo.png': 'image/png',
};
const SENSITIVE_KEY = /cookie|token|password|secret|authorization|credential|private.?key|set-cookie/i;
const CLIENT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PROVIDER_NAME = /^[a-z0-9][a-z0-9-]{1,31}$/;
const AUX_SLOT = /^(?:vhost|ext)-/;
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
    write: async () => { throw Object.assign(new Error('暂无可切换的曲库入口。'), {status: 404, code: 'SLOT_NOT_FOUND'}); },
  };
  const registry = options.registry || discoverEntryModules();
  const networkPlan = options.networkPlan || (() => registry.networkPlan(bindings.snapshot()));
  const accounts = options.accounts || {list: () => [], logout: async () => ({affected: []})};
  const audioSettings = options.audioSettings || createAudioSettingsStore(
    options.audioSettingsFile || (options.stateDir ? path.join(options.stateDir, 'audio-settings.json') : null),
  );
  const unavailablePolicy = options.unavailablePolicy || createUnavailablePolicyStore(
    options.unavailablePolicyFile || (options.stateDir ? path.join(options.stateDir, 'unavailable-policy.json') : null),
  );
  const slotAccounts = options.slotAccounts || createSlotAccountsStore(
    options.slotAccountsFile || (options.stateDir ? path.join(options.stateDir, 'slot-accounts.json') : null),
  );
  const playlistOrder = options.playlistOrder || createPlaylistOrderStore(
    options.playlistOrderFile || (options.stateDir ? path.join(options.stateDir, 'playlist-order.json') : null),
  );
  const sectionRoutes = options.sectionRoutes || createSectionRoutesStore(
    options.sectionRoutesFile || (options.sharedDir ? path.join(options.sharedDir, 'section-routes.json') : (options.stateDir ? path.join(options.stateDir, 'section-routes.json') : null)),
  );
  const feedEngine = options.feedEngine || null;
  const feedMatcher = options.feedMatcher || null;
  const clientPaths = options.clientPaths || createClientPathsStore(
    options.clientPathsFile || (options.sharedDir ? path.join(options.sharedDir, 'client-paths.json') : (options.stateDir ? path.join(options.stateDir, 'client-paths.json') : null)),
  );
  const standalonePlugins = options.standalonePlugins || null;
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
  let discovered = [], selected = [], lastCert = null, lastPlugin = null, lastHealth = null, lastDeployment = null, boundPort = 0;

  let selectionExplicit = false, startJob = null, stopped = false, startError = null;
  const deploymentVersion = Number.isInteger(integration.deploymentVersion) ? integration.deploymentVersion : 2;
  const preferencesFile = options.stateDir && path.join(options.stateDir, 'panel-preferences.json');
  let preferences = preferencesFile && fs.existsSync(preferencesFile)
    ? JSON.parse(fs.readFileSync(preferencesFile, 'utf8')) : {};

  async function refreshDeployment() {
    if (typeof integration.checkDeployment !== 'function') {
      lastDeployment = {version: deploymentVersion, hasExistingCert: false, needsRedeploy: false, reasons: []};
      return lastDeployment;
    }
    try { lastDeployment = await integration.checkDeployment(); }
    catch { lastDeployment = {version: deploymentVersion, hasExistingCert: false, needsRedeploy: false, reasons: []}; }
    if (lastDeployment.hasExistingCert && !lastDeployment.needsRedeploy && preferences.deploymentVersion == null) {
      savePreferences({deploymentVersion});
    }
    return lastDeployment;
  }

  function upgradeNotice() {
    const dep = lastDeployment;
    if (!dep || !dep.hasExistingCert) return {required: false, toVersion: deploymentVersion, reasons: []};
    const storedVer = Number.isInteger(preferences.deploymentVersion) ? preferences.deploymentVersion : null;
    const outdatedSchema = storedVer != null && storedVer < deploymentVersion;
    const required = Boolean(dep.needsRedeploy || outdatedSchema);
    if (!required) return {required: false, fromVersion: storedVer || deploymentVersion, toVersion: deploymentVersion, reasons: []};
    const reasons = Array.isArray(dep.reasons) && dep.reasons.length
      ? dep.reasons
      : ['检测到从旧版本升级，当前版本的本机证书与连接部署方式已更新'];
    return {
      required: true,
      fromVersion: storedVer || 1,
      toVersion: deploymentVersion,
      title: '检测到旧版本部署配置，请先重置并重新部署',
      message: '新版本升级了本机证书与吊销校验机制。请点击下方「重置并重新部署」，程序会保留您的音乐账号、插件和曲库配置，仅重建证书与连接设置。',
      reasons,
    };
  }

  function savePreferences(patch) {
    const next = {...preferences, ...patch};
    if (preferencesFile) {
      fs.mkdirSync(options.stateDir, {recursive: true});
      fs.writeFileSync(preferencesFile + '.tmp', JSON.stringify(next), {mode: 0o600});
      fs.renameSync(preferencesFile + '.tmp', preferencesFile);
    }
    preferences = next;
  }

  function recordPanel(res, {
    status = 'pass', code, syscall, client, count, bound, running, quality, allowLowBitrate,
    ignoreClientQuality, unavailableMode, autoMatchUnavailable, replaced, unchanged, hostReloaded, gatewayReloaded, needsGatewayRestart,
  } = {}) {
    recordDiagnostic(options.stateDir, {
      kind: 'panel', action: res.panelAction, status, code, syscall, client, count, bound, running, quality,
      allowLowBitrate, ignoreClientQuality, unavailableMode, autoMatchUnavailable, replaced, unchanged, hostReloaded, gatewayReloaded, needsGatewayRestart,
    });
  }

  function broadcast(entry) {
    const safe = redactDiagnostics({at: Date.now(), ...entry});
    events.push(safe);
    if (events.length > 200) events.shift();
    const payload = 'data: ' + JSON.stringify(safe) + '\n\n';
    for (const s of streams) s.write(payload);
  }

  function note(res, entry, details = entry) {
    recordPanel(res, details);
    broadcast(entry);
  }

  function activeStandaloneIds() {
    const ids = standalonePlugins?.list?.() || [];
    if (!ids.length) return [];
    if (!options.pluginsDir) return ids;
    const installed = new Set(installedPluginsInDir(options.pluginsDir).map((i) => i.id));
    return ids.filter((id) => installed.has(id));
  }

  function libraries() {
    const providers = new Map();
    const noAuthProviders = new Set();
    for (const item of bindings.providers?.() || []) {
      if (typeof item === 'string') providers.set(item, item);
      else {
        providers.set(item.id, item.displayName || item.id);
        if (item.authKind === 'none') noAuthProviders.add(item.id);
      }
    }
    if (options.pluginsDir) {
      for (const item of installedPluginsInDir(options.pluginsDir)) {
        if (item.authKind === 'none') noAuthProviders.add(item.id);
      }
    }
    const byId = new Map(accounts.list().map((account) => [account.providerId, account]));
    function slotStatus(client, {slot, providerId}) {
      if (!providerId) return 'empty';
      if (!providers.has(providerId)) return 'missing';
      if (AUX_SLOT.test(String(slot || ''))) return 'ready';
      if (noAuthProviders.has(providerId)) return 'ready';
      const account = byId.get(providerId);
      if (!account?.signedIn) return 'login';
      const {libraryProfileIds, playbackProfileId} = slotAccounts.get(client, slot);
      const ids = playbackProfileId ? [...libraryProfileIds, playbackProfileId] : libraryProfileIds;
      return ids.every((id) => account.profiles.some((p) => p.id === id && p.signedIn)) ? 'ready' : 'profile';
    }
    return {providers, byId, slotStatus, noAuthProviders};
  }

  function plan() {
    const chosen = discovered.filter((c) => selected.includes(c.clientId));
    const hasStandaloneVHost = activeStandaloneIds().length > 0;
    const certTrusted = lastCert?.systemTrusted === true;
    const network = networkPlan();
    const {byId, slotStatus} = libraries();
    const saved = new Map(bindings.snapshot().clients.map((c) => [c.client, c.slots]));
    const vdjSlots = (saved.get('virtualdj') || []).filter((slot) => slot.providerId);
    const vdjHasAux = vdjSlots.some((slot) => AUX_SLOT.test(String(slot.slot || '')));
    const vdjOnlyAux = vdjSlots.length > 0 && vdjSlots.every((slot) => AUX_SLOT.test(String(slot.slot || '')));
    const nativeOnly = !hasStandaloneVHost && chosen.length > 0 && chosen.every((c) => c.clientId === 'virtualdj') && !vdjHasAux;
    const skipReason = nativeOnly ? 'VirtualDJ Pro 原生插件无需安装证书' : '所选曲库无需安装证书或修改 hosts。';
    const certStatus = nativeOnly ? 'skipped' : certTrusted ? 'pass'
      : !network.needsCert ? 'skipped'
        : lastCert?.status === 'fail' && lastCert.filesPresent ? 'fail' : 'pending';
    const healthChecks = Array.isArray(lastHealth?.checks) ? lastHealth.checks : [];
    const healthFails = healthChecks.filter((i) => i?.status === 'fail' &&
      !(nativeOnly && ['entry', 'certificate'].includes(i.id)));
    const healthStatus = !healthChecks.length ? 'pending' : healthFails.length ? 'fail' : 'pass';
    const statuses = chosen.map(({clientId}) => (saved.get(clientId) || [])
      .filter((slot) => slot.providerId).map((slot) => slotStatus(clientId, slot)));
    const pending = bindings.unloaded?.().some(({client}) => selected.includes(client));
    const linked = (!pending && statuses.length > 0 && statuses.every((slots) => slots.length && !slots.includes('missing')))
      || (!chosen.length && hasStandaloneVHost);
    const signedIn = (linked && statuses.every((slots) => slots.every((status) => status === 'ready')))
      || (!chosen.length && hasStandaloneVHost);
    const signedInCount = [...byId.values()].filter((i) => i.signedIn).length;
    const pluginState = lastPlugin?.state || discovered.find((c) => c.clientId === 'virtualdj')?.pluginState;
    const plugin = (!chosen.some((c) => c.clientId === 'virtualdj') || vdjOnlyAux) ? 'skipped'
      : pluginState === 'installed' ? 'pass' : pluginState === 'protected' ? 'protected' : 'required';
    const steps = [
      {id: 'discover', title: '选择 DJ 软件', status: chosen.length || hasStandaloneVHost ? 'pass' : 'pending'},
      {id: 'library', title: '选择曲库', status: linked ? 'pass' : 'pending'},
      {id: 'login', title: '登录所选曲库', status: signedIn ? 'pass' : 'pending'},
      {id: 'plugin', title: '安装 VirtualDJ 插件', status: plugin === 'required' ? 'pending' : plugin === 'protected' ? 'skipped' : plugin},
      {id: 'certificate', title: '检查本机证书', status: certStatus, reason: certStatus === 'skipped' ? skipReason : null},
      {id: 'health', title: '检查本机连接', status: healthStatus, reason: healthFails.length ? '有 ' + healthFails.length + ' 项需要处理' : null},
    ];
    const next = steps.find((s) => s.status !== 'pass' && s.status !== 'skipped');
    return {
      selected, networkPlan: network,
      certificate: certStatus === 'pending' || certStatus === 'fail' ? 'required' : certStatus,
      plugin, pluginState,
      certTrusted, certFingerprint: lastCert?.fingerprint || null, signedInCount,
      nextStep: next ? next.id : 'done',
      reason: certStatus === 'skipped' ? skipReason : certTrusted ? '系统已信任串流桥的根证书。' : null,
      steps,
    };
  }

  async function checkHealth() {
    const gwState = await Promise.resolve().then(() => gateway.status()).catch(() => null);
    const result = await integration.health({selectedClients: selected, networkPlan: networkPlan(), gateway: gwState});
    lastHealth = {...result, checkedAt: new Date().toISOString()};
    const check = lastHealth.checks.find((item) => item.id === 'certificate');
    if (check && check.status !== 'skipped') {
      lastCert = {...lastCert, status: check.status, systemTrusted: check.status === 'pass'};
    }
    return lastHealth;
  }

  function syncEntryHealth(state) {
    if (!Array.isArray(lastHealth?.checks)) return;
    const needsHosts = networkPlan().needsHosts !== false;
    const entry = !needsHosts
      ? {id: 'entry', status: 'skipped', reason: '所选曲库无需使用网关。'}
      : state?.running
        ? {id: 'entry', status: 'pass'}
        : {id: 'entry', status: 'pending', reason: '启动网关后，串流桥才会监听 443 端口。'};
    lastHealth = {
      ...lastHealth,
      checkedAt: new Date().toISOString(),
      checks: lastHealth.checks.map((item) => (item?.id === 'entry' ? entry : item)),
    };
  }

  // A saved account for an unrelated or removed plugin cannot complete setup.
  function configuredSlot() {
    if (activeStandaloneIds().length > 0) return true;
    const {slotStatus} = libraries();
    return bindings.snapshot().clients.some(({client, slots}) =>
      selected.includes(client) && discovered.some((c) => c.clientId === client) &&
      slots.some((slot) => (client !== 'virtualdj' || AUX_SLOT.test(String(slot.slot || ''))) && slotStatus(client, slot) === 'ready'));
  }

  async function startWhenReady({retry, consent}) {
    const skip = {status: 'skipped'};
    if (stopped || !networkPlan().needsHosts) return skip;
    await options.startupVerification;
    if (!configuredSlot()) return skip;
    if (startError && !retry) throw startError;
    const current = await gateway.status();
    if (!current.supported || !current.needsGateway) return skip;
    const domains = networkPlan().interceptDomains;
    const activeDomains = Array.isArray(current.activeDomains) ? current.activeDomains : null;
    const needsRefresh = current.needsRefresh === true
      || (activeDomains !== null && activeDomains.join(',') !== domains.join(','));
    if (current.running && current.managedByPanel && (current.hostsManaged || current.netextMode) && !needsRefresh) {
      return {status: 'pass', already: true, gateway: current};
    }
    const health = await checkHealth();
    if (!lastCert?.systemTrusted) return {...skip, setup: '请在首页选择 DJ 软件，按提示验证证书。'};
    if (health.checks.some((c) => c.status === 'fail') || !health.checks.some((c) => c.id === 'catalog' && c.status === 'pass')) {
      const failure = health.checks.find((c) => c.status === 'fail');
      return {...skip, setup: failure?.id === 'plugin' ? '请在首页选择 VirtualDJ，按提示安装插件。'
        : (failure?.reason || '本机连接检查未通过。') + '请到「设置与帮助 → 自检与日志」里点「开始自检」。'};
    }
    if (current.external) throw Object.assign(new Error('端口 ' + current.port + ' 已被占用，请先关闭正在使用它的程序。'), {status: 409, code: 'PORT_IN_USE'});
    if (stopped || !configuredSlot()) return skip;
    const scope = JSON.stringify(domains);
    // Only reuse consent for the exact set of domains shown to the local user.
    if (JSON.stringify(preferences.gatewayDomains) !== scope) {
      if (JSON.stringify(consent) !== scope) return {...skip, confirmationDomains: domains};
      savePreferences({gatewayDomains: domains});
    }
    return gateway.start({requireTrusted: true});
  }

  const emitGatewayState = (next) => {
    try { options.onGatewayState?.(next); } catch {}
  };

  const stateNameOf = (gw) => (gw?.running ? (gw?.netextMode ? 'running-netext' : 'running') : 'stopped');

  async function startBridge(body) {
    if (startJob) return startJob;
    if (!body.automatic) stopped = false;
    if (body.retry || !body.automatic) startError = null;
    startJob = (async () => {
      emitGatewayState('starting');
      const started = body.automatic ? await startWhenReady(body) : await gateway.start();
      if (started.status === 'skipped') {
        const cur = started.gateway || await Promise.resolve().then(() => gateway.status()).catch(() => null);
        emitGatewayState(stateNameOf(cur));
        return started;
      }
      const state = started.gateway || await gateway.status();
      if (!state.running || !state.managedByPanel || (!state.hostsManaged && !state.netextMode)) {
        emitGatewayState('stopped');
        throw Object.assign(new Error('曲库网关启动失败，请到「设置与帮助 → 自检与日志」里点「开始自检」。'), {status: 503, code: 'GATEWAY_START_FAILED'});
      }
      syncEntryHealth(state);
      emitGatewayState(stateNameOf(state));
      broadcast({kind: 'gateway', action: 'start', running: true, port: state.port, netextMode: Boolean(state.netextMode)});
      return {...started, gateway: state};
    })();
    try { return await startJob; }
    catch (error) {
      startError = error;
      emitGatewayState('stopped');
      throw error;
    }
    finally { startJob = null; }
  }

  async function stopBridge() {
    stopped = true;
    emitGatewayState('stopping');
    if (startJob) await Promise.allSettled([startJob]);
    const result = await gateway.stop();
    const running = Boolean(result?.gateway?.running);
    syncEntryHealth(result?.gateway || {running: false});
    emitGatewayState(stateNameOf(result?.gateway));
    broadcast({kind: 'gateway', action: 'stop', running});
    return result;
  }

  function send(res, status, payload, extra) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...extra});
    res.end(body);
  }
  const ok = (res, data, status = 200) => send(res, status, {ok: true, data, requestId: randomUUID()});
  function fail(res, status, code, message, retryable = false, cause) {
    if (res.panelAction) recordPanel(res, {status: 'fail', code: cause?.code || code, syscall: cause?.syscall});
    send(res, status, {ok: false, error: {code, message, retryable}, requestId: randomUUID()});
  }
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
    if (!session) return {status: 401, code: 'NO_SESSION', message: '连接已失效，请从串流桥菜单重新打开控制面板。'};
    if (!write) return {session};
    if (req.headers.origin !== 'http://' + expectedHost() || site !== 'same-origin') return {status: 403, code: 'BAD_ORIGIN', message: '来源校验失败'};
    if (req.headers['x-panel-csrf'] !== session.csrf) return {status: 403, code: 'BAD_CSRF', message: '请求验证失败，请刷新页面后重试。'};
    return {session};
  }

  function bindingsView() {
    const base = bindings.snapshot() || {revision: 0, clients: []};
    const {providers, byId, slotStatus, noAuthProviders} = libraries();
    const byClient = new Map((base.clients || []).map((i) => [i.client, {...i, slots: Array.isArray(i.slots) ? i.slots.map((s) => ({...s})) : []}]));
    for (const {client, slot, provider} of bindings.unloaded?.() || []) {
      const entry = byClient.get(client) || {client, slots: []};
      entry.slots.push({slot, providerId: provider, status: providers.has(provider) ? 'inactive' : 'missing'});
      byClient.set(client, entry);
    }
    for (const {clientId, displayName} of discovered) {
      const entry = byClient.get(clientId) || {client: clientId, slots: []};
      entry.displayName = displayName;
      byClient.set(clientId, entry);
    }
    const providerMap = new Map(providers);
    for (const acc of byId.values()) {
      if (!providerMap.has(acc.providerId)) providerMap.set(acc.providerId, acc.displayName || acc.providerId);
    }
    const installed = options.pluginsDir
      ? installedPluginsInDir(options.pluginsDir).map(({id, displayName, version, releaseDate, authKind, virtualHostDomains, virtualHostOnly, fileName, size, updatedAt}) => ({
        id, displayName, version: version || null, releaseDate: releaseDate || null,
        authKind: authKind || 'cookie',
        virtualHostDomains: Array.isArray(virtualHostDomains) ? virtualHostDomains : [],
        virtualHostOnly: Boolean(virtualHostOnly),
        fileName, size, updatedAt,
      }))
      : [];
    const installedById = new Map(installed.map((item) => [item.id, item]));
    for (const item of installed) {
      if (!providerMap.has(item.id)) providerMap.set(item.id, item.displayName || item.id);
    }
    const boundSummary = new Map();
    const virtualHostBindings = [];
    for (const entry of byClient.values()) {
      const auxSlots = [];
      const catalogSlots = [];
      for (const s of entry.slots) {
        if (s.providerId) {
          const info = boundSummary.get(s.providerId) || {clients: new Set(), aux: false, catalog: false, standalone: false};
          info.clients.add(entry.client);
          if (AUX_SLOT.test(String(s.slot || ''))) info.aux = true;
          else info.catalog = true;
          boundSummary.set(s.providerId, info);
        }
        if (AUX_SLOT.test(String(s.slot || ''))) auxSlots.push(s);
        else catalogSlots.push(s);
      }
      for (const s of auxSlots) {
        if (!s.providerId) continue;
        const meta = installedById.get(s.providerId);
        virtualHostBindings.push({
          client: entry.client,
          slot: s.slot,
          providerId: s.providerId,
          displayName: meta?.displayName || providerMap.get(s.providerId) || s.providerId,
          domains: meta?.virtualHostDomains || [],
          status: s.status ?? slotStatus(entry.client, s),
        });
      }
      const supportedSlots = registry.slotsForClient?.(entry.client) || ['one', 'two'];
      entry.slots = catalogSlots.filter((s) => s.providerId || supportedSlots.includes(s.slot));
      for (const slot of supportedSlots) if (!entry.slots.some((s) => s.slot === slot)) entry.slots.push({slot, providerId: null});
      entry.slots.sort((a, b) => a.slot.localeCompare(b.slot));
      const slotMeta = bindings.slotMeta?.(entry.client) || registry.slotMetaFor(entry.client);
      for (const s of entry.slots) {
        const info = slotMeta[s.slot];
        if (info) { s.label = info.label; s.detail = info.detail || null; }
        s.accountConfig = slotAccounts.get(entry.client, s.slot);
        s.status ??= slotStatus(entry.client, s);
      }
    }
    for (const id of standalonePlugins?.list?.() || []) {
      const info = boundSummary.get(id) || {clients: new Set(), aux: false, catalog: false, standalone: false};
      info.aux = true;
      info.standalone = true;
      boundSummary.set(id, info);
      if (!virtualHostBindings.some((v) => v.providerId === id && v.client === null)) {
        const meta = installedById.get(id);
        virtualHostBindings.push({
          client: null,
          slot: 'vhost-' + id,
          providerId: id,
          displayName: meta?.displayName || providerMap.get(id) || id,
          domains: meta?.virtualHostDomains || [],
          status: meta ? 'ready' : 'missing',
          standalone: true,
        });
      }
    }
    const installedAnnotated = installed.map((item) => {
      const b = boundSummary.get(item.id);
      return {
        ...item,
        bound: Boolean(b),
        auxBound: Boolean(b?.aux),
        catalogBound: Boolean(b?.catalog),
        standalone: Boolean(b?.standalone),
        boundClients: b ? [...b.clients] : [],
      };
    });
    return {
      revision: base.revision || 0, clients: [...byClient.values()],
      providers: [...providerMap.keys()],
      providerOptions: [...providerMap].map(([id, displayName]) => ({
        id, displayName, installed: providers.has(id),
        version: installedById.get(id)?.version || null,
        releaseDate: installedById.get(id)?.releaseDate || null,
        authKind: installedById.get(id)?.authKind || (noAuthProviders.has(id) ? 'none' : 'cookie'),
        virtualHostDomains: installedById.get(id)?.virtualHostDomains || [],
        virtualHostOnly: Boolean(installedById.get(id)?.virtualHostOnly),
      })),
      installedPlugins: installedAnnotated,
      virtualHostBindings,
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
    if (bindings.snapshot().revision !== expectedRevision) return fail(res, 409, 'REVISION_MISMATCH', '设置已更改，请重新加载设置后再试。', true);
    let saved;
    if (singleSlot) {
      saved = await bindings.write(client, singleSlot, slots[singleSlot], expectedRevision);
    } else if (typeof bindings.writeClient === 'function') {
      saved = await bindings.writeClient(client, slots, expectedRevision);
    } else {
      let rev = expectedRevision;
      for (const [s, p] of entries) rev = (await bindings.write(client, s, p, rev))?.revision || rev + 1;
      saved = {revision: rev, client, slots};
    }
    if (slotAccountsPatch && typeof slotAccountsPatch === 'object' && !Array.isArray(slotAccountsPatch)) {
      slotAccounts.setClient(client, slotAccountsPatch);
    }
    note(res, singleSlot ? {kind: 'binding', client, slot: singleSlot, bound: slots[singleSlot] !== null}
      : {kind: 'binding', client, count: entries.length});
    return ok(res, saved || bindings.snapshot());
  }

  async function handleApi(req, res, url) {
    const auth = authorize(req, req.method !== 'GET' && req.method !== 'HEAD');
    if (auth.status) return fail(res, auth.status, auth.code, auth.message, auth.status === 409);
    const r = url.pathname, m = req.method;

    if (m === 'GET' && r === '/panel/v1/bootstrap') {
      await refreshDeployment();
      const netextPreferred = Boolean(options.macNetExt && typeof options.macNetExt.isPreferred === 'function' && options.macNetExt.isPreferred());
      return ok(res, {csrfToken: auth.session.csrf, showProxyNotice: preferences.hideProxyNotice !== true, netextPreferred, wizard: plan(), upgradeNotice: upgradeNotice(), environment: {platform: process.platform, panelPort: boundPort, version: APP_VERSION}});
    }
    if (m === 'POST' && r === '/panel/v1/proxy-notice/dismiss') {
      savePreferences({hideProxyNotice: true});
      return ok(res, {showProxyNotice: false});
    }
    if (m === 'GET' && r === '/panel/v1/overview') return ok(res, {clients: discovered.map(publicClient), health: lastHealth, playback: {active: options.activeReaders?.() || 0}, pending: plan().steps.filter((s) => s.status === 'pending').map((s) => s.id)});
    async function performScan({select} = {}) {
      if (Array.isArray(select)) {
        selectionExplicit = true;
        selected = select.filter((i) => typeof i === 'string' && CLIENT_NAME.test(i));
      }
      const snap = typeof integration.inspect === 'function' ? await integration.inspect() : {clients: []};
      discovered = (snap.clients || []).map(publicClient);
      if (!selectionExplicit) {
        const saved = bindings.snapshot().clients.filter((row) => row.slots.some((slot) => slot.providerId));
        selected = saved.map((row) => row.client).filter((id) => discovered.some((c) => c.clientId === id));
      }
      if (snap.certificate) lastCert = snap.certificate;
      if (snap.plugin) lastPlugin = snap.plugin;
      await refreshDeployment();
      return {
        clients: discovered, selected, environment: snap.externalProxy || null, wizard: plan(), upgradeNotice: upgradeNotice(),
        manualPaths: clientPaths.getAll(),
        catalogRunning: snap.ports ? snap.ports[17650] === 'listen' && Boolean(options.bindings) : null,
        scanFailed: Boolean(snap.discoveryError),
      };
    }

    if (m === 'POST' && r === '/panel/v1/discovery/scan') {
      res.panelAction = 'scan';
      const body = await jsonBody(req);
      const scanRes = await performScan({select: body.select});
      note(res, {kind: 'scan', count: discovered.length});
      return ok(res, scanRes);
    }
    if (m === 'GET' && r === '/panel/v1/clients/manual-paths') {
      return ok(res, {paths: clientPaths.getAll()});
    }
    if (m === 'POST' && r === '/panel/v1/clients/manual-paths') {
      res.panelAction = 'client_path_set';
      const body = await jsonBody(req);
      const clientId = typeof body.clientId === 'string' ? body.clientId.trim().toLowerCase() : '';
      const rawPath = typeof body.path === 'string' ? body.path : '';
      const saved = clientPaths.set(clientId, rawPath);
      const scanRes = await performScan();
      if (discovered.some((c) => c.clientId === saved.clientId) && !selected.includes(saved.clientId)) {
        selected.push(saved.clientId);
      }
      note(res, {kind: 'client_path', action: 'set', client: saved.clientId, count: discovered.length});
      return ok(res, {clientId: saved.clientId, path: saved.path, paths: saved.paths, scan: scanRes});
    }
    const manualDeleteMatch = m === 'DELETE'
      ? r.match(/^\/panel\/v1\/clients\/manual-paths\/([a-z0-9][a-z0-9-]{0,31})$/)
      : null;
    if (manualDeleteMatch) {
      res.panelAction = 'client_path_remove';
      const removed = clientPaths.remove(manualDeleteMatch[1]);
      const scanRes = await performScan();
      note(res, {kind: 'client_path', action: 'remove', client: removed.clientId, count: discovered.length});
      return ok(res, {clientId: removed.clientId, removed: removed.removed, paths: removed.paths, scan: scanRes});
    }
    if (m === 'POST' && r === '/panel/v1/clients/pick-path') {
      res.panelAction = 'client_path_pick';
      const picker = typeof options.onPickClientPath === 'function'
        ? options.onPickClientPath
        : (typeof integration.pickClientExecutable === 'function' ? integration.pickClientExecutable : null);
      if (!picker) return fail(res, 501, 'UNSUPPORTED', '当前运行模式不支持打开文件选择器，请直接粘贴路径');
      const body = await jsonBody(req);
      const clientId = typeof body.clientId === 'string' && CLIENT_NAME.test(body.clientId) ? body.clientId : 'virtualdj';
      const picked = await picker(clientId);
      recordPanel(res, {status: picked?.cancelled ? 'skipped' : 'pass'});
      return ok(res, {cancelled: Boolean(picked?.cancelled), path: picked?.path || null});
    }
    if (m === 'GET' && r === '/panel/v1/integration/plan') return ok(res, plan());
    if (m === 'POST' && r === '/panel/v1/integration/install-cert') {
      res.panelAction = 'certificate_install';
      const network = networkPlan();
      if (!network.needsCert) {
        recordPanel(res, {status: 'skipped', code: 'NO_DOMAINS'});
        return ok(res, {status: 'skipped', code: 'NO_DOMAINS', message: '所选曲库无需安装证书。', wizard: plan()});
      }
      const result = lastCert = await integration.installCert({domains: network.interceptDomains});
      if (result?.systemTrusted) savePreferences({deploymentVersion});
      await refreshDeployment();
      note(res, {kind: 'certificate', status: result.status}, result);
      return ok(res, {...result, wizard: plan(), upgradeNotice: upgradeNotice()});
    }
    if (m === 'POST' && r === '/panel/v1/integration/verify-cert') {
      res.panelAction = 'certificate_verify';
      lastCert = await integration.verifyCert();
      recordPanel(res, lastCert);
      return ok(res, {...lastCert, wizard: plan()});
    }
    if (m === 'POST' && r === '/panel/v1/integration/install-vdj-plugin') {
      res.panelAction = 'vdj_install';
      const resP = await integration.installVirtualDJPlugin();
      if (resP?.plugin) lastPlugin = resP.plugin;
      note(res, {kind: 'plugin', status: resP.status}, resP);
      return ok(res, {...resP, wizard: plan()});
    }
    if (m === 'POST' && r === '/panel/v1/integration/uninstall-vdj-plugin') {
      res.panelAction = 'vdj_uninstall';
      const resP = await integration.uninstallVirtualDJPlugin();
      if (resP?.plugin) lastPlugin = resP.plugin;
      recordPanel(res, resP);
      return ok(res, {...resP, wizard: plan()});
    }
    if (m === 'POST' && r === '/panel/v1/health/run') {
      res.panelAction = 'health';
      if (integration.health) await checkHealth();
      else lastHealth = {checks: plan().steps};
      note(res, {kind: 'health', status: (lastHealth.checks || []).some((c) => c.status === 'fail') ? 'fail' : 'pass'});
      return ok(res, {...lastHealth, wizard: plan()});
    }
    if (m === 'GET' && r === '/panel/v1/bindings') return ok(res, bindingsView());
    if (m === 'POST' && r === '/panel/v1/plugins/open-dir') {
      res.panelAction = 'plugin_open';
      if (!options.pluginsDir || typeof options.onOpenPluginsDir !== 'function') {
        return fail(res, 501, 'UNSUPPORTED', '当前运行模式不支持直接打开插件目录');
      }
      await options.onOpenPluginsDir();
      recordPanel(res);
      return ok(res, {opened: true, path: options.pluginsDir});
    }
    if (m === 'POST' && r === '/panel/v1/plugins/install') {
      res.panelAction = 'plugin_install';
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
      const installOpts = {
        autoBind: body.autoBind !== false,
        focusClient: typeof body.focusClient === 'string' && CLIENT_NAME.test(body.focusClient) ? body.focusClient : null,
        clients: discovered.map((c) => c.clientId),
      };
      const installed = [];
      for (const item of list) {
        if (!item || typeof item.content !== 'string') return fail(res, 422, 'BAD_PLUGIN', '插件文件内容无效');
        try {
          const saved = await installer({fileName: typeof item.fileName === 'string' ? item.fileName : 'plugin.js', content: item.content}, installOpts);
          const itemResult = {
            id: saved.id, displayName: saved.displayName,
            version: saved.version || null, releaseDate: saved.releaseDate || null,
            virtualHostDomains: Array.isArray(saved.virtualHostDomains) ? saved.virtualHostDomains : [],
            virtualHostOnly: Boolean(saved.virtualHostOnly),
            fileName: saved.fileName,
            replaced: Boolean(saved.replaced), unchanged: Boolean(saved.unchanged), previousFileName: saved.previousFileName || null,
            size: saved.size || 0, hostReloaded: Boolean(saved.hostReloaded),
            gatewayReloaded: Boolean(saved.gatewayReloaded), needsGatewayRestart: Boolean(saved.needsGatewayRestart),
            needsGatewayRefresh: Boolean(saved.needsGatewayRefresh),
            autoBound: Array.isArray(saved.autoBound) ? saved.autoBound : [],
            alreadyBound: Boolean(saved.alreadyBound),
            autoBindSkippedReason: saved.autoBindSkippedReason || null,
          };
          for (const b of itemResult.autoBound) {
            if (b?.client && discovered.some((c) => c.clientId === b.client) && !selected.includes(b.client)) {
              selected.push(b.client);
            }
          }
          installed.push(itemResult);
          note(res, {kind: 'plugin_install', id: saved.id, replaced: itemResult.replaced},
            {...itemResult, status: itemResult.unchanged && !itemResult.autoBound.length ? 'skipped' : 'pass'});
        } catch (err) {
          return fail(res, 422, err.code || 'PLUGIN_INVALID', err.message || '插件校验失败', false, err);
        }
      }
      return ok(res, {installed, bindings: bindingsView()});
    }
    if (m === 'POST' && r === '/panel/v1/plugins/binding') {
      res.panelAction = 'plugin_binding';
      if (typeof options.onSetPluginBinding !== 'function') {
        return fail(res, 501, 'UNSUPPORTED', '当前运行模式不支持切换插件绑定');
      }
      const body = await jsonBody(req);
      const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
      if (!PROVIDER_NAME.test(providerId)) return fail(res, 422, 'BAD_PROVIDER', '插件标识无效');
      const enabled = body.enabled !== false;
      const result = await options.onSetPluginBinding({
        providerId,
        enabled,
        focusClient: typeof body.focusClient === 'string' && CLIENT_NAME.test(body.focusClient) ? body.focusClient : null,
        clients: discovered.map((c) => c.clientId),
      });
      if (enabled && Array.isArray(result?.changed)) {
        for (const b of result.changed) {
          if (b?.client && discovered.some((c) => c.clientId === b.client) && !selected.includes(b.client)) {
            selected.push(b.client);
          }
        }
      }
      note(res, {kind: 'plugin_binding', provider: providerId, enabled}, {status: 'pass', bound: enabled});
      return ok(res, {...result, bindings: bindingsView(), gateway: await gateway.status().catch(() => null)});
    }
    if (m === 'GET' && r === '/panel/v1/audio') return ok(res, audioSettings.get());
    if (m === 'PUT' && r === '/panel/v1/audio') {
      res.panelAction = 'audio';
      const saved = audioSettings.save(await jsonBody(req));
      note(res, {kind: 'audio', quality: saved.quality, ignoreClientQuality: saved.ignoreClientQuality}, saved);
      return ok(res, saved);
    }
    if (m === 'GET' && r === '/panel/v1/unavailable') return ok(res, unavailablePolicy.get());
    if (m === 'PUT' && r === '/panel/v1/unavailable') {
      res.panelAction = 'unavailable';
      const saved = unavailablePolicy.save(await jsonBody(req));
      if (typeof options.onSyncCatalog === 'function') await options.onSyncCatalog().catch(() => {});
      note(res, {kind: 'unavailable', mode: saved.mode, autoMatch: saved.autoMatch},
        {unavailableMode: saved.mode, autoMatchUnavailable: saved.autoMatch});
      return ok(res, saved);
    }
    if (m === 'GET' && r === '/panel/v1/netext') {
      const netextStatus = options.macNetExt && typeof options.macNetExt.status === 'function'
        ? await options.macNetExt.status()
        : {supported: false, available: false, preferred: false, running: false, ready: false};
      return ok(res, netextStatus);
    }
    if (m === 'POST' && r === '/panel/v1/netext/enable') {
      res.panelAction = 'netext_enable';
      if (!options.macNetExt || typeof options.macNetExt.enable !== 'function') {
        return fail(res, 501, 'NETEXT_UNSUPPORTED', '当前系统不支持 macOS 进程透明接管扩展。');
      }
      const gwBefore = await Promise.resolve().then(() => gateway.status()).catch(() => null);
      const enabled = await options.macNetExt.enable();
      let migrated = false;
      let startFailure = null;
      if (!enabled.needsApproval && enabled.netext?.ready) {
        if (gwBefore?.running && !gwBefore.netextMode) {
          await gateway.stop({onlyIfManaged: true}).catch(() => {});
        }
        if ((gwBefore?.running || configuredSlot()) && networkPlan().needsHosts) {
          stopped = false;
          const restart = await startBridge({automatic: false}).catch((err) => {
            startFailure = err.message;
            return null;
          });
          migrated = Boolean(restart?.gateway?.netextMode && restart?.gateway?.running);
        }
      }
      const gwAfter = await Promise.resolve().then(() => gateway.status()).catch(() => null);
      note(res, {kind: 'netext', action: 'enable', ready: enabled.netext?.ready === true, migrated}, {
        status: enabled.needsApproval ? 'partial' : 'pass',
      });
      return ok(res, {...enabled, migrated, startError: startFailure, gateway: gwAfter});
    }
    if (m === 'POST' && r === '/panel/v1/netext/disable') {
      res.panelAction = 'netext_disable';
      if (!options.macNetExt || typeof options.macNetExt.disable !== 'function') {
        return fail(res, 501, 'NETEXT_UNSUPPORTED', '当前系统不支持 macOS 进程透明接管扩展。');
      }
      const body = await jsonBody(req).catch(() => ({}));
      const gwBefore = await Promise.resolve().then(() => gateway.status()).catch(() => null);
      if (gwBefore?.netextMode) await stopBridge().catch(() => {});
      const disabled = await options.macNetExt.disable();
      let migrated = false;
      let startFailure = null;
      if (body?.reconnect && (gwBefore?.running || configuredSlot()) && networkPlan().needsHosts) {
        stopped = false;
        const restart = await startBridge({automatic: false}).catch((err) => {
          startFailure = err.message;
          return null;
        });
        migrated = Boolean(restart?.gateway?.running && !restart?.gateway?.netextMode);
      }
      note(res, {kind: 'netext', action: 'disable', migrated}, {status: 'pass'});
      return ok(res, {...disabled, migrated, startError: startFailure, gateway: await gateway.status().catch(() => null)});
    }
    if (m === 'POST' && r === '/panel/v1/netext/open-settings') {
      res.panelAction = 'netext_open_settings';
      if (!options.macNetExt || typeof options.macNetExt.openSettings !== 'function') {
        return fail(res, 501, 'NETEXT_UNSUPPORTED', '当前环境无法打开系统设置。');
      }
      const opened = await options.macNetExt.openSettings();
      return ok(res, opened);
    }
    if (m === 'GET' && r === '/panel/v1/helper') {
      const extra = typeof options.extraDomains === 'function' ? options.extraDomains() : [];
      const helperStatus = options.macHelper && typeof options.macHelper.status === 'function'
        ? await options.macHelper.status({extraDomains: extra})
        : {supported: false, available: false, installed: false, running: false, ready: false, needsUpdate: false};
      return ok(res, helperStatus);
    }
    if (m === 'POST' && r === '/panel/v1/helper/install') {
      res.panelAction = 'helper_install';
      if (!options.macHelper || typeof options.macHelper.install !== 'function') {
        return fail(res, 501, 'HELPER_UNSUPPORTED', '当前系统不需要或不支持 macOS 免密助手。');
      }
      const gwBefore = await Promise.resolve().then(() => gateway.status()).catch(() => null);
      const legacy = typeof gateway.legacyPidInfo === 'function' ? gateway.legacyPidInfo() : null;
      const extra = typeof options.extraDomains === 'function' ? options.extraDomains() : [];
      if (gwBefore?.running && gwBefore.helperMode) {
        await gateway.stop({onlyIfManaged: true}).catch(() => {});
      }
      const installed = await options.macHelper.install({
        legacyPid: legacy?.pid || null,
        legacyPidFile: legacy?.pidFile || null,
        extraDomains: extra,
      });
      let migrated = false;
      if (installed.helper?.ready && gwBefore?.running) {
        stopped = false;
        const restart = await startBridge({automatic: false}).catch(() => null);
        migrated = Boolean(restart?.gateway?.helperMode && restart?.gateway?.running);
      }
      const gwAfter = await Promise.resolve().then(() => gateway.status()).catch(() => null);
      note(res, {kind: 'helper', action: 'install', ready: installed.helper?.ready === true}, {status: installed.status === 'pass' ? 'pass' : 'partial'});
      return ok(res, {...installed, migrated, gateway: gwAfter});
    }
    if (m === 'POST' && r === '/panel/v1/helper/uninstall') {
      res.panelAction = 'helper_uninstall';
      if (!options.macHelper || typeof options.macHelper.uninstall !== 'function') {
        return fail(res, 501, 'HELPER_UNSUPPORTED', '当前系统不需要或不支持 macOS 免密助手。');
      }
      const gwBefore = await gateway.status().catch(() => null);
      if (gwBefore?.helperMode) await stopBridge().catch(() => {});
      const uninstalled = await options.macHelper.uninstall();
      note(res, {kind: 'helper', action: 'uninstall', installed: uninstalled.helper?.installed === true}, {status: 'pass'});
      return ok(res, {...uninstalled, gateway: await gateway.status().catch(() => null)});
    }
    if (m === 'GET' && r === '/panel/v1/gateway') return ok(res, await gateway.status());
    if (m === 'POST' && r === '/panel/v1/gateway/start') {
      res.panelAction = 'gateway_start';
      const body = await jsonBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 422, 'BAD_REQUEST', '启动参数无效');
      if (body.automatic) res.panelAction = 'gateway_auto_start';
      const started = await startBridge(body);
      const state = started.gateway;
      note(res, {kind: 'gateway', action: 'start', running: state?.running === true, port: state?.port},
        {status: started.status, code: started.code, running: state?.running === true});
      return ok(res, {...started, wizard: plan()});
    }
    if (m === 'POST' && r === '/panel/v1/gateway/stop') {
      res.panelAction = 'gateway_stop';
      const stopped = await stopBridge();
      const state = stopped?.gateway || await gateway.status();
      note(res, {kind: 'gateway', action: 'stop', running: state.running === true},
        {status: stopped?.status, code: stopped?.code, running: state.running === true});
      return ok(res, {...stopped, gateway: state, wizard: plan()});
    }

    let match;
    if (m === 'GET' && r === '/panel/v1/slot-accounts') return ok(res, slotAccounts.getAll());
    if (m === 'PUT' && (match = r.match(/^\/panel\/v1\/clients\/([a-z0-9][a-z0-9-]{0,31})\/slot-accounts$/))) {
      res.panelAction = 'slot_accounts';
      const body = await jsonBody(req);
      const saved = slotAccounts.setClient(match[1], body.slots || body);
      note(res, {kind: 'slot_accounts', client: match[1]});
      return ok(res, {client: match[1], slots: saved, all: slotAccounts.getAll()});
    }
    if (m === 'PUT' && (match = r.match(/^\/panel\/v1\/clients\/([a-z0-9][a-z0-9-]{0,31})\/slots$/))) {
      res.panelAction = 'binding';
      const body = await jsonBody(req);
      if (!body.slots || typeof body.slots !== 'object' || Array.isArray(body.slots)) return fail(res, 422, 'BAD_PROVIDER', '缺少要保存的槽位配置');
      return saveBindings(res, match[1], body.slots, body.expectedRevision, null, body.slotAccounts);
    }
    if (m === 'PUT' && (match = r.match(/^\/panel\/v1\/clients\/([a-z0-9][a-z0-9-]{0,31})\/slots\/([a-z0-9][a-z0-9-]{0,31})$/))) {
      res.panelAction = 'binding';
      const body = await jsonBody(req);
      return saveBindings(res, match[1], {[match[2]]: body.providerId}, body.expectedRevision, match[2]);
    }
    if (m === 'GET' && r === '/panel/v1/accounts') return ok(res, {accounts: accounts.list(), lastVerify: accounts.lastVerify?.() || null});
    if (m === 'POST' && (r === '/panel/v1/accounts/verify' || (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/verify$/)))) {
      res.panelAction = 'verify';
      if (typeof accounts.verify !== 'function') {
        recordPanel(res, {status: 'skipped'});
        return ok(res, {results: [], accounts: accounts.list()});
      }
      const provider = match ? match[1] : undefined;
      const results = await accounts.verify(provider);
      const failed = results.some((i) => ['expired', 'unknown', 'error', 'fail'].includes(i.status));
      note(res, {kind: 'verify', ...(provider ? {provider} : {}), count: results.length},
        {status: failed ? 'fail' : 'pass', count: results.length});
      return ok(res, {results, accounts: accounts.list(), lastVerify: accounts.lastVerify?.() || null});
    }
    if (m === 'POST' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/login$/))) {
      res.panelAction = 'login_start';
      if (typeof accounts.startLogin !== 'function') return fail(res, 501, 'UNSUPPORTED', '当前模式不支持扫码登录');
      const body = await jsonBody(req);
      const started = await accounts.startLogin(match[1], {
        method: typeof body.method === 'string' ? body.method : '',
        label: typeof body.label === 'string' ? body.label : '',
        activate: body.activate !== false,
      });
      note(res, {kind: 'account_qr_login', action: 'start', provider: match[1]});
      return ok(res, started);
    }
    if (m === 'GET' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/login\/([A-Za-z0-9_-]{8,64})$/))) {
      res.panelAction = 'login_poll';
      if (typeof accounts.pollLogin !== 'function') return fail(res, 501, 'UNSUPPORTED', '当前模式不支持扫码登录');
      const state = await accounts.pollLogin(match[1], match[2]);
      if (state.status === 'authorized') recordPanel(res);
      else if (['cancelled', 'expired', 'error'].includes(state.status)) recordPanel(res, {status: 'fail'});
      return ok(res, state.status === 'authorized' ? {...state, accounts: accounts.list()} : state);
    }
    if (m === 'DELETE' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/login\/([A-Za-z0-9_-]{8,64})$/))) {
      res.panelAction = 'login_cancel';
      const result = typeof accounts.cancelLogin === 'function' ? await accounts.cancelLogin(match[1], match[2]) : {cancelled: true};
      recordPanel(res);
      return ok(res, result);
    }
    if (m === 'POST' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/profiles$/))) {
      res.panelAction = 'profile_add';
      if (typeof accounts.addProfile !== 'function') return fail(res, 501, 'UNSUPPORTED', '当前模式不支持添加账号');
      const body = await jsonBody(req);
      if (body.profileId) res.panelAction = 'profile_update';
      const saved = await accounts.addProfile(match[1], {
        profileId: typeof body.profileId === 'string' ? body.profileId : null,
        label: typeof body.label === 'string' ? body.label : '',
        cookie: typeof body.cookie === 'string' ? body.cookie : '',
        activate: body.activate !== false,
      });
      note(res, {kind: 'account_profile', action: body.profileId ? 'update' : 'add', provider: match[1]});
      return ok(res, {profile: saved, accounts: accounts.list()});
    }
    if (m === 'PUT' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/active$/))) {
      res.panelAction = 'profile_switch';
      if (typeof accounts.switchProfile !== 'function') return fail(res, 501, 'UNSUPPORTED', '当前模式不支持切换账号');
      const body = await jsonBody(req);
      if (typeof body.profileId !== 'string' || !body.profileId) return fail(res, 422, 'BAD_PROFILE', '缺少目标账号标识');
      const active = await accounts.switchProfile(match[1], body.profileId);
      note(res, {kind: 'account_profile', action: 'switch', provider: match[1]});
      return ok(res, {profile: active, accounts: accounts.list()});
    }
    if (m === 'DELETE' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/profiles\/([A-Za-z0-9_-]{1,64})$/))) {
      res.panelAction = 'profile_remove';
      if (typeof accounts.removeProfile !== 'function') return fail(res, 501, 'UNSUPPORTED', '当前模式不支持删除账号');
      const removed = await accounts.removeProfile(match[1], match[2]);
      note(res, {kind: 'account_profile', action: 'remove', provider: match[1]});
      return ok(res, {removed, accounts: accounts.list()});
    }
    if (m === 'POST' && (match = r.match(/^\/panel\/v1\/accounts\/([a-z0-9][a-z0-9-]{1,31})\/logout$/))) {
      res.panelAction = 'logout';
      const result = await accounts.logout(match[1]);
      note(res, {kind: 'logout', affected: (result.affected || []).length}, {count: (result.affected || []).length});
      return ok(res, {...result, bindings: bindings.snapshot()});
    }
    if (m === 'GET' && r === '/panel/v1/sections') {
      const refresh = url.searchParams.get('refresh') === '1';
      const view = bindingsView();
      const providers = view.providerOptions.filter((p) => p.installed && !p.virtualHostOnly).map(({id, displayName, authKind}) => ({id, displayName, authKind}));
      let feeds = {};
      if (typeof options.onListFeeds === 'function') {
        try { feeds = await options.onListFeeds({refresh}); } catch {}
      } else if (feedEngine) {
        try { feeds = await feedEngine.listAllFeeds({refresh}); } catch {}
      }
      const targetClients = ['*', ...new Set([
        ...discovered.map((c) => c.clientId),
        ...view.clients.map((c) => c.client),
      ])].filter((c) => !(process.platform === 'win32' && c === 'crossdj'));
      const targets = [];
      for (const client of targetClients) {
        const slots = client === '*'
          ? ['one', 'two']
          : (registry.slotsForClient?.(client) || ['one', 'two']);
        const slotMeta = client === '*'
          ? {one: {label: '入口 1'}, two: {label: '入口 2'}}
          : (bindings.slotMeta?.(client) || registry.slotMetaFor(client));
        const sections = typeof registry.sectionsForClient === 'function' ? registry.sectionsForClient(client) : [];
        const boundRow = view.clients.find((c) => c.client === client);
        const boundSlots = {};
        for (const s of boundRow?.slots || []) if (s.providerId) boundSlots[s.slot] = s.providerId;
        targets.push({
          client,
          displayName: client === '*' ? '全部软件通用' : (discovered.find((c) => c.clientId === client)?.displayName || client),
          slots: slots.map((slot) => ({
            slot,
            label: slotMeta?.[slot]?.label || slot,
            providerId: boundSlots[slot] || null,
            sections: sections.filter((sec) => sec.slot === slot),
          })).filter((s) => s.sections.length > 0),
        });
      }
      const snap = sectionRoutes.snapshot();
      return ok(res, {
        revision: snap.revision,
        routes: snap.routes,
        providers,
        feeds,
        defaults: feedEngine?.listAllDefaults?.() || {},
        targets: targets.filter((t) => t.slots.length > 0),
        matchStats: feedMatcher?.stats?.() || {matched: 0, unmatched: 0, pairs: []},
      });
    }
    if (m === 'PUT' && r === '/panel/v1/sections/route') {
      res.panelAction = 'section_route';
      const body = await jsonBody(req);
      const client = typeof body.client === 'string' ? body.client.trim().toLowerCase() : '';
      const slot = typeof body.slot === 'string' ? body.slot.trim().toLowerCase() : '';
      const section = typeof body.section === 'string' ? body.section.trim().toLowerCase() : '';
      const routeInput = body.route === undefined ? null : body.route;
      const saved = sectionRoutes.set(client, slot, section, routeInput);
      if (saved.route && typeof options.onEnsurePlugin === 'function') {
        const toLoad = new Set(saved.route.sources.map((s) => s.provider));
        if (saved.route.matchProvider) toLoad.add(saved.route.matchProvider);
        for (const pid of toLoad) {
          try { await options.onEnsurePlugin(pid); } catch {}
        }
      }
      feedEngine?.clearCache?.();
      if (typeof options.onSyncCatalog === 'function') {
        try { await options.onSyncCatalog(); } catch {}
      }
      note(res, {kind: 'section_route', key: saved.key, active: Boolean(saved.route)});
      const snap = sectionRoutes.snapshot();
      return ok(res, {saved, revision: snap.revision, routes: snap.routes, matchStats: feedMatcher?.stats?.() || {matched: 0, unmatched: 0, pairs: []}});
    }
    if (m === 'POST' && r === '/panel/v1/sections/preview') {
      res.panelAction = 'section_preview';
      if (!feedEngine) return fail(res, 501, 'UNSUPPORTED', '当前运行模式不支持板块试读预览');
      const body = await jsonBody(req);
      const client = typeof body.client === 'string' ? body.client.trim().toLowerCase() : '*';
      const slot = typeof body.slot === 'string' ? body.slot.trim().toLowerCase() : 'two';
      const section = typeof body.section === 'string' ? body.section.trim().toLowerCase() : 'preview';
      const route = normalizeRoute(body.route);
      const limit = Math.min(Math.max(Number(body.limit) || 5, 1), 10);
      const forceRematch = body.forceRematch === true;
      if (typeof options.onEnsurePlugin === 'function') {
        const toLoad = new Set(route.sources.map((s) => s.provider));
        if (route.matchProvider) toLoad.add(route.matchProvider);
        for (const pid of toLoad) {
          try { await options.onEnsurePlugin(pid); } catch {}
        }
      }
      const started = Date.now();
      const result = await feedEngine.executeSectionRoute({
        client: client === '*' ? null : client,
        slot,
        section,
        route,
        routeRevision: Date.now(),
        primaryProvider: typeof body.primaryProvider === 'string' && body.primaryProvider ? body.primaryProvider : null,
        limit,
        offset: 0,
        forceRematch,
      });
      const items = (result?.items || []).slice(0, limit).map((item) => {
        if (result.kind === 'collections') {
          return {
            kind: 'collection',
            id: item.id,
            title: item.title || '',
            provider: item.provider || '',
            feed: item.feed || '',
            trackCount: item.trackCount || 0,
          };
        }
        const artist = Array.isArray(item.artists) ? item.artists.map((a) => a?.name || '').filter(Boolean).join(', ') : '';
        return {
          kind: 'track',
          id: item.id,
          title: item.title || '',
          artist,
          album: item.album?.title || '',
          provider: item.provider || '',
          durationMs: item.durationMs || 0,
          availability: item.availability || 'full',
          matchedFrom: item._matchedFrom || null,
        };
      });
      return ok(res, {
        kind: result?.kind || 'tracks',
        mode: result?.mode || route.mode,
        total: result?.total ?? items.length,
        activeSource: result?.activeSource || null,
        activeSources: result?.activeSources || null,
        items,
        elapsedMs: Date.now() - started,
        matchStats: feedMatcher?.stats?.() || {matched: 0, unmatched: 0, pairs: []},
      });
    }
    if (m === 'POST' && r === '/panel/v1/sections/rematch') {
      res.panelAction = 'section_rematch';
      if (!feedMatcher) return ok(res, {deleted: 0, matchStats: {matched: 0, unmatched: 0, pairs: []}});
      const body = await jsonBody(req);
      const cleared = feedMatcher.clear({
        sourceProvider: typeof body.sourceProvider === 'string' && body.sourceProvider ? body.sourceProvider : null,
        targetProvider: typeof body.targetProvider === 'string' && body.targetProvider ? body.targetProvider : null,
        sourceRawId: typeof body.sourceRawId === 'string' && body.sourceRawId ? body.sourceRawId : null,
      });
      feedEngine?.clearCache?.();
      note(res, {kind: 'section_rematch', deleted: cleared.deleted});
      return ok(res, {deleted: cleared.deleted, matchStats: feedMatcher.stats()});
    }
    if (m === 'GET' && r === '/panel/v1/playlists/order') {
      const view = bindingsView();
      const available = view.providerOptions.filter((p) => p.installed && !p.virtualHostOnly).map(({id, displayName}) => ({id, displayName}));
      const requested = url.searchParams.get('provider') || '';
      const selectedProvider = (PROVIDER_NAME.test(requested) && available.some((p) => p.id === requested))
        ? requested : (available[0]?.id || null);
      const refresh = url.searchParams.get('refresh') === '1';
      if (!selectedProvider) {
        return ok(res, {providers: available, selectedProvider: null, rule: {mode: 'original', pinnedIds: [], moves: [], prefixTitles: false}, items: [], total: 0, signedIn: false, error: null});
      }
      const rule = playlistOrder.get(selectedProvider);
      let items = [], signedIn = false, error = null;
      if (typeof options.onListPlaylists === 'function') {
        try {
          const loaded = await options.onListPlaylists(selectedProvider, {refresh});
          signedIn = Boolean(loaded?.signedIn);
          const rawItems = Array.isArray(loaded?.items) ? loaded.items.map((row, origIndex) => ({...row, origIndex})) : [];
          const ordered = playlistOrder.apply(selectedProvider, rawItems);
          const pinnedSet = new Set(rule.pinnedIds);
          const movedSet = new Set(rule.moves.map((item) => item.id));
          items = ordered.map((row) => ({
            id: String(row.id),
            title: String(row.title || '未命名歌单'),
            trackCount: Number(row.trackCount || 0) || 0,
            createdAt: row.createdAt || null,
            updatedAt: row.updatedAt || null,
            owned: row.owned !== false,
            origIndex: row.origIndex,
            pinned: pinnedSet.has(String(row.id)),
            moved: movedSet.has(String(row.id)),
          }));
        } catch (err) {
          error = err?.message || '暂时无法读取歌单列表，请稍后重试。';
        }
      }
      return ok(res, {providers: available, selectedProvider, rule, items, total: items.length, signedIn, error});
    }
    if (m === 'PUT' && (match = r.match(/^\/panel\/v1\/playlists\/order\/([a-z0-9][a-z0-9-]{1,31})$/))) {
      res.panelAction = 'playlist_order';
      const body = await jsonBody(req, 256 * 1024);
      const rule = playlistOrder.save(match[1], body);
      note(res, {kind: 'playlist_order', provider: match[1], count: rule.pinnedIds.length + rule.moves.length}, {status: 'pass', count: rule.pinnedIds.length + rule.moves.length});
      return ok(res, {provider: match[1], rule});
    }
    if (m === 'POST' && r === '/panel/v1/catalog/sync') {
      res.panelAction = 'catalog_sync';
      const synced = typeof options.onSyncCatalog === 'function' ? await options.onSyncCatalog() : null;
      const at = synced?.at || new Date().toISOString();
      note(res, {kind: 'catalog_sync', at}, {status: 'pass'});
      return ok(res, {synced: true, at});
    }
    if (m === 'GET' && r === '/panel/v1/cache') return ok(res, cache.status());
    if (m === 'POST' && r === '/panel/v1/cache/clear') {
      res.panelAction = 'cache';
      const scope = (await jsonBody(req)).scope;
      const cleared = await cache.clear(scope);
      let catalogSynced = false;
      if ((scope === 'catalog' || scope === 'all') && typeof options.onSyncCatalog === 'function') {
        await options.onSyncCatalog().catch(() => {});
        catalogSynced = true;
      }
      note(res, {kind: 'cache', removedEntries: cleared.removedEntries, skippedActive: cleared.skippedActive, catalogSynced},
        {status: cleared.failedEntries ? 'fail' : 'pass', count: cleared.removedEntries});
      return ok(res, {...cleared, catalogSynced});
    }
    if (m === 'GET' && r === '/panel/v1/events') {
      res.socket?.setNoDelay?.(true);
      res.writeHead(200, {...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive'});
      res.flushHeaders?.();
      for (const entry of events) res.write('data: ' + JSON.stringify(entry) + '\n\n');
      streams.add(res);
      req.on('close', () => streams.delete(res));
      return;
    }
    if (m === 'POST' && r === '/panel/v1/diagnostics/export') {
      res.panelAction = 'diagnostic';
      const extra = typeof options.diagnostics === 'function' ? await options.diagnostics() : {};
      const pack = redactDiagnostics({
        version: APP_VERSION, platform: process.platform, wizard: plan(), health: lastHealth, events: events.slice(-50),
        recovery: recovery ? recovery.receipts().map((rc) => ({state: rc.state, mode: rc.mode, resources: rc.resources.map((i) => ({kind: i.kind, scope: i.scope, state: i.state, errorCode: i.errorCode}))})) : [],
        extra,
      });
      note(res, {kind: 'diagnostic'});
      return ok(res, pack);
    }
    if (m === 'POST' && r === '/panel/v1/diagnostics/desktop') {
      res.panelAction = 'desktop';
      const body = await jsonBody(req);
      if (url.search || !body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
        return fail(res, 422, 'BAD_REQUEST', '桌面日志由程序自动命名，请勿传入参数');
      }
      let history;
      try { history = await readDiagnostics(options.stateDir); }
      catch (error) {
        return fail(res, 500, 'DESKTOP_READ_FAILED', '无法读取程序日志，请检查程序数据目录的读取权限后重试', true, error);
      }
      try {
        const currentGateway = await gateway.status().catch(() => null);
        const installedPlugins = options.pluginsDir ? installedPluginsInDir(options.pluginsDir) : [];
        const result = await writeDesktopLog({
          audio: audioSettings.get(), unavailable: unavailablePolicy.get(), clients: discovered, selected, health: lastHealth,
          certificate: lastCert, plugin: lastPlugin, gateway: currentGateway, installedPlugins,
          manualPaths: clientPaths.getAll(),
          bindings: bindings.snapshot(),
          stateDir: options.stateDir, rootDir: options.rootDir, sharedDir: options.sharedDir,
          collectClientLogs: options.collectClientLogs,
          events: history,
        });
        recordPanel(res);
        return ok(res, result);
      } catch (error) {
        const message = ['EACCES', 'EPERM'].includes(error.code) ? '请允许 DJ Streaming Bridge 写入桌面后重试'
          : error.code === 'ENOSPC' ? '磁盘空间不足，请清理空间后重试'
          : '无法保存程序日志，请确认桌面目录存在且可写后重试';
        return fail(res, 500, 'DESKTOP_WRITE_FAILED', message, true, error);
      }
    }
    if (m === 'GET' && r === '/panel/v1/recovery') return ok(res, {receipts: recovery ? recovery.receipts() : []});
    if (m === 'POST' && r === '/panel/v1/maintenance/redeploy') {
      res.panelAction = 'redeploy';
      if (typeof integration.resetDeployment !== 'function') return fail(res, 501, 'UNSUPPORTED', '当前模式不支持一键重置部署。');
      await stopBridge();
      const reset = await integration.resetDeployment();
      lastCert = null;
      const network = networkPlan();
      let certResult = null;
      let gatewayResult = null;
      if (network.needsCert) {
        certResult = lastCert = await integration.installCert({domains: network.interceptDomains});
        if (!certResult?.systemTrusted) {
          await refreshDeployment();
          note(res, {kind: 'redeploy', status: 'fail'}, {status: 'fail', code: certResult?.code || 'TLS_NOT_TRUSTED'});
          return fail(res, 422, certResult?.code || 'TLS_NOT_TRUSTED', certResult?.authorizationError || '证书未完成系统信任，请授权后重试。', true);
        }
      }
      savePreferences({deploymentVersion});
      await refreshDeployment();
      if (network.needsHosts && configuredSlot()) {
        stopped = false;
        gatewayResult = await startBridge({automatic: false}).catch((err) => ({status: 'fail', error: err.message}));
      }
      if (integration.health) await checkHealth().catch(() => {});
      const gwState = gatewayResult?.gateway || await gateway.status().catch(() => null);
      note(res, {kind: 'redeploy', status: 'pass', running: gwState?.running === true});
      return ok(res, {status: 'pass', reset, certificate: certResult, gateway: gwState, upgradeNotice: upgradeNotice(), wizard: plan()});
    }
    if (m === 'POST' && (r === '/panel/v1/recovery/restore' || r === '/panel/v1/maintenance/uninstall')) {
      const isRestore = r.endsWith('/restore');
      res.panelAction = isRestore ? 'restore' : 'uninstall';
      if (!recovery) return fail(res, 503, 'NO_RECOVERY', '暂时无法还原系统设置。');
      await stopBridge();
      const result = isRestore
        ? {report: await recovery.restore(null, {kinds: ['hosts', 'ca', 'service', 'network', 'proxyBackup']}), exiting: true}
        : await recovery.uninstall({removeUserData: (await jsonBody(req)).removeUserData === true});
      if (!isRestore && options.macHelper && typeof options.macHelper.uninstall === 'function') {
        const helperState = await options.macHelper.status().catch(() => null);
        if (helperState?.installed) {
          await options.macHelper.uninstall().catch(() => {});
        }
      }
      if (!isRestore && options.macNetExt && typeof options.macNetExt.deactivate === 'function') {
        await options.macNetExt.deactivate().catch(() => {});
      }
      const failed = result.ok === false || result.report?.failed?.length || result.report?.conflicts?.length;
      note(res, {kind: res.panelAction, ...(isRestore ? {} : {ok: result.ok})}, {status: failed ? 'fail' : 'pass'});
      if (typeof options.onShutdown === 'function') {
        let fired = false;
        const trigger = () => {
          if (fired) return;
          fired = true;
          setImmediate(() => options.onShutdown(isRestore ? 'restore' : 'uninstall'));
        };
        res.once('finish', trigger);
        setTimeout(trigger, 150).unref?.();
        send(res, 200, {ok: true, data: result, requestId: randomUUID()}, {Connection: 'close'});
        return;
      }
      ok(res, result);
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
      if (!launchTokens.has(token) || sessions.has('used:' + token)) return fail(res, 401, 'BAD_TOKEN', '链接已失效，请从串流桥菜单重新打开控制面板。');
      launchTokens.delete(token);
      sessions.set('used:' + token, true);
      const sid = randomBytes(32).toString('base64url'), csrf = randomBytes(32).toString('base64url');
      sessions.set(sid, {csrf});
      res.writeHead(302, {...SECURITY_HEADERS, Location: '/', 'Set-Cookie': 'panel_session=' + sid + '; HttpOnly; SameSite=Strict; Path=/'});
      return res.end();
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/style.css' || url.pathname === '/app.js' || url.pathname === '/logo.png')) {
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
        if (!res.headersSent) fail(res, e.status || 500, e.code || 'INTERNAL', e.message || '面板请求失败', e.status === 409, e);
      });
    }
    fail(res, 404, 'NOT_FOUND', '没有这个面板功能');
  });

  let shutdownPromise = null;
  function flushShutdown(reason = 'shutdown') {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      const active = [...streams];
      streams.clear();
      if (!active.length) return;
      const payload = 'data: ' + JSON.stringify({at: Date.now(), kind: 'shutdown', reason}) + '\n\n';
      await Promise.race([
        Promise.all(active.map((s) => new Promise((done) => {
          if (s.destroyed || s.writableEnded) return done();
          let settled = false;
          let drainTimer = null;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (drainTimer) clearTimeout(drainTimer);
            done();
          };
          const sock = s.socket;
          s.once('error', finish);
          sock?.once('close', finish);
          try {
            s.end(payload, () => {
              try { sock?.end(); } catch {}
              if (!sock || sock.destroyed) finish();
              else {
                drainTimer = setTimeout(finish, 120);
                drainTimer.unref?.();
              }
            });
          } catch {
            finish();
          }
        }))),
        new Promise((done) => setTimeout(done, 400).unref?.()),
      ]);
    })();
    return shutdownPromise;
  }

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
        startBridge,
        stopBridge,
        notifyShutdown(reason = 'shutdown') {
          return flushShutdown(reason);
        },
        async close() {
          stopped = true;
          await flushShutdown('shutdown');
          await new Promise((done) => { server.close(() => done()); server.closeAllConnections?.(); });
          if (startJob) await Promise.allSettled([startJob]);
        },
      });
    });
  });
}

module.exports = {createPanelServer};
