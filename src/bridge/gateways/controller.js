'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {createEntryServer, clientFromExecPath} = require('./server');
const {createNetExtTlsMux} = require('./netext-mux');
const {attachIpv6, createPeerClientResolver} = require('../index');
const {discoverEntryModules} = require('../../host/entries');
const {buildNetExtPolicy} = require('../../host/system/macos-netext');
const {installedClients} = require('../../host/system/installed-clients');

const execFileAsync = promisify(execFile);
const shellQuote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";

function createGatewayController({root, stateDir, sharedDir, cliPath, host, services, integration, networkPlan, registry = null, macHelper = null, macNetExt = null, discoverClients = null, entryPort = Number(process.env.ENTRY_PORT ?? 443)}) {
  const pidFile = path.join(stateDir, 'entry-gateway.pid');
  const logFile = path.join(stateDir, 'entry-gateway.log');
  const outFile = path.join(stateDir, 'entry-gateway.out.log');
  const entryRegistry = registry || discoverEntryModules();
  let inProcess = null;
  let helperTunnel = null;
  let netextTunnel = null;
  let netextPolicyRevision = 0;

  const isPidAlive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  };

  function readPidRecord() {
    if (!fs.existsSync(pidFile)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      if (isPidAlive(data?.pid)) return data;
    } catch {}
    try { fs.rmSync(pidFile, {force: true}); } catch {}
    return null;
  }

  async function waitPort(port, expected, timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const listening = await integration.isPortListening(port);
      if (listening === expected) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  async function runDarwinAdmin(scriptBody) {
    const tmp = path.join(stateDir, '.gw-' + process.pid + '-' + Date.now() + '.sh');
    await fsp.mkdir(stateDir, {recursive: true});
    await fsp.writeFile(tmp, '#!/bin/bash\nset -euo pipefail\n' + scriptBody + '\n', {mode: 0o700});
    try {
      await execFileAsync('/usr/bin/osascript', ['-e',
        'on run argv\ndo shell script "/bin/bash " & quoted form of (item 1 of argv) with administrator privileges\nend run', tmp],
      {timeout: 180000});
    } finally {
      await fsp.rm(tmp, {force: true}).catch(() => {});
    }
  }

  function buildLiveNetExtPolicy({muxPort, handshakeToken, revision}) {
    let entries = [];
    try {
      entries = typeof discoverClients === 'function'
        ? discoverClients()
        : installedClients(undefined, {sharedDir});
    } catch {}
    const liveBindings = host?.bindings?.current?.() || null;
    const clientExtraDomains = (client, boundList) => {
      if (typeof services?.virtualHostDomains !== 'function') return [];
      const names = new Set((boundList || []).map((b) => b?.provider).filter(Boolean));
      return names.size ? (services.virtualHostDomains(names) || []) : [];
    };
    const standaloneIds = services?.standalonePlugins?.list?.() || [];
    const standaloneDomains = standaloneIds.length && typeof services?.virtualHostDomains === 'function'
      ? (services.virtualHostDomains(new Set(standaloneIds)) || [])
      : [];
    const built = buildNetExtPolicy({
      bindings: liveBindings,
      registry: entryRegistry,
      discoveredEntries: entries,
      clientExtraDomains,
      standaloneDomains,
      entryPort: muxPort,
      handshakeToken,
      revision,
      enabled: true,
      oauthAssistUntilMs: Date.now() + 10 * 60 * 1000,
    });
    const policyKey = JSON.stringify({
      clients: built.policy.clients,
      oauth: built.policy.oauthBrowserDomains,
      standalone: built.policy.standaloneDomains,
    });
    return {...built, policyKey};
  }

  async function status() {
    const network = networkPlan();
    const domains = network?.interceptDomains || [];
    const hosts = await integration.readHosts();
    const record = readPidRecord();
    if (netextTunnel) {
      const listening = netextTunnel.localPort > 0 ? await integration.isPortListening(netextTunnel.localPort) : true;
      const extSt = macNetExt ? await macNetExt.status().catch(() => null) : null;
      const running = Boolean(listening && extSt?.running !== false);
      const activeDomains = [...netextTunnel.domains].sort();
      const nextBuilt = buildLiveNetExtPolicy({
        muxPort: netextTunnel.localPort,
        handshakeToken: netextTunnel.handshakeToken,
        revision: netextTunnel.revision,
      });
      const needsRefresh = Boolean(
        running && (
          hosts.managed === true
          || activeDomains.join(',') !== domains.join(',')
          || nextBuilt.policyKey !== netextTunnel.policyKey
        ),
      );
      return {
        supported: true,
        running,
        managedByPanel: true,
        external: false,
        elevated: false,
        mode: 'netext',
        netextMode: true,
        helperMode: false,
        pid: process.pid,
        port: netextTunnel.localPort,
        hostsManaged: hosts.managed === true,
        domains,
        activeDomains,
        needsRefresh,
        needsGateway: domains.length > 0,
        reason: !domains.length ? '请先在首页选择 DJ 软件并连接曲库，或启用自定义虚拟主机插件。' : null,
      };
    }
    const preferNetExt = Boolean(macNetExt && await macNetExt.shouldUse().catch(() => false));
    const activePort = inProcess ? inProcess.port : (helperTunnel ? helperTunnel.port : (record?.port || entryPort));
    const listening = activePort > 0 ? await integration.isPortListening(activePort) : Boolean(inProcess || helperTunnel);
    const managedByPanel = Boolean(inProcess || helperTunnel || record);
    const running = Boolean(inProcess || (helperTunnel && listening) || (record && listening));
    const activeDomains = inProcess
      ? [...inProcess.domains].sort()
      : helperTunnel
        ? [...helperTunnel.domains].sort()
        : (running && managedByPanel && hosts.managed && typeof integration.readManagedDomains === 'function'
          ? await integration.readManagedDomains() : []);
    const needsRefresh = Boolean(running && managedByPanel && (!hosts.managed || activeDomains.join(',') !== domains.join(',')));
    return {
      supported: true,
      running,
      managedByPanel,
      external: Boolean(!managedByPanel && !preferNetExt && listening),
      elevated: Boolean(!inProcess && (helperTunnel || record)),
      mode: helperTunnel ? 'helper' : 'hosts',
      netextMode: false,
      helperMode: Boolean(helperTunnel),
      pid: inProcess || helperTunnel ? process.pid : (record?.pid || null),
      port: activePort,
      hostsManaged: hosts.managed === true,
      domains,
      activeDomains,
      needsRefresh,
      needsGateway: domains.length > 0,
      reason: !domains.length ? '请先在首页选择 DJ 软件并连接曲库，或启用自定义虚拟主机插件。' : null,
    };
  }

  async function closeHelperEntry(current, {force = false} = {}) {
    if (!current) return;
    await new Promise((r) => {
      current.entry.close(r);
      if (force) current.entry.closeAllConnections?.();
      else current.entry.closeIdleConnections?.();
    });
    current.lookup?.close?.();
  }

  async function startLocalEntryForHelper() {
    const lookup = macHelper.createLookupClient();
    const socketClients = new WeakMap();
    const resolveClient = async (req) => {
      const sock = req?.socket;
      if (!sock) return null;
      if (socketClients.has(sock)) return socketClients.get(sock);
      const execPath = await lookup.lookupPeer(sock.remotePort).catch(() => null);
      const client = clientFromExecPath(execPath);
      socketClients.set(sock, client);
      return client;
    };
    const entry = createEntryServer({
      services, bindingStore: host.bindings,
      cert: integration.paths.serverCert, key: integration.paths.serverKey,
      log: logFile, resolveClient,
    });
    try {
      await new Promise((resolve, reject) => {
        entry.once('error', reject);
        entry.listen(0, '127.0.0.1', () => { entry.removeListener('error', reject); resolve(); });
      });
      return {entry, lookup, localPort: entry.address().port};
    } catch (error) {
      try { entry.close(); } catch {}
      lookup.close?.();
      throw error;
    }
  }

  async function closeNetExtEntry(current, {force = false} = {}) {
    if (!current) return;
    await current.mux?.close?.({force}).catch(() => {});
    await new Promise((r) => {
      current.entry.close(() => r());
      if (force) current.entry.closeAllConnections?.();
      else current.entry.closeIdleConnections?.();
    });
  }

  async function startLocalEntryForNetExt() {
    const handshakeToken = crypto.randomBytes(24).toString('base64url');
    let mux = null;
    const entry = createEntryServer({
      services, bindingStore: host.bindings,
      cert: integration.paths.serverCert, key: integration.paths.serverKey,
      log: logFile,
      resolveClient: (req) => mux?.resolveClient(req) || null,
    });
    mux = createNetExtTlsMux({httpsServer: entry, handshakeToken});
    try {
      const localPort = await mux.listen('127.0.0.1', 0);
      return {entry, mux, localPort, handshakeToken};
    } catch (error) {
      await mux.close({force: true}).catch(() => {});
      try { entry.close(); } catch {}
      throw error;
    }
  }

  async function stop({onlyIfManaged = false} = {}) {
    if (netextTunnel) {
      const current = netextTunnel;
      netextTunnel = null;
      if (macNetExt) {
        await macNetExt.stop().catch(() => {});
      }
      await closeNetExtEntry(current, {force: true});
      const hosts = await integration.readHosts();
      if (hosts.managed) await integration.stopManagedHosts().catch(() => {});
      return {status: 'pass', stopped: true, gateway: await status()};
    }
    if (inProcess) {
      const current = inProcess;
      inProcess = null;
      await new Promise((r) => current.entry.close(r));
      if (current.v6) await new Promise((r) => current.v6.close(r));
      current.peer?.close?.();
      await integration.stopManagedHosts();
      return {status: 'pass', stopped: true, gateway: await status()};
    }
    if (helperTunnel) {
      const current = helperTunnel;
      helperTunnel = null;
      await closeHelperEntry(current, {force: true});
      let helperStopped = false;
      if (macHelper) {
        try {
          await macHelper.stop();
          helperStopped = true;
        } catch {}
      }
      if (!helperStopped) {
        const hosts = await integration.readHosts();
        if (hosts.managed) await integration.stopManagedHosts();
      }
      return {status: 'pass', stopped: true, gateway: await status()};
    }
    const record = readPidRecord();
    if (onlyIfManaged && !record) return {status: 'pass', already: true, gateway: await status()};
    const hosts = await integration.readHosts();
    if (!record && !hosts.managed) {
      if (macHelper && await macHelper.isReady().catch(() => false)) {
        const ping = await macHelper.ping().catch(() => null);
        if (ping?.running) await macHelper.stop().catch(() => {});
      }
      return {status: 'pass', already: true, gateway: await status()};
    }
    if (!record && hosts.managed && macHelper && await macHelper.isReady().catch(() => false)) {
      await macHelper.stop();
      return {status: 'pass', stopped: true, gateway: await status()};
    }
    if (process.platform === 'darwin' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const lines = [
        'export PATH=' + shellQuote(path.dirname(process.execPath) + ':/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'),
      ];
      if (record?.pid) {
        lines.push(
          'if kill -0 ' + record.pid + ' 2>/dev/null; then kill -TERM ' + record.pid + ' 2>/dev/null || true; '
          + 'for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 ' + record.pid + ' 2>/dev/null || break; sleep 0.2; done; '
          + 'kill -KILL ' + record.pid + ' 2>/dev/null || true; fi',
        );
      }
      if (hosts.managed && fs.existsSync(integration.paths.hostsScript)) {
        lines.push('/bin/bash ' + shellQuote(integration.paths.hostsScript) + ' off || true');
      }
      lines.push('rm -f ' + shellQuote(pidFile));
      await runDarwinAdmin(lines.join('\n'));
    } else {
      if (record?.pid) {
        try { process.kill(record.pid, 'SIGTERM'); } catch {}
        await waitPort(record.port || entryPort, false, 3000);
        if (isPidAlive(record.pid)) try { process.kill(record.pid, 'SIGKILL'); } catch {}
      }
      if (hosts.managed) await integration.stopManagedHosts();
      await fsp.rm(pidFile, {force: true}).catch(() => {});
    }
    return {status: 'pass', stopped: true, gateway: await status()};
  }

  async function startGateway({requireTrusted = false} = {}) {
    const network = networkPlan();
    const domains = network?.interceptDomains || [];
    if (!domains.length) {
      return {status: 'skipped', code: 'NO_DOMAINS', message: '当前曲库无需启动网关。请在首页查看各软件的连接状态。', gateway: await status()};
    }
    const materials = await integration.ensureMaterials({domains});
    let cert = await integration.verifyCert();
    if (!cert.systemTrusted && !requireTrusted) cert = await integration.installCert({domains});
    if (!cert.systemTrusted) throw Object.assign(new Error('本地根证书尚未通过系统信任，请先完成证书安装'), {status: 422, code: 'CERT_NOT_TRUSTED'});

    const current = await status();
    const useNetExt = Boolean(macNetExt && host?.bindings && services && await macNetExt.shouldUse().catch(() => false));
    let skipHelper = false;
    if (current.running && current.managedByPanel) {
      const modeMatches = useNetExt ? Boolean(current.netextMode) : !current.netextMode;
      const trafficActive = current.netextMode ? !current.hostsManaged : current.hostsManaged;
      const sameDomains = modeMatches && trafficActive && !current.needsRefresh && !materials?.certUpdated;
      if (sameDomains) return {status: 'pass', already: true, gateway: current};
      if (netextTunnel && useNetExt) {
        let replacement = null;
        let targetMuxPort = netextTunnel.localPort;
        let targetToken = netextTunnel.handshakeToken;
        if (materials?.certUpdated) {
          replacement = await startLocalEntryForNetExt();
          targetMuxPort = replacement.localPort;
          targetToken = replacement.handshakeToken;
        }
        const revision = ++netextPolicyRevision;
        const built = buildLiveNetExtPolicy({muxPort: targetMuxPort, handshakeToken: targetToken, revision});
        try {
          if ((await integration.readHosts()).managed) {
            if (macHelper && await macHelper.isReady().catch(() => false)) await macHelper.stop().catch(() => {});
            if ((await integration.readHosts()).managed) await integration.stopManagedHosts().catch(() => {});
          }
          await macNetExt.start({policy: built.policy});
          if (replacement) {
            const old = netextTunnel;
            netextTunnel = {...replacement, port: replacement.localPort, domains: [...domains].sort(), policyKey: built.policyKey, revision};
            await closeNetExtEntry(old);
          } else {
            netextTunnel.domains = [...domains].sort();
            netextTunnel.policyKey = built.policyKey;
            netextTunnel.revision = revision;
          }
          return {status: 'pass', started: true, gateway: await status()};
        } catch (err) {
          if (replacement) await closeNetExtEntry(replacement, {force: true});
          throw err;
        }
      }
      // Live zero-downtime update when already managed by the macOS helper.
      if (!useNetExt && helperTunnel && macHelper && await macHelper.isReady().catch(() => false)) {
        let localPort = helperTunnel.localPort;
        let replacement = null;
        if (materials?.certUpdated) {
          replacement = await startLocalEntryForHelper();
          localPort = replacement.localPort;
        }
        try {
          const started = await macHelper.start({port: helperTunnel.port, targetPort: localPort, domains, ownerPid: process.pid});
          if (replacement) {
            const old = helperTunnel;
            helperTunnel = {...replacement, port: started.port || helperTunnel.port, domains: [...domains].sort()};
            await closeHelperEntry(old);
          } else {
            helperTunnel.domains = [...domains].sort();
          }
          return {status: 'pass', started: true, gateway: await status()};
        } catch (err) {
          if (replacement) await closeHelperEntry(replacement);
          if (err?.code === 'PORT_IN_USE') throw err;
          if (err?.code === 'DOMAIN_SCOPE') {
            skipHelper = true;
            await stop();
          } else {
            await stop();
          }
        }
      } else {
        await stop();
      }
    } else if (current.external) {
      const helperPing = macHelper ? await macHelper.ping().catch(() => null) : null;
      if (helperPing?.running && (!entryPort || helperPing.port === entryPort)) {
        await macHelper.stop().catch(() => {});
      } else {
        throw Object.assign(new Error('端口 ' + entryPort + ' 已被其他程序占用，请先关闭占用程序'), {status: 409, code: 'PORT_IN_USE'});
      }
    }

    if (useNetExt) {
      const hostsBefore = await integration.readHosts();
      if (hostsBefore.managed) {
        if (macHelper && await macHelper.isReady().catch(() => false)) await macHelper.stop().catch(() => {});
        if ((await integration.readHosts()).managed) await integration.stopManagedHosts().catch(() => {});
      }
      const local = await startLocalEntryForNetExt();
      const revision = ++netextPolicyRevision;
      const built = buildLiveNetExtPolicy({
        muxPort: local.localPort,
        handshakeToken: local.handshakeToken,
        revision,
      });
      try {
        await macNetExt.start({policy: built.policy});
        netextTunnel = {
          ...local,
          port: local.localPort,
          domains: [...domains].sort(),
          policyKey: built.policyKey,
          revision,
        };
        return {status: 'pass', started: true, gateway: await status()};
      } catch (err) {
        await closeNetExtEntry(local, {force: true});
        throw err;
      }
    }

    const useHelper = Boolean(!skipHelper && macHelper && host?.bindings && services && await macHelper.isReady().catch(() => false));
    const needDarwinElevation = process.platform === 'darwin' && typeof process.getuid === 'function' && process.getuid() !== 0 && entryPort > 0 && entryPort < 1024;
    if (useHelper && (needDarwinElevation || macHelper.forceInTests === true)) {
      const local = await startLocalEntryForHelper();
      try {
        const started = await macHelper.start({port: entryPort, targetPort: local.localPort, domains, ownerPid: process.pid});
        helperTunnel = {...local, port: started.port || entryPort, domains: [...domains].sort()};
        return {status: 'pass', started: true, gateway: await status()};
      } catch (err) {
        await closeHelperEntry(local);
        if (err?.code === 'PORT_IN_USE') throw err;
        if (err?.code === 'DOMAIN_SCOPE' && !needDarwinElevation) throw err;
        if (!err?.transient && err?.code !== 'DOMAIN_SCOPE' && !needDarwinElevation) throw err;
        // Transient helper failure or new plugin virtual-host domains not yet in helper config:
        // fall back cleanly to interactive elevation so the user is never blocked.
      }
    }

    if (needDarwinElevation) {
      const pathEnv = path.dirname(process.execPath) + ':/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin';
      const lines = [
        'export PATH=' + shellQuote(pathEnv),
        'export BRIDGE_HOSTS_DOMAINS=' + shellQuote(domains.join(',')),
        'export BRIDGE_SHARED_DIR=' + shellQuote(sharedDir),
        ...(process.env.BRIDGE_CATALOG_API ? ['export BRIDGE_CATALOG_API=' + shellQuote(process.env.BRIDGE_CATALOG_API)] : []),
        '/bin/bash ' + shellQuote(integration.paths.hostsScript) + ' on',
        'rm -f ' + shellQuote(pidFile),
        ': > ' + shellQuote(outFile) + ' && chmod 644 ' + shellQuote(outFile),
        shellQuote(process.execPath) + ' -e ' + shellQuote(
          'const fs=require("node:fs"),cp=require("node:child_process");'
          + 'const fd=fs.openSync(process.argv[1],"a");'
          + 'const child=cp.spawn(process.execPath,process.argv.slice(2),{detached:true,stdio:["ignore",fd,fd]});'
          + 'child.unref();',
        ) + ' ' + shellQuote(outFile)
          + ' ' + shellQuote(cliPath)
          + ' host --root ' + shellQuote(root)
          + ' --cert ' + shellQuote(integration.paths.serverCert)
          + ' --key ' + shellQuote(integration.paths.serverKey)
          + ' --entry-port ' + entryPort
          + ' --port 0'
          + ' --pid-file ' + shellQuote(pidFile)
          + ' --log ' + shellQuote(logFile),
      ];
      await runDarwinAdmin(lines.join('\n'));
      const ready = await waitPort(entryPort, true, 6000);
      const record = readPidRecord();
      if (!ready || !record) {
        let tail = '';
        try { tail = fs.readFileSync(outFile, 'utf8').trim().split(/\r?\n/).slice(-4).join(' | '); } catch {}
        throw Object.assign(new Error('443 替换网关启动未就绪' + (tail ? '：' + tail : '')), {status: 500, code: 'GATEWAY_START_FAILED'});
      }
      return {status: 'pass', started: true, gateway: await status()};
    }

    if (!host?.bindings || !services) throw Object.assign(new Error('本机曲库宿主未就绪，无法启动替换网关'), {status: 503, code: 'HOST_UNAVAILABLE'});
    await integration.startManagedHosts(domains);
    const peer = createPeerClientResolver(clientFromExecPath);
    const entry = createEntryServer({
      services, bindingStore: host.bindings,
      cert: integration.paths.serverCert, key: integration.paths.serverKey,
      log: logFile, resolveClient: peer.resolveClient,
    });
    let v6 = null;
    try {
      await new Promise((resolve, reject) => {
        entry.once('error', reject);
        entry.listen(entryPort, '127.0.0.1', () => { entry.removeListener('error', reject); resolve(); });
      });
      v6 = await attachIpv6(entry, integration.paths.serverKey, integration.paths.serverCert);
      inProcess = {entry, v6, peer, port: entry.address().port, domains: [...domains].sort()};
      return {status: 'pass', started: true, gateway: await status()};
    } catch (error) {
      try { entry.close(); } catch {}
      try { v6?.close(); } catch {}
      peer.close?.();
      await integration.stopManagedHosts().catch(() => {});
      throw error;
    }
  }

  async function reloadInProcess() {
    if (netextTunnel && macNetExt && await macNetExt.shouldUse().catch(() => false)) {
      const old = netextTunnel;
      const replacement = await startLocalEntryForNetExt();
      const revision = ++netextPolicyRevision;
      const built = buildLiveNetExtPolicy({
        muxPort: replacement.localPort,
        handshakeToken: replacement.handshakeToken,
        revision,
      });
      try {
        await macNetExt.start({policy: built.policy});
        netextTunnel = {
          ...replacement,
          port: replacement.localPort,
          domains: [...built.domains].sort(),
          policyKey: built.policyKey,
          revision,
        };
        await closeNetExtEntry(old);
        return true;
      } catch (error) {
        await closeNetExtEntry(replacement, {force: true});
        throw error;
      }
    }
    if (helperTunnel && macHelper && await macHelper.isReady().catch(() => false)) {
      const old = helperTunnel;
      const replacement = await startLocalEntryForHelper();
      try {
        const started = await macHelper.start({
          port: old.port, targetPort: replacement.localPort, domains: old.domains, ownerPid: process.pid,
        });
        helperTunnel = {...replacement, port: started.port || old.port, domains: [...old.domains]};
        await closeHelperEntry(old);
        return true;
      } catch (error) {
        await closeHelperEntry(replacement);
        throw error;
      }
    }
    if (!inProcess) return false;
    const current = inProcess;
    const savedDomains = [...current.domains];
    inProcess = null;
    await new Promise((r) => current.entry.close(r));
    if (current.v6) await new Promise((r) => current.v6.close(r));
    current.peer?.close?.();
    const peer = createPeerClientResolver(clientFromExecPath);
    const entry = createEntryServer({
      services, bindingStore: host.bindings,
      cert: integration.paths.serverCert, key: integration.paths.serverKey,
      log: logFile, resolveClient: peer.resolveClient,
    });
    let v6 = null;
    try {
      await new Promise((resolve, reject) => {
        entry.once('error', reject);
        entry.listen(current.port, '127.0.0.1', () => { entry.removeListener('error', reject); resolve(); });
      });
      v6 = await attachIpv6(entry, integration.paths.serverKey, integration.paths.serverCert);
      inProcess = {entry, v6, peer, port: entry.address().port, domains: savedDomains};
      return true;
    } catch (error) {
      try { entry.close(); } catch {}
      try { v6?.close(); } catch {}
      peer.close?.();
      throw error;
    }
  }

  function legacyPidInfo() {
    const rec = readPidRecord();
    return rec?.pid ? {pid: rec.pid, pidFile} : null;
  }

  return {status, start: startGateway, stop, reloadInProcess, legacyPidInfo};
}

module.exports = {createGatewayController};
