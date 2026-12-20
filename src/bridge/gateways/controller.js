'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {createEntryServer, clientFromExecPath} = require('./server');
const {attachIpv6, createPeerClientResolver} = require('../index');

const execFileAsync = promisify(execFile);
const shellQuote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";

function createGatewayController({root, stateDir, sharedDir, cliPath, host, services, integration, networkPlan, entryPort = Number(process.env.ENTRY_PORT ?? 443)}) {
  const pidFile = path.join(stateDir, 'entry-gateway.pid');
  const logFile = path.join(stateDir, 'entry-gateway.log');
  const outFile = path.join(stateDir, 'entry-gateway.out.log');
  let inProcess = null;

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

  async function status() {
    const network = networkPlan();
    const domains = network?.interceptDomains || [];
    const hosts = await integration.readHosts();
    const record = readPidRecord();
    const activePort = inProcess ? inProcess.port : (record?.port || entryPort);
    const listening = activePort > 0 ? await integration.isPortListening(activePort) : Boolean(inProcess);
    const managedByPanel = Boolean(inProcess || record);
    const running = Boolean(inProcess || (record && listening));
    const activeDomains = inProcess
      ? [...inProcess.domains].sort()
      : (running && managedByPanel && hosts.managed && typeof integration.readManagedDomains === 'function'
        ? await integration.readManagedDomains() : []);
    const needsRefresh = Boolean(running && managedByPanel && (!hosts.managed || activeDomains.join(',') !== domains.join(',')));
    return {
      supported: true,
      running,
      managedByPanel,
      external: Boolean(!managedByPanel && listening),
      elevated: Boolean(!inProcess && record),
      pid: inProcess ? process.pid : (record?.pid || null),
      port: activePort,
      hostsManaged: hosts.managed === true,
      domains,
      activeDomains,
      needsRefresh,
      needsGateway: domains.length > 0,
      reason: !domains.length ? '请先在首页选择 DJ 软件并连接曲库。' : null,
    };
  }

  async function stop({onlyIfManaged = false} = {}) {
    if (inProcess) {
      const current = inProcess;
      inProcess = null;
      await new Promise((r) => current.entry.close(r));
      if (current.v6) await new Promise((r) => current.v6.close(r));
      current.peer?.close?.();
      await integration.stopManagedHosts();
      return {status: 'pass', stopped: true, gateway: await status()};
    }
    const record = readPidRecord();
    if (onlyIfManaged && !record) return {status: 'pass', already: true, gateway: await status()};
    const hosts = await integration.readHosts();
    if (!record && !hosts.managed) return {status: 'pass', already: true, gateway: await status()};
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
    if (current.running && current.managedByPanel) {
      const sameDomains = current.hostsManaged && !current.needsRefresh && !materials?.certUpdated;
      if (sameDomains) return {status: 'pass', already: true, gateway: current};
      await stop();
    } else if (current.external) {
      throw Object.assign(new Error('端口 ' + entryPort + ' 已被其他程序占用，请先关闭占用程序'), {status: 409, code: 'PORT_IN_USE'});
    }

    const needDarwinElevation = process.platform === 'darwin' && typeof process.getuid === 'function' && process.getuid() !== 0 && entryPort > 0 && entryPort < 1024;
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

  return {status, start: startGateway, stop, reloadInProcess};
}

module.exports = {createGatewayController};
