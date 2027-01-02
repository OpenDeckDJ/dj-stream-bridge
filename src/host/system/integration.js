'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const net = require('node:net');
const crypto = require('node:crypto');
const {execFile, execFileSync} = require('node:child_process');
const {promisify} = require('node:util');
const {generateLocalCA, generateServerCert, generateCRL, certHasCrlUrl} = require('./certificates');
const {parseRegValues} = require('./installed-clients');

const execFileAsync = promisify(execFile);
const LISTEN_PORTS = [17650, 443, 3000];
const DEFAULT_CRL_URL = 'http://127.0.0.1:17650/ca.crl';
const DEPLOYMENT_VERSION = 2;
const PROXY_PORT = 7890;
const NO_DOMAINS = {status: 'skipped', code: 'NO_DOMAINS', message: '未配置需要接管的域名'};
const DISPLAY_NAMES = {djay: 'djay Pro', serato: 'Serato DJ', rekordbox: 'Rekordbox', virtualdj: 'VirtualDJ', traktor: 'Traktor Pro', crossdj: 'Cross DJ'};

const winSystemPath = (...parts) => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...parts);
const winPs = () => winSystemPath('WindowsPowerShell', 'v1.0', 'powershell.exe');
const winCertutil = winSystemPath('certutil.exe');
const winIpconfig = winSystemPath('ipconfig.exe');
const pluginFileName = () => (process.platform === 'win32' ? 'DJMusicBridge.dll' : 'DJMusicBridge.bundle');

function expandWinEnvVars(raw, env = process.env) {
  return String(raw || '').replace(/%([^%]+)%/g, (match, name) => {
    if (env[name] !== undefined) return env[name];
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? env[key] : match;
  });
}

function queryWinRegValue(key, valueName, env = process.env) {
  try {
    const regExe = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    const out = execFileSync(regExe, ['query', key, '/v', valueName], {
      windowsHide: true, timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = parseRegValues(out);
    const hit = parsed.find((item) => item.name.toLowerCase() === String(valueName).toLowerCase()) || parsed[0];
    return hit ? hit.value : null;
  } catch {
    return null;
  }
}

function resolveVirtualDjPluginDir({
  platform = process.platform,
  arch = process.arch,
  homeDir = os.homedir(),
  env = process.env,
  existsSync = fs.existsSync,
  queryReg = null,
} = {}) {
  if (platform !== 'win32') {
    return path.join(homeDir, 'Library', 'Application Support', 'VirtualDJ', arch === 'arm64' ? 'PluginsMacArm' : 'PluginsMac', 'OnlineSources');
  }
  const p = path.win32;
  const realProfile = env.USERPROFILE ? p.resolve(env.USERPROFILE).toLowerCase() : null;
  const currentHome = p.resolve(homeDir).toLowerCase();
  const canQueryLiveReg = typeof queryReg === 'function' || !realProfile || currentHome === realProfile;
  const readReg = (key, valueName) => {
    if (!canQueryLiveReg) return null;
    try {
      const raw = typeof queryReg === 'function' ? queryReg(key, valueName) : queryWinRegValue(key, valueName, env);
      const expanded = expandWinEnvVars(raw, env).replace(/^"|"$/g, '').trim();
      return expanded && p.isAbsolute(expanded) ? expanded : null;
    } catch { return null; }
  };

  const candidates = [];
  const seen = new Set();
  const pushBase = (base) => {
    if (!base) return;
    const norm = p.normalize(base);
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(norm);
  };

  // 1. VirtualDJ custom HomeFolder (highest priority if configured by user).
  const vdjHome = readReg('HKCU\\Software\\VirtualDJ', 'HomeFolder');
  if (vdjHome) pushBase(vdjHome);

  // 2. Real Windows Documents folder (handles OneDrive backup & moved D:\Documents).
  const personalUser = readReg('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', 'Personal');
  if (personalUser) pushBase(p.join(personalUser, 'VirtualDJ'));
  const personalShell = readReg('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders', 'Personal');
  if (personalShell) pushBase(p.join(personalShell, 'VirtualDJ'));

  // 3. Common VirtualDJ / OneDrive locations when running under the real user profile.
  if (canQueryLiveReg) {
    if (env.LOCALAPPDATA) pushBase(p.join(env.LOCALAPPDATA, 'VirtualDJ'));
    for (const odVar of [env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial]) {
      if (!odVar) continue;
      pushBase(p.join(odVar, 'Documents', 'VirtualDJ'));
      pushBase(p.join(odVar, '文档', 'VirtualDJ'));
    }
  }
  pushBase(p.join(homeDir, 'OneDrive', 'Documents', 'VirtualDJ'));
  pushBase(p.join(homeDir, 'Documents', 'VirtualDJ'));

  const pick = (fn) => candidates.find((base) => { try { return Boolean(fn(base)); } catch { return false; } });
  const chosen = pick((base) => existsSync(p.join(base, 'Plugins64', 'OnlineSources')))
    || pick((base) => existsSync(p.join(base, 'Plugins64')))
    || pick((base) => existsSync(base))
    || pick((base) => existsSync(p.dirname(base)))
    || p.join(homeDir, 'Documents', 'VirtualDJ');
  return p.join(chosen, 'Plugins64', 'OnlineSources');
}

async function pickClientExecutable(clientId = 'virtualdj') {
  const label = DISPLAY_NAMES[clientId] || 'DJ 软件';
  if (process.platform === 'win32') {
    const title = ('选择 ' + label + ' 主程序（.exe）').replace(/'/g, "''");
    const psCmd = [
      "$ErrorActionPreference='Stop'",
      '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
      `$dlg.Title = '${title}'`,
      "$dlg.Filter = '应用程序 (*.exe)|*.exe|所有文件 (*.*)|*.*'",
      '$dlg.CheckFileExists = $true',
      '$dlg.DereferenceLinks = $true',
      '$dlg.RestoreDirectory = $true',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$res = $dlg.ShowDialog($owner)',
      '$owner.Dispose()',
      "if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileName) { [Console]::Write($dlg.FileName) }",
    ].join('; ');
    const {stdout} = await execFileAsync(winPs(), ['-STA', '-NoProfile', '-NonInteractive', '-Command', psCmd], {
      windowsHide: true, timeout: 120000, encoding: 'utf8',
    });
    const picked = String(stdout || '').trim();
    return picked ? {cancelled: false, path: picked} : {cancelled: true, path: null};
  }
  if (process.platform === 'darwin') {
    const prompt = ('选择 ' + label + ' 应用').replace(/"/g, '\\"');
    try {
      const {stdout} = await execFileAsync('/usr/bin/osascript', [
        '-e', `POSIX path of (choose file of type {"com.apple.application-bundle"} with prompt "${prompt}" default location (POSIX file "/Applications"))`,
      ], {timeout: 120000, encoding: 'utf8'});
      const picked = String(stdout || '').trim().replace(/\/+$/, '');
      return picked ? {cancelled: false, path: picked} : {cancelled: true, path: null};
    } catch (e) {
      const msg = String(e.stderr || e.message || '');
      if (/canceled|cancelled|-128/i.test(msg)) return {cancelled: true, path: null};
      throw e;
    }
  }
  throw Object.assign(new Error('当前系统不支持文件选择器，请直接粘贴路径'), {status: 501, code: 'UNSUPPORTED'});
}
const inside = (file, root) => { const t = path.resolve(file), b = path.resolve(root); return t === b || t.startsWith(b + path.sep); };
const fingerprintOf = (pem) => new crypto.X509Certificate(pem).fingerprint256;
const bundleRootOf = (exe) => (/^(.+?\.app)\/Contents\/MacOS\//i.exec(String(exe || '')) || [])[1] || null;
const isHelperBinary = (file) => /QtWebEngineProcess|[\\/]Package Cache[\\/]|[\\/]Windows[\\/]Installer[\\/]/i.test(String(file || ''));
const certResult = (filesPresent, authorizationError = null, status = 'fail') => ({
  status, filesPresent, chainTrusted: false, systemTrusted: false, fingerprint: null, authorizationError,
});

function normalizeAppVersion(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\s*,\s*\d+){1,3}$/.test(trimmed)) return trimmed.replace(/\s*,\s*/g, '.');
  return trimmed;
}

function clientEdition(profile, file) {
  if (profile === 'virtualdj') return 'unknown';
  if (profile !== 'serato') return null;
  const text = String(file || '');
  if (/serato\s*dj\s*pro/i.test(text)) return 'pro';
  if (/serato\s*dj\s*lite/i.test(text)) return 'lite';
  return null;
}

function clientDisplayName(profile) {
  return DISPLAY_NAMES[profile] || profile;
}

function summarizeClientEntries(entries, runtimeInfo, pluginStateOf = () => 'not_tested') {
  const versionsMap = runtimeInfo && typeof runtimeInfo === 'object' ? runtimeInfo.versions : null;
  const runningSet = runtimeInfo && typeof runtimeInfo === 'object' ? runtimeInfo.runningSet : null;
  const psOutput = typeof runtimeInfo === 'string' ? runtimeInfo : (runtimeInfo?.psOutput || '');
  const groups = new Map();
  for (const entry of entries || []) {
    if (!entry?.profile || isHelperBinary(entry.file)) continue;
    if (!groups.has(entry.profile)) groups.set(entry.profile, []);
    const rawVersion = versionsMap ? (versionsMap[entry.file] || null) : readAppVersion(entry.file);
    groups.get(entry.profile).push({
      file: entry.file,
      edition: clientEdition(entry.profile, entry.file),
      version: normalizeAppVersion(rawVersion),
      running: runningSet ? Boolean(entry.file && runningSet.has(entry.file.toLowerCase())) : Boolean(psOutput && entry.file && psOutput.includes(entry.file)),
    });
  }
  const editionRank = (profile, edition) => (profile === 'serato' ? (edition === 'pro' ? 2 : edition === 'lite' ? 1 : 0) : 0);
  return [...groups.entries()].map(([profile, list]) => {
    list.sort((a, b) => (Number(b.running) - Number(a.running))
      || (editionRank(profile, b.edition) - editionRank(profile, a.edition))
      || compareVersions(a.version, b.version)
      || String(a.file).localeCompare(String(b.file)));
    const primary = list[0];
    return {
      clientId: profile, installationId: primary.file, displayName: clientDisplayName(profile, primary.edition),
      version: primary.version || null, versions: [...new Set(list.map((i) => i.version).filter(Boolean))],
      installCount: list.length, architecture: process.arch, running: list.some((i) => i.running),
      edition: primary.edition,
      pluginState: profile === 'virtualdj' ? pluginStateOf() : 'not_tested',
      availableModes: profile === 'virtualdj' ? ['native', 'managed'] : ['managed'],
    };
  });
}

function hashTree(target) {
  if (!fs.existsSync(target)) return null;
  const hash = crypto.createHash('sha256');
  const walk = (file) => {
    hash.update(path.relative(target, file));
    if (fs.statSync(file).isDirectory()) { for (const name of fs.readdirSync(file).sort()) walk(path.join(file, name)); return; }
    hash.update(fs.readFileSync(file));
  };
  walk(target);
  return hash.digest('hex');
}

function compareVersions(left, right) {
  const a = String(left || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  const b = String(right || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) { const d = (b[i] || 0) - (a[i] || 0); if (d) return d; }
  return 0;
}

function bundleVersion(target) {
  const plist = path.join(target, 'Contents', 'Info.plist');
  if (!fs.existsSync(plist)) return null;
  const m = fs.readFileSync(plist, 'utf8').match(/CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/);
  return m ? m[1] : null;
}

function readAppVersion(executable) {
  const appDir = bundleRootOf(executable);
  if (!appDir) return null;
  const fromXml = bundleVersion(appDir);
  if (fromXml) return fromXml;
  if (process.platform === 'darwin') {
    const plist = path.join(appDir, 'Contents', 'Info.plist');
    if (fs.existsSync(plist)) {
      try {
        return execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plist],
          {encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore']}).trim() || null;
      } catch { return null; }
    }
  }
  return null;
}

async function inspectRuntimeApps(entries) {
  if (process.platform === 'darwin') {
    try { return {psOutput: (await execFileAsync('/bin/ps', ['-axo', 'comm='], {timeout: 2000})).stdout || '', versions: null, runningSet: null}; }
    catch { return {psOutput: '', versions: null, runningSet: null}; }
  }
  if (process.platform === 'win32') {
    const files = [...new Set((entries || []).map((i) => i?.file).filter(Boolean))];
    if (!files.length) return {psOutput: '', versions: {}, runningSet: new Set()};
    try {
      const cmd = [
        "$ErrorActionPreference='SilentlyContinue'", '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
        '$files=ConvertFrom-Json $env:DJ_APP_PATHS; $versions=@{}',
        'foreach($p in $files){if(Test-Path -LiteralPath $p){$vi=(Get-Item -LiteralPath $p).VersionInfo; $v=if($vi.ProductVersion){$vi.ProductVersion.Trim()}elseif($vi.FileVersion){$vi.FileVersion.Trim()}else{$null}; if($v){$versions[$p]=$v}}}',
        '$running=@(Get-Process|ForEach-Object{try{$_.Path}catch{}}|Where-Object{$_})',
        'ConvertTo-Json -InputObject @{versions=$versions;running=$running} -Compress',
      ].join('; ');
      const {stdout} = await execFileAsync(winPs(), ['-NoProfile', '-NonInteractive', '-Command', cmd],
        {env: {...process.env, DJ_APP_PATHS: JSON.stringify(files)}, windowsHide: true, timeout: 12000});
      const parsed = JSON.parse(stdout || '{}');
      return {psOutput: '', versions: parsed.versions || {}, runningSet: new Set((parsed.running || []).map((i) => String(i).toLowerCase()))};
    } catch { return {psOutput: '', versions: {}, runningSet: new Set()}; }
  }
  return {psOutput: '', versions: null, runningSet: null};
}

const parseDomains = (list, envValue) => [...new Set([
  ...(Array.isArray(list) ? list : []), ...String(envValue || '').split(/[,\s]+/),
].map((i) => String(i || '').trim().toLowerCase()).filter((i) => /^[a-z0-9.-]+$/.test(i)))];

async function runWinElevatedPowerShell(psScript, timeout = 180000) {
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const elevate = `$p = Start-Process -FilePath '${winPs().replace(/'/g, "''")}' -Verb RunAs -PassThru -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}'; if ($p.ExitCode -ne 0) { exit $p.ExitCode }`;
  await execFileAsync(winPs(), ['-NoProfile', '-NonInteractive', '-Command', elevate], {windowsHide: true, timeout});
}

async function replaceWindowsFile(staged, target) {
  const bytes = await fsp.readFile(staged);
  try {
    await fsp.mkdir(path.dirname(target), {recursive: true});
    await fsp.writeFile(target, bytes);
    return;
  } catch {}
  const escapedStaged = staged.replace(/'/g, "''");
  const escapedTarget = target.replace(/'/g, "''");
  const writeCmd = [
    "$ErrorActionPreference='Stop'",
    `$s='${escapedStaged}'; $t='${escapedTarget}'`,
    '$dir=[IO.Path]::GetDirectoryName($t); if($dir -and -not (Test-Path -LiteralPath $dir)){[IO.Directory]::CreateDirectory($dir)|Out-Null}',
    '$it=Get-Item -LiteralPath $t -Force -ErrorAction SilentlyContinue; if($it -and $it.IsReadOnly){$it.IsReadOnly=$false}',
    '[IO.File]::WriteAllBytes($t,[IO.File]::ReadAllBytes($s))',
    '& "$env:SystemRoot\\System32\\ipconfig.exe" /flushdns | Out-Null',
  ].join('; ');
  await runWinElevatedPowerShell(writeCmd, 180000);
}

function isIpv6LoopbackUsable(timeoutMs = 350) {
  return new Promise((resolve) => {
    const server = net.createServer((sock) => sock.end());
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { server.close(() => resolve(ok)); } catch { resolve(ok); }
    };
    server.once('error', () => finish(false));
    server.listen(0, '::1', () => {
      const sock = net.createConnection({host: '::1', port: server.address().port});
      sock.setTimeout(timeoutMs, () => { sock.destroy(); finish(false); });
      sock.once('connect', () => { sock.end(); finish(true); });
      sock.once('error', () => { sock.destroy(); finish(false); });
    });
  });
}

function extractManagedDomains(text, session) {
  const hosts = new Set();
  const marker = session ? '# dj-music-bridge ' + session : '# dj-music-bridge ';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.includes(marker)) continue;
    const m = /^(?:127\.0\.0\.1|::1)\s+([a-z0-9.-]+)\s+# dj-music-bridge\s+([0-9a-f-]+)$/i.exec(line);
    if (!m) continue;
    if (session && m[2].toLowerCase() !== String(session).toLowerCase()) continue;
    hosts.add(m[1].toLowerCase());
  }
  return [...hosts].sort();
}

async function applyWindowsHosts(hostsFile, markerFile, domains, {includeIpv6} = {}) {
  const session = crypto.randomUUID();
  // Windows 默认仅写 IPv4 127.0.0.1，避免系统 DNS 优先返回 ::1 后在 TUN/WFP 阻断 IPv6 时导致客户端回环失败。
  const useIpv6 = includeIpv6 === true;
  const lines = domains.flatMap((h) => (useIpv6
    ? [`127.0.0.1 ${h} # dj-music-bridge ${session}`, `::1 ${h} # dj-music-bridge ${session}`]
    : [`127.0.0.1 ${h} # dj-music-bridge ${session}`]));
  const target = fs.existsSync(hostsFile) ? fs.realpathSync(hostsFile) : hostsFile;
  const original = fs.existsSync(target) ? await fsp.readFile(target) : Buffer.alloc(0);
  const eol = original.includes(Buffer.from('\r\n')) || original.length === 0 ? '\r\n' : '\n';
  const lead = original.length > 0 && original[original.length - 1] !== 0x0a ? eol : '';
  const leadMarker = lead === '\r\n' ? ['# lead=crlf'] : lead === '\n' ? ['# lead=lf'] : [];
  const next = Buffer.concat([original, Buffer.from(lead + lines.join(eol) + eol, 'latin1')]);
  await fsp.mkdir(path.dirname(markerFile), {recursive: true});
  await fsp.writeFile(markerFile, [session, ...leadMarker, ...lines].join('\n') + '\n', {mode: 0o600});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-hosts-')), staged = path.join(dir, 'hosts');
  try {
    await fsp.writeFile(staged, next, {mode: 0o644});
    await replaceWindowsFile(staged, target);
    await execFileAsync(winIpconfig, ['/flushdns'], {windowsHide: true, timeout: 5000}).catch(() => {});
    return session;
  } catch (e) {
    await fsp.rm(markerFile, {force: true}).catch(() => {});
    const msg = String(e.code || '') + ' ' + String(e.stderr || '') + ' ' + String(e.message || '');
    if (/EACCES|EPERM|Unauthorized|denied|canceled|cancelled|1223|取消|拒绝/i.test(msg)) {
      throw Object.assign(new Error('需要管理员权限修改 hosts（请在 Windows UAC 弹窗中点击「是」）'), {code: 'ELEVATION_REQUIRED'});
    }
    throw e;
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}

const probePortHost = (host, port) => new Promise((resolve) => {
  const sock = net.createConnection({host, port});
  let settled = false;
  const done = (state) => {
    if (settled) return;
    settled = true;
    sock.destroy();
    resolve(state);
  };
  sock.setTimeout(350, () => done('unknown'));
  sock.once('connect', () => done('listen'));
  sock.once('error', (e) => done(e.code === 'ECONNREFUSED' ? 'closed' : e.code === 'EACCES' ? 'restricted' : 'unknown'));
});

async function listenState(port) {
  const v4 = await probePortHost('127.0.0.1', port);
  if (v4 === 'listen') return 'listen';
  const v6 = await probePortHost('::1', port);
  return v6 === 'listen' ? 'listen' : v4;
}

function probeTls({cert, key, ca, servername = 'localhost'}) {
  return new Promise((resolve) => {
    const server = tls.createServer({cert, key}, (socket) => socket.end());
    const finish = (r) => server.close(() => resolve(r));
    server.once('error', (e) => resolve({authorized: false, authorizationError: e.message, fingerprint: null}));
    server.listen(0, '127.0.0.1', () => {
      const sock = tls.connect({host: '127.0.0.1', port: server.address().port, servername, ca, rejectUnauthorized: true}, () => {
        const res = {authorized: sock.authorized === true, authorizationError: sock.authorizationError || null, fingerprint: sock.getPeerCertificate().fingerprint256 || null};
        sock.end();
        finish(res);
      });
      sock.setTimeout(4000, () => sock.destroy(new Error('TLS 验证超时')));
      sock.once('error', (e) => finish({authorized: false, authorizationError: e.message, fingerprint: null}));
    });
  });
}

const runAdminOsascript = (shellPrefix, arg) => execFileAsync('/usr/bin/osascript', ['-e',
  `on run argv\ndo shell script "${shellPrefix} " & quoted form of (item 1 of argv) with administrator privileges\nend run`, arg], {timeout: 180000});

const runAdminFile = (scriptFile) => execFileAsync('/usr/bin/osascript', ['-e',
  'on run argv\ndo shell script "/bin/bash " & quoted form of (item 1 of argv) with administrator privileges\nend run', scriptFile], {timeout: 180000});

const shellQuote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";

function createPlatformIntegration({stateDir, rootDir, sharedDir, installDir = path.resolve(__dirname, '..', '..', '..'), recovery, homeDir = os.homedir(), certDir, certDomains, hostsDomains, networkPlan, crlUrl = DEFAULT_CRL_URL, macHelper = null} = {}) {
  if (!stateDir || !rootDir || !recovery) throw new Error('平台集成缺少状态目录或恢复引擎');
  const certificates = certDir || path.join(rootDir, 'certs');
  const clientSharedDir = sharedDir || path.join(rootDir, 'shared');
  const vdjPluginDir = resolveVirtualDjPluginDir({homeDir});
  const pickFile = (...candidates) => candidates.find((p) => fs.existsSync(p)) || candidates[0];
  const paths = {
    caCert: path.join(certificates, 'ca.pem'), caKey: path.join(certificates, 'ca.key'),
    caCrl: path.join(certificates, 'ca.crl'),
    serverCert: path.join(certificates, 'server.pem'), serverKey: path.join(certificates, 'server.key'),
    pluginDir: vdjPluginDir, pluginDest: path.join(vdjPluginDir, pluginFileName()),
    pluginSource: pickFile(
      path.join(rootDir, 'native', 'virtualdj', 'build', pluginFileName()),
      path.join(installDir, 'native', 'virtualdj', 'build', pluginFileName()),
    ),
    hostsScript: pickFile(
      path.join(rootDir, 'src', 'bridge', 'system', 'hosts.sh'),
      path.join(installDir, 'src', 'bridge', 'system', 'hosts.sh'),
    ),
    hostsRollback: pickFile(
      path.join(rootDir, 'src', 'bridge', 'system', 'rollback-hosts.js'),
      path.join(installDir, 'src', 'bridge', 'system', 'rollback-hosts.js'),
    ),
    hostsFile: process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts') : '/etc/hosts',
    hostsMarker: process.platform === 'win32' ? path.join(stateDir, 'hosts-session.txt') : '/etc/hosts.dj-music-bridge-session',
  };

  const isPluginOwned = (dest) => recovery.receipts().some((r) => r.resources.some((i) => i.kind === 'plugin' && i.resourceId === dest && i.ownership !== 'preexisting' && i.state === 'applied'));
  function pluginStatus() {
    const dest = paths.pluginDest;
    if (!fs.existsSync(dest)) return {state: 'missing', version: null, fingerprint: null, protected: false};
    const owned = isPluginOwned(dest);
    return {state: owned ? 'installed' : 'protected', version: bundleVersion(dest), fingerprint: hashTree(dest), protected: !owned};
  }

  function summarizeClients(entries, runtimeInfo) {
    return summarizeClientEntries(entries, runtimeInfo, () => pluginStatus().state);
  }

  async function systemCaPem() {
    try {
      if (process.platform === 'win32') {
        const cmd = "$ErrorActionPreference='SilentlyContinue'; $certs=@(Get-ChildItem -Path Cert:\\CurrentUser\\Root) + @(Get-ChildItem -Path Cert:\\LocalMachine\\Root); $lines=foreach($c in $certs){'-----BEGIN CERTIFICATE-----'; ([Convert]::ToBase64String($c.RawData,'InsertLineBreaks')); '-----END CERTIFICATE-----'}; $lines -join \"`n\"";
        return (await execFileAsync(winPs(), ['-NoProfile', '-NonInteractive', '-Command', cmd], {windowsHide: true, timeout: 8000})).stdout;
      }
    } catch {}
    return '';
  }

  async function verifyDarwinTrust(certPath, servername = 'localhost') {
    try {
      await execFileAsync('/usr/bin/security', ['verify-cert', '-L', '-p', 'ssl', '-s', servername, '-c', certPath, '-q'], {timeout: 8000});
      return {trusted: true, error: null};
    } catch (e) {
      const out = String(e.stderr || e.stdout || e.message || '').trim();
      const m = out.match(/Cert Verify Result:\s*(.+)/);
      return {trusted: false, error: m ? m[1].trim() : (out.split(/\r?\n/).find(Boolean) || 'macOS 系统未信任此根证书')};
    }
  }

  async function verifyWinTrust(caBuf) {
    try {
      const tp = new crypto.X509Certificate(caBuf).fingerprint.replace(/:/g, '').toUpperCase();
      const cmd = "$ErrorActionPreference='SilentlyContinue'; $tp=$env:DJ_CA_TP; "
        + "$lm=@(Get-ChildItem Cert:\\LocalMachine\\Root | Where-Object { $_.Thumbprint -eq $tp }); "
        + "if($lm.Count -gt 0){'MACHINE'}else{"
        + "$cu=@(Get-ChildItem Cert:\\CurrentUser\\Root | Where-Object { $_.Thumbprint -eq $tp }); "
        + "if($cu.Count -gt 0){'USER_ONLY'}else{'UNTRUSTED'}}";
      const {stdout} = await execFileAsync(winPs(), ['-NoProfile', '-NonInteractive', '-Command', cmd],
        {env: {...process.env, DJ_CA_TP: tp}, windowsHide: true, timeout: 8000});
      const state = String(stdout || '').trim();
      if (state === 'MACHINE') return {trusted: true, error: null};
      if (state === 'USER_ONLY') {
        return {trusted: false, error: '证书仅安装在当前用户存储中。请重新点击验证，将其安装到本机根证书存储以兼容 Serato 等桌面软件。'};
      }
      return {trusted: false, error: 'Windows 本机根证书存储中未找到此证书'};
    } catch (e) {
      return {trusted: false, error: e.message || 'Windows 证书信任验证失败'};
    }
  }

  async function verifyMaterial(caPem) {
    if (![paths.caCert, paths.caKey, paths.serverCert, paths.serverKey].every((f) => fs.existsSync(f))) return certResult(false, '证书文件不完整');
    const ca = fs.readFileSync(paths.caCert), cert = fs.readFileSync(paths.serverCert), key = fs.readFileSync(paths.serverKey);
    const fingerprint = fingerprintOf(ca);
    const chain = await probeTls({cert, key, ca, servername: 'localhost'});
    let systemTrusted = false, authorizationError = chain.authorizationError;
    if (process.platform === 'darwin') {
      const sys = await verifyDarwinTrust(paths.serverCert, 'localhost');
      systemTrusted = chain.authorized === true && sys.trusted === true;
      authorizationError = sys.trusted ? chain.authorizationError : (sys.error || 'CSSMERR_TP_NOT_TRUSTED');
    } else if (process.platform === 'win32') {
      const sys = await verifyWinTrust(ca);
      systemTrusted = chain.authorized === true && sys.trusted === true;
      authorizationError = sys.trusted ? chain.authorizationError : (sys.error || 'WINDOWS_ROOT_NOT_TRUSTED');
    } else if (caPem) {
      const sys = await probeTls({cert, key, ca: caPem, servername: 'localhost'});
      systemTrusted = sys.authorized === true && sys.fingerprint === fingerprintOf(cert);
      authorizationError = sys.authorizationError;
    }
    return {status: chain.authorized && systemTrusted ? 'pass' : 'fail', filesPresent: true, chainTrusted: chain.authorized === true, systemTrusted, fingerprint, authorizationError};
  }

  async function readCa() {
    if (!fs.existsSync(paths.caCert)) return {exists: false, installed: false, fingerprint: null, systemTrusted: false};
    const fingerprint = fingerprintOf(fs.readFileSync(paths.caCert));
    const v = await verifyMaterial(await systemCaPem());
    return {exists: true, installed: v.systemTrusted === true, fingerprint, systemTrusted: v.systemTrusted === true};
  }

  async function readPlugin(resource) {
    if (!inside(resource.resourceId, paths.pluginDir)) throw Object.assign(new Error('插件路径超出 VirtualDJ 插件目录'), {code: 'PATH_DENIED'});
    return fs.existsSync(resource.resourceId)
      ? {exists: true, fingerprint: hashTree(resource.resourceId), version: bundleVersion(resource.resourceId)}
      : {exists: false, fingerprint: null, version: null};
  }

  async function readHosts() {
    let session = null;
    if (fs.existsSync(paths.hostsMarker)) {
      try {
        session = fs.readFileSync(paths.hostsMarker, 'utf8').split(/\r?\n/)[0] || null;
      } catch (e) {
        if (e.code !== 'EACCES' && e.code !== 'EPERM') throw e;
        try {
          const m = fs.readFileSync(paths.hostsFile, 'utf8').match(/# dj-music-bridge ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i);
          session = m ? m[1] : null;
        } catch {}
      }
    }
    let hostsHasSession = false;
    if (session) { try { hostsHasSession = fs.readFileSync(paths.hostsFile, 'utf8').includes(session); } catch {} }
    return {managed: Boolean(session && hostsHasSession), session, hostsHasSession};
  }

  async function readManagedDomains() {
    const info = await readHosts();
    if (!info.managed || !info.session) return [];
    try {
      const markerDomains = extractManagedDomains(fs.readFileSync(paths.hostsMarker, 'utf8'), info.session);
      if (markerDomains.length) return markerDomains;
    } catch {}
    try {
      return extractManagedDomains(fs.readFileSync(paths.hostsFile, 'utf8'), info.session);
    } catch { return []; }
  }

  async function trustCommand(certPath) {
    if (process.platform === 'darwin') {
      const loginKeychain = path.join(homeDir, 'Library', 'Keychains', 'login.keychain-db');
      try {
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
          return await execFileAsync('/usr/bin/security', ['add-trusted-cert', '-d', '-r', 'trustRoot', '-k', '/Library/Keychains/System.keychain', certPath], {timeout: 180000});
        }
        if (fs.existsSync(loginKeychain)) {
          return await execFileAsync('/usr/bin/security', ['add-trusted-cert', '-r', 'trustRoot', '-k', loginKeychain, certPath], {timeout: 180000});
        }
        return await execFileAsync('/usr/bin/security', ['add-trusted-cert', '-r', 'trustRoot', certPath], {timeout: 180000});
      } catch (e) {
        const msg = String(e.stderr || e.message || '');
        if (/canceled|cancelled|-128|user interaction/i.test(msg)) {
          throw Object.assign(new Error('证书授权未完成。请在 macOS 的提示框中输入密码或使用触控 ID 确认。'), {status: 422, code: 'CERT_AUTH_DENIED'});
        }
        throw e;
      }
    }
    if (process.platform === 'win32') {
      const hasCrl = fs.existsSync(paths.caCrl);
      try {
        await execFileAsync(winCertutil, ['-addstore', 'Root', certPath], {windowsHide: true, timeout: 180000});
        if (hasCrl) await execFileAsync(winCertutil, ['-addstore', 'CA', paths.caCrl], {windowsHide: true, timeout: 60000}).catch(() => {});
        return;
      } catch {}
      const escapedCert = certPath.replace(/'/g, "''");
      const escapedCrl = paths.caCrl.replace(/'/g, "''");
      const psCmd = [
        "$ErrorActionPreference='Stop'",
        `$c='${escapedCert}'`,
        '& "$env:SystemRoot\\System32\\certutil.exe" -addstore Root $c | Out-Null',
        'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
        ...(hasCrl ? ["$ErrorActionPreference='SilentlyContinue'", `$crl='${escapedCrl}'; if (Test-Path -LiteralPath $crl) { & "$env:SystemRoot\\System32\\certutil.exe" -addstore CA $crl | Out-Null }`, 'exit 0'] : []),
      ].join('; ');
      try {
        return await runWinElevatedPowerShell(psCmd, 180000);
      } catch (e) {
        const msg = String(e.stderr || e.message || '');
        if (/canceled|cancelled|1223|取消|拒绝|EACCES|EPERM|Unauthorized/i.test(msg)) {
          throw Object.assign(new Error('证书授权未完成。请在 Windows 管理员权限弹窗（UAC）中点击「是」确认。'), {status: 422, code: 'CERT_AUTH_DENIED'});
        }
        throw e;
      }
    }
    throw Object.assign(new Error('当前系统不支持安装此根证书。'), {code: 'UNSUPPORTED'});
  }

  async function removeTrust(certPath) {
    if (!fs.existsSync(certPath)) return;
    if (process.platform === 'darwin') {
      const loginKeychain = path.join(homeDir, 'Library', 'Keychains', 'login.keychain-db');
      const sha1 = new crypto.X509Certificate(fs.readFileSync(certPath)).fingerprint.replace(/:/g, '');
      await execFileAsync('/usr/bin/security', ['remove-trusted-cert', certPath], {timeout: 60000}).catch(() => {});
      if (fs.existsSync(loginKeychain)) {
        await execFileAsync('/usr/bin/security', ['delete-certificate', '-Z', sha1, loginKeychain], {timeout: 60000}).catch(() => {});
      }
      try {
        const sysOut = (await execFileAsync('/usr/bin/security', ['find-certificate', '-a', '-Z', '/Library/Keychains/System.keychain'], {timeout: 8000})).stdout || '';
        if (sysOut.toUpperCase().includes(sha1.toUpperCase())) {
          await runAdminOsascript('security remove-trusted-cert -d', certPath).catch(() => {});
          await runAdminOsascript('security delete-certificate -Z ' + sha1, '/Library/Keychains/System.keychain').catch(() => {});
        }
      } catch {}
      return;
    }
    if (process.platform === 'win32') {
      const sha1 = new crypto.X509Certificate(fs.readFileSync(certPath)).fingerprint.replace(/:/g, '').toUpperCase();
      const crlSha1 = fs.existsSync(paths.caCrl)
        ? crypto.createHash('sha1').update(fs.readFileSync(paths.caCrl)).digest('hex').toUpperCase()
        : null;
      await execFileAsync(winCertutil, ['-user', '-delstore', 'Root', sha1], {windowsHide: true, timeout: 60000}).catch(() => {});
      if (crlSha1) await execFileAsync(winCertutil, ['-user', '-delstore', 'CA', crlSha1], {windowsHide: true, timeout: 60000}).catch(() => {});
      const checkCmd = "$ErrorActionPreference='SilentlyContinue'; $tp=$env:DJ_CA_TP; "
        + "if(@(Get-ChildItem Cert:\\LocalMachine\\Root | Where-Object { $_.Thumbprint -eq $tp }).Count -gt 0){'YES'}else{'NO'}";
      const hasMachine = await execFileAsync(winPs(), ['-NoProfile', '-NonInteractive', '-Command', checkCmd],
        {env: {...process.env, DJ_CA_TP: sha1}, windowsHide: true, timeout: 8000}).then((r) => String(r.stdout || '').trim() === 'YES', () => true);
      if (!hasMachine) return;
      try {
        await execFileAsync(winCertutil, ['-delstore', 'Root', sha1], {windowsHide: true, timeout: 60000});
        if (crlSha1) await execFileAsync(winCertutil, ['-delstore', 'CA', crlSha1], {windowsHide: true, timeout: 60000}).catch(() => {});
        return;
      } catch {}
      const psCmd = [
        "$ErrorActionPreference='Stop'",
        `$tp='${sha1}'`,
        '& "$env:SystemRoot\\System32\\certutil.exe" -delstore Root $tp | Out-Null',
        'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
        ...(crlSha1 ? ["$ErrorActionPreference='SilentlyContinue'", `& "$env:SystemRoot\\System32\\certutil.exe" -delstore CA '${crlSha1}' | Out-Null`, 'exit 0'] : []),
      ].join('; ');
      await runWinElevatedPowerShell(psCmd, 180000);
    }
  }

  recovery.register('ca', {
    read: readCa,
    async restore(resource) {
      const current = await readCa();
      if (resource.expected && current.fingerprint && current.fingerprint !== resource.expected.fingerprint) throw Object.assign(new Error('证书指纹与回执不一致'), {code: 'CA_MISMATCH'});
      if (current.systemTrusted) await removeTrust(paths.caCert);
      if (resource.ownership === 'created') {
        for (const f of [paths.caCert, paths.caKey, paths.caCrl, paths.serverCert, paths.serverKey]) if (inside(f, certificates)) await fsp.rm(f, {force: true});
      }
    },
  });

  recovery.register('plugin', {
    read: readPlugin,
    async restore(resource) {
      if (!inside(resource.resourceId, paths.pluginDir)) throw Object.assign(new Error('插件路径超出 VirtualDJ 插件目录'), {code: 'PATH_DENIED'});
      if (resource.ownership === 'preexisting') return;
      if (!resource.before || resource.before.exists === false) return fsp.rm(resource.resourceId, {recursive: true, force: true});
      if (resource.backupPath && inside(resource.backupPath, stateDir)) {
        await fsp.rm(resource.resourceId, {recursive: true, force: true});
        await fsp.cp(resource.backupPath, resource.resourceId, {recursive: true});
      }
    },
  });

  recovery.register('hosts', {
    read: readHosts,
    async restore(resource) {
      if (!fs.existsSync(paths.hostsRollback) || !fs.existsSync(paths.hostsMarker)) return;
      const current = await readHosts();
      if (!resource.expected || !current.session || resource.expected.session !== current.session) throw Object.assign(new Error('hosts 记录与回执不一致'), {code: 'HOSTS_MISMATCH'});
      if (process.platform === 'darwin' && typeof process.getuid === 'function' && process.getuid() !== 0 && fs.existsSync(paths.hostsScript)) {
        if (macHelper && await macHelper.isReady().catch(() => false)) {
          try {
            await macHelper.hostsOff();
            return;
          } catch {}
        }
        const tmp = path.join(stateDir, '.hosts-off-' + process.pid + '-' + Date.now() + '.sh');
        await fsp.mkdir(stateDir, {recursive: true});
        await fsp.writeFile(tmp, '#!/bin/bash\nset -euo pipefail\nexport PATH=' + shellQuote(path.dirname(process.execPath) + ':/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin')
          + '\n/bin/bash ' + shellQuote(paths.hostsScript) + ' off\n', {mode: 0o700});
        try { await runAdminFile(tmp); } finally { await fsp.rm(tmp, {force: true}).catch(() => {}); }
        return;
      }
      if (process.platform === 'win32') {
        const {rollbackContents} = require(paths.hostsRollback);
        const target = fs.realpathSync(paths.hostsFile);
        const result = rollbackContents(await fsp.readFile(target), await fsp.readFile(paths.hostsMarker));
        if (result.removed) {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-hosts-rb-')), staged = path.join(dir, 'hosts');
          try {
            await fsp.writeFile(staged, result.contents, {mode: 0o644});
            await replaceWindowsFile(staged, target);
          } finally { fs.rmSync(dir, {recursive: true, force: true}); }
        }
        await fsp.rm(paths.hostsMarker, {force: true});
        await execFileAsync(winIpconfig, ['/flushdns'], {windowsHide: true, timeout: 5000}).catch(() => {});
        return;
      }
      require(paths.hostsRollback).rollback(paths.hostsFile, paths.hostsMarker);
      await fsp.rm(paths.hostsMarker, {force: true});
    },
  });

  async function verifyCert() {
    try { return await verifyMaterial(await systemCaPem()); }
    catch (e) { return certResult(fs.existsSync(paths.caCert), e.message); }
  }

  async function inspect() {
    let clients = [], discoveryError = null;
    try {
      const raw = require('./installed-clients').installedClients(undefined, {sharedDir: clientSharedDir});
      clients = summarizeClients(raw, await inspectRuntimeApps(raw));
    } catch (e) { discoveryError = e.message; }
    const ports = {};
    for (const port of LISTEN_PORTS) ports[port] = await listenState(port);
    const proxyListening = await listenState(PROXY_PORT);
    return {
      clients, discoveryError, ports,
      externalProxy: {port: PROXY_PORT, listening: proxyListening === 'listen', mutated: false},
      certificate: fs.existsSync(paths.caCert) ? await verifyCert() : certResult(false, null, 'not_tested'),
      plugin: pluginStatus(),
      mode: clients.some((i) => i.clientId === 'virtualdj') ? 'native' : 'managed',
    };
  }

  function targets(domains, configured, envValue) {
    const planned = networkPlan?.().interceptDomains;
    const configuredList = typeof configured === 'function' ? configured() : configured;
    if (!planned) return parseDomains(domains ?? configuredList);
    const permitted = parseDomains(configuredList, envValue);
    const requested = parseDomains(domains ?? planned).filter((n) => planned.includes(n));
    if (requested.some((n) => !permitted.includes(n))) throw Object.assign(new Error('当前绑定的域名超出本机已配置范围'), {status: 409, code: 'DOMAIN_SCOPE'});
    return requested;
  }

  async function ensureMaterials({domains} = {}) {
    const extra = targets(domains, certDomains, process.env.BRIDGE_CERT_DOMAINS);
    const dnsNames = [...new Set(['localhost', ...extra])].sort();
    await fsp.mkdir(certificates, {recursive: true, mode: 0o700});
    const newCA = !fs.existsSync(paths.caCert) || !fs.existsSync(paths.caKey);
    if (newCA) {
      const ca = generateLocalCA();
      await fsp.writeFile(paths.caCert, ca.certPem, {mode: 0o644});
      await fsp.writeFile(paths.caKey, ca.keyPem, {mode: 0o600});
    }
    const caCertPem = await fsp.readFile(paths.caCert, 'utf8');
    const caKeyPem = await fsp.readFile(paths.caKey, 'utf8');
    if (newCA || !fs.existsSync(paths.caCrl)) {
      const crl = generateCRL({caCertPem, caKeyPem});
      await fsp.writeFile(paths.caCrl, crl.crlDer, {mode: 0o644});
    }
    const existingPem = !newCA && fs.existsSync(paths.serverCert) && fs.existsSync(paths.serverKey)
      ? await fsp.readFile(paths.serverCert, 'utf8') : '';
    const existing = existingPem ? new crypto.X509Certificate(existingPem).subjectAltName : '';
    const names = existing.split(', ').filter((n) => n.startsWith('DNS:')).sort();
    const activeCrlUrls = crlUrl ? [crlUrl] : [];
    const hasCrlDp = !crlUrl || (Boolean(existingPem) && certHasCrlUrl(existingPem, crlUrl));
    let certUpdated = false;
    if (names.join(',') !== dnsNames.map((n) => 'DNS:' + n).join(',') || !hasCrlDp) {
      const srv = generateServerCert({
        caCertPem, caKeyPem,
        dnsNames, ipAddrs: ['127.0.0.1', '::1'],
        crlUrls: activeCrlUrls,
      });
      await fsp.writeFile(paths.serverCert, srv.certPem, {mode: 0o644});
      await fsp.writeFile(paths.serverKey, srv.keyPem, {mode: 0o600});
      certUpdated = true;
    }
    return extra.length ? {status: 'pass', certUpdated} : NO_DOMAINS;
  }

  async function installCert(options) {
    const existed = fs.existsSync(paths.caCert);
    const materials = await ensureMaterials(options);
    if (materials.status === 'skipped') return materials;
    const fingerprint = fingerprintOf(fs.readFileSync(paths.caCert));
    const current = await readCa();
    if (current.systemTrusted && current.fingerprint === fingerprint) return {...await verifyCert(), already: true};
    const applied = await recovery.apply({
      kind: 'ca', scope: 'installation', ownership: existed ? 'preexisting' : 'created', resourceId: 'local-ca',
      before: {exists: existed, installed: false, fingerprint: existed ? fingerprint : null, systemTrusted: false}, backupPath: null,
    }, async () => {
      await trustCommand(paths.caCert);
      const v = await verifyCert();
      if (!v.systemTrusted) throw Object.assign(new Error('系统尚未信任此证书。'), {status: 422, code: 'TLS_NOT_TRUSTED', result: v});
      return {expected: {exists: true, installed: true, fingerprint, systemTrusted: true}};
    });
    if (applied.status === 409) return applied;
    const verified = await verifyCert();
    return {...verified, status: applied.ok && verified.systemTrusted ? 'pass' : 'fail', receipt: applied.receipt?.sessionId};
  }

  async function installVirtualDJPlugin() {
    if (!fs.existsSync(paths.pluginSource)) return {status: 'fail', code: 'PLUGIN_BUILD_MISSING', message: '请先构建 VirtualDJ 插件'};
    const dest = paths.pluginDest;
    const before = fs.existsSync(dest) ? {exists: true, fingerprint: hashTree(dest), version: bundleVersion(dest)} : {exists: false, fingerprint: null, version: null};
    if (before.exists && !isPluginOwned(dest)) return {status: 'skipped', code: 'PLUGIN_PROTECTED', message: '已有同名插件，已保留原文件。'};
    await fsp.mkdir(paths.pluginDir, {recursive: true});
    const operationId = crypto.randomUUID();
    const backup = before.exists ? path.join(stateDir, 'plugin-backup-' + operationId) : null;
    const applied = await recovery.apply({
      operationId, kind: 'plugin', scope: 'installation', ownership: before.exists ? 'modified' : 'created', resourceId: dest, before, backupPath: backup,
      expected: {exists: true, fingerprint: hashTree(paths.pluginSource), version: bundleVersion(paths.pluginSource)},
    }, async () => {
      if (backup) await fsp.cp(dest, backup, {recursive: true});
      await fsp.cp(paths.pluginSource, dest, {recursive: true, force: true});
    });
    return {status: applied.ok ? 'pass' : 'fail', plugin: pluginStatus(), receipt: applied.receipt?.sessionId};
  }

  async function uninstallVirtualDJPlugin() {
    const report = await recovery.restore(null, {kinds: ['plugin']});
    return {status: report.conflicts.length || report.failed.length ? 'fail' : 'pass', report, plugin: pluginStatus()};
  }

  async function startManagedHosts(domains) {
    const targetDomains = targets(domains, hostsDomains, process.env.BRIDGE_HOSTS_DOMAINS);
    if (!targetDomains.length) return NO_DOMAINS;
    const isDarwin = process.platform === 'darwin' && fs.existsSync(paths.hostsScript), isWin = process.platform === 'win32';
    if (!isDarwin && !isWin) return {status: 'unsupported', code: 'UNSUPPORTED'};
    const current = await readHosts();
    if (current.managed) return {status: 'pass', already: true, session: current.session};
    const applied = await recovery.apply({
      kind: 'hosts', scope: 'session', ownership: 'created', resourceId: 'managed-hosts',
      before: {managed: false, session: null, hostsHasSession: false}, backupPath: paths.hostsMarker,
    }, async () => {
      if (isDarwin) {
        if (typeof process.getuid === 'function' && process.getuid() !== 0) {
          const tmp = path.join(stateDir, '.hosts-on-' + process.pid + '-' + Date.now() + '.sh');
          await fsp.mkdir(stateDir, {recursive: true});
          await fsp.writeFile(tmp, '#!/bin/bash\nset -euo pipefail\nexport PATH=' + shellQuote(path.dirname(process.execPath) + ':/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin')
            + '\nexport BRIDGE_HOSTS_DOMAINS=' + shellQuote(targetDomains.join(','))
            + '\n/bin/bash ' + shellQuote(paths.hostsScript) + ' on\n', {mode: 0o700});
          try { await runAdminFile(tmp); } finally { await fsp.rm(tmp, {force: true}).catch(() => {}); }
        } else {
          await execFileAsync('/bin/bash', [paths.hostsScript, 'on'], {timeout: 60000, env: {...process.env, BRIDGE_HOSTS_DOMAINS: targetDomains.join(',')}});
        }
      } else {
        await applyWindowsHosts(paths.hostsFile, paths.hostsMarker, targetDomains);
      }
      const next = await readHosts();
      if (!next.managed) throw Object.assign(new Error('hosts 未生效'), {code: 'HOSTS_INACTIVE'});
      return {expected: {managed: true, session: next.session, hostsHasSession: true}};
    });
    return {status: applied.ok ? 'pass' : 'fail', session: applied.resource?.expected?.session};
  }

  async function stopManagedHosts() {
    const report = await recovery.restore(null, {kinds: ['hosts'], scope: 'session'});
    return {status: report.failed.length ? 'fail' : 'pass', report};
  }

  async function health(options = {}) {
    const status = await inspect();
    const selected = Array.isArray(options.selectedClients) ? options.selectedClients : null;
    const network = options.networkPlan || networkPlan?.();
    const wantsVdj = !selected || !selected.length || selected.includes('virtualdj');
    return {
      checks: [
        {id: 'catalog', status: status.ports[17650] === 'listen' ? 'pass' : 'fail', reason: status.ports[17650] === 'listen' ? null : '本机曲库服务未启动（端口 17650）。'},
        network?.needsHosts === false ? {id: 'entry', status: 'skipped', reason: '所选曲库无需使用网关。'}
          : (options.gateway?.running && (options.gateway?.hostsManaged || options.gateway?.netextMode)) || status.ports[443] === 'listen'
            ? {id: 'entry', status: 'pass'}
            : {id: 'entry', status: 'pending', reason: '启动网关后，串流桥才会监听 443 端口。'},
        status.ports[3000] === 'listen' ? {id: 'directory', status: 'pass'}
          : options.needsDirectoryApi === true ? {id: 'directory', status: 'fail', reason: '曲库插件需要外部曲库服务。请先在本机启动该服务（端口 3000）。'}
            : {id: 'directory', status: 'skipped', reason: '当前使用的插件无需外部曲库服务。'},
        {id: 'certificate', status: network?.needsCert === false ? 'skipped' : status.certificate.filesPresent ? status.certificate.status : 'not_tested', authorizationError: status.certificate.authorizationError},
        status.plugin.state === 'installed' ? {id: 'plugin', status: 'pass'}
          : status.plugin.state === 'protected' ? {id: 'plugin', status: 'skipped', reason: '已有同名插件，已保留原文件。'}
            : !wantsVdj ? {id: 'plugin', status: 'skipped', reason: '未选择 VirtualDJ。'}
              : {id: 'plugin', status: 'fail', reason: '请在首页选择 VirtualDJ，按提示安装插件。'},
        {id: 'proxy', status: 'pass', listening: status.externalProxy.listening, mutated: false},
        {id: 'recovery', status: 'pass'},
      ],
    };
  }

  async function hasWinCrlInstalled() {
    if (process.platform !== 'win32') return true;
    if (!fs.existsSync(paths.caCrl)) return false;
    try {
      const crlSha1 = crypto.createHash('sha1').update(fs.readFileSync(paths.caCrl)).digest('hex').toLowerCase();
      const {stdout} = await execFileAsync(winCertutil, ['-store', 'CA'], {windowsHide: true, timeout: 8000});
      const text = String(stdout || '').toLowerCase();
      return text.includes(crlSha1) || text.includes('dj-music-bridge-local-ca');
    } catch { return false; }
  }

  async function checkDeployment() {
    const hasExistingCert = fs.existsSync(paths.caCert);
    if (!hasExistingCert) {
      return {version: DEPLOYMENT_VERSION, hasExistingCert: false, needsRedeploy: false, reasons: []};
    }
    const reasons = [];
    if (!fs.existsSync(paths.caCrl)) reasons.push('缺少本地证书吊销列表（ca.crl）');
    if (fs.existsSync(paths.serverCert) && crlUrl) {
      try {
        const pem = fs.readFileSync(paths.serverCert, 'utf8');
        if (!certHasCrlUrl(pem, crlUrl)) reasons.push('旧版服务器证书缺少吊销检查地址（CDP）');
      } catch { reasons.push('服务器证书文件异常，需要重新生成'); }
    }
    if (process.platform === 'win32' && fs.existsSync(paths.caCrl)) {
      const hasCrlStore = await hasWinCrlInstalled();
      if (!hasCrlStore) reasons.push('Windows 本机证书存储缺少离线吊销列表，需要重新部署证书');
    }
    return {version: DEPLOYMENT_VERSION, hasExistingCert: true, needsRedeploy: reasons.length > 0, reasons};
  }

  async function resetDeployment() {
    const report = await recovery.restore(null, {kinds: ['hosts', 'ca']}).catch(() => ({restored: [], failed: [], conflicts: []}));
    if (fs.existsSync(paths.caCert)) {
      const caState = await readCa().catch(() => null);
      if (caState?.systemTrusted) await removeTrust(paths.caCert).catch(() => {});
    }
    for (const f of [paths.caCert, paths.caKey, paths.caCrl, paths.serverCert, paths.serverKey]) {
      if (inside(f, certificates)) await fsp.rm(f, {force: true}).catch(() => {});
    }
    return {ok: !(report.failed?.length || report.conflicts?.length), report};
  }

  const isPortListening = async (port) => (await listenState(port)) === 'listen';
  return {
    inspect, ensureMaterials, verifyCert, installCert, checkDeployment, resetDeployment,
    installVirtualDJPlugin, uninstallVirtualDJPlugin, pickClientExecutable,
    startManagedHosts, stopManagedHosts, readHosts, readManagedDomains, isPortListening, health,
    deploymentVersion: DEPLOYMENT_VERSION,
    paths: {
      caCert: paths.caCert, caCrl: paths.caCrl, serverCert: paths.serverCert, serverKey: paths.serverKey,
      pluginDir: paths.pluginDir, pluginDest: paths.pluginDest,
      hostsScript: paths.hostsScript, hostsFile: paths.hostsFile, hostsMarker: paths.hostsMarker,
    },
  };
}

module.exports = {
  createPlatformIntegration,
  winSystemPath,
  DEPLOYMENT_VERSION,
  normalizeAppVersion,
  summarizeClientEntries,
  resolveVirtualDjPluginDir,
  pickClientExecutable,
  isIpv6LoopbackUsable,
  applyWindowsHosts,
  extractManagedDomains,
};
