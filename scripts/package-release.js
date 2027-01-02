#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {peerBinary} = require('../native/routepeer/location');
const {macHelperBinary} = require('../native/helper/macos/location');
const {writeIcons} = require('../native/launcher/icon');
const {writeWinResourceSyso} = require('../native/launcher/winres');

const NODE_LTS_VERSION = 'v22.14.0';
const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const noBuild = args.includes('--no-build');
const outIdx = args.indexOf('--out');
const outDir = path.resolve(outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : path.join(root, 'dist'));

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';
const osLabel = isMac ? 'macOS' : isWin ? 'Windows' : process.platform;
const archLabel = process.arch;
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
function localDateStamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const dateIdx = args.indexOf('--date');
const buildDate = dateIdx >= 0 && /^\d{4}-\d{2}-\d{2}$/.test(args[dateIdx + 1] || '')
  ? args[dateIdx + 1]
  : localDateStamp();
const releaseTag = `v${pkg.version}-${buildDate}`;
const bundleName = `DJ-Streaming-Bridge-${releaseTag}-${osLabel}-${archLabel}`;
const stageDir = path.join(outDir, bundleName);
const vdjArtifact = isWin ? 'DJMusicBridge.dll' : 'DJMusicBridge.bundle';
const vdjSource = path.join(root, 'native', 'virtualdj', 'build', vdjArtifact);
const routePeerPath = peerBinary();
const macHelperPath = isMac ? macHelperBinary() : null;

function run(bin, binArgs, opts = {}) {
  return execFileSync(bin, binArgs, {cwd: root, stdio: 'inherit', ...opts});
}

function copyFile(src, dest, mode) {
  fs.mkdirSync(path.dirname(dest), {recursive: true});
  fs.copyFileSync(src, dest);
  if (mode !== undefined && !isWin) fs.chmodSync(dest, mode);
}

function copyTree(src, dest) {
  fs.mkdirSync(path.dirname(dest), {recursive: true});
  fs.cpSync(src, dest, {recursive: true, force: true});
}

const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();
const sourceName = `DJ-Streaming-Bridge-${releaseTag}-${commit}-sources.tar.gz`;
const mediaRoot = path.join(root, '.cache', 'media');
const mediaDir = path.join(mediaRoot, process.platform + '-' + archLabel);

function archiveSources() {
  const prefix = `DJ-Streaming-Bridge-${releaseTag}-${commit}/`;
  const sources = ['ffmpeg-8.1.4.tar.xz', 'lame-3.100.tar.gz'];
  const archive = path.join(outDir, sourceName);
  // Keep Bash scripts runnable when an archive is produced on Windows.
  run('git', ['-c', 'core.autocrlf=false', 'archive', '--format=tar.gz', '--output=' + archive, '--prefix=' + prefix + '.cache/media/sources/',
    ...sources.map((file) => '--add-file=.cache/media/sources/' + file), '--prefix=' + prefix, 'HEAD']);
  console.log('对应源码 ' + archive);
}

function stageRuntimeTools(runtime, resources, nodeBin) {
  const ext = isWin ? '.exe' : '';
  const output = (bin, args) => execFileSync(bin, args, {encoding: 'utf8', windowsHide: true}).trim();
  const nodeVersion = output(nodeBin, ['--version']);
  const goRoot = output('go', ['env', 'GOROOT']);
  const goVersion = output('go', ['env', 'GOVERSION']);
  const licenses = path.join(resources, 'licenses');
  const standalone = path.join(runtime, 'node' + ext);
  copyFile(nodeBin, standalone, 0o755);
  for (const name of ['ffmpeg', 'ffprobe']) {
    const file = path.join(mediaDir, name + ext);
    if (isMac && !isStandaloneMacBinary(file)) throw new Error(name + ' 依赖未随包提供的动态库');
    copyFile(file, path.join(runtime, name + ext), 0o755);
  }
  run(standalone, [path.join(root, 'scripts/verify-media.js'), runtime]);

  copyTree(path.join(mediaDir, 'licenses'), licenses);
  copyFile(path.join(root, 'LICENSE'), path.join(licenses, 'MPL-2.0.txt'));
  // Homebrew installs the license beside libexec, which it uses as GOROOT.
  const goLicense = path.join(goRoot, 'LICENSE');
  copyFile(fs.existsSync(goLicense) ? goLicense : path.join(goRoot, '..', 'LICENSE'), path.join(licenses, 'Go-LICENSE.txt'));
  if (isWin) copyTree(path.join(root, 'licenses'), licenses);
  const nodeLicense = path.join(root, '.cache', 'node-runtime', 'LICENSE-' + nodeVersion);
  if (!fs.existsSync(nodeLicense)) {
    fs.mkdirSync(path.dirname(nodeLicense), {recursive: true});
    const local = path.join(path.dirname(nodeBin), 'LICENSE');
    if (isWin && fs.existsSync(local)) copyFile(local, nodeLicense);
    else {
      run('curl', ['-fsSL', '--retry', '3', `https://raw.githubusercontent.com/nodejs/node/${nodeVersion}/LICENSE`, '-o', nodeLicense + '.part']);
      fs.renameSync(nodeLicense + '.part', nodeLicense);
    }
  }
  if (!fs.readFileSync(nodeLicense, 'utf8').includes('Node.js is licensed')) throw new Error('Node.js 许可文件无效');
  copyFile(nodeLicense, path.join(licenses, 'Node-LICENSE.txt'));
  const ffmpeg = path.join(runtime, 'ffmpeg' + ext);
  fs.writeFileSync(path.join(licenses, 'FFmpeg-buildconf.txt'), output(ffmpeg, ['-hide_banner', '-buildconf']) + '\n');
  const notices = fs.readFileSync(path.join(root, 'THIRD-PARTY-NOTICES.txt'), 'utf8');
  const text = isWin ? notices : notices.replace(/Windows builds[\s\S]*?\n\n/, '');
  const versions = `DJ Streaming Bridge v${pkg.version} (${buildDate}, ${commit}) | Node.js ${nodeVersion} | Go ${goVersion}\n`;
  fs.writeFileSync(path.join(resources, 'THIRD-PARTY-NOTICES.txt'), text + '\n' + versions + sourceName + '\n');
  copyTree(licenses, path.join(stageDir, 'licenses'));
  copyFile(path.join(resources, 'THIRD-PARTY-NOTICES.txt'), path.join(stageDir, 'THIRD-PARTY-NOTICES.txt'));
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function isStandaloneMacBinary(bin) {
  try {
    const out = execFileSync('otool', ['-L', bin], {encoding: 'utf8'});
    const lines = out.split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
    return lines.every((l) => l.startsWith('/System/Library/') || l.startsWith('/usr/lib/'));
  } catch { return false; }
}

function ensureMacStandaloneNode() {
  if (isStandaloneMacBinary(process.execPath)) {
    console.log('复用本机独立 Node 运行时：' + process.execPath);
    return process.execPath;
  }
  const cacheDir = path.join(root, '.cache', 'node-runtime');
  const cachedBin = path.join(cacheDir, `node-${NODE_LTS_VERSION}-darwin-${archLabel}`);
  if (fs.existsSync(cachedBin) && isStandaloneMacBinary(cachedBin)) {
    console.log('复用已缓存官方独立 Node 运行时：' + cachedBin);
    return cachedBin;
  }

  fs.mkdirSync(cacheDir, {recursive: true});
  const tarName = `node-${NODE_LTS_VERSION}-darwin-${archLabel}.tar.gz`;
  const tarPath = path.join(cacheDir, tarName);
  const shaPath = path.join(cacheDir, `SHASUMS256-${NODE_LTS_VERSION}.txt`);
  const baseUrl = `https://nodejs.org/dist/${NODE_LTS_VERSION}`;

  console.log('当前 Node 依赖外部动态库，正在下载官方独立 Node 运行时：' + tarName);
  run('curl', ['-fSL', '--retry', '3', `${baseUrl}/SHASUMS256.txt`, '-o', shaPath]);
  run('curl', ['-fSL', '--retry', '3', `${baseUrl}/${tarName}`, '-o', tarPath]);

  const expectedLine = fs.readFileSync(shaPath, 'utf8').split(/\r?\n/).find((l) => l.endsWith('  ' + tarName));
  if (!expectedLine) throw new Error('无法在官方 SHASUMS256.txt 中找到 ' + tarName);
  const expectedSha = expectedLine.trim().split(/\s+/)[0].toLowerCase();
  const actualSha = sha256File(tarPath).toLowerCase();
  if (actualSha !== expectedSha) {
    fs.rmSync(tarPath, {force: true});
    throw new Error(`Node 运行时校验失败：期望 ${expectedSha}，实际 ${actualSha}`);
  }

  const extractDir = path.join(cacheDir, 'extract-' + process.pid);
  fs.rmSync(extractDir, {recursive: true, force: true});
  fs.mkdirSync(extractDir, {recursive: true});
  try {
    run('tar', ['-xzf', tarPath, '-C', extractDir, `node-${NODE_LTS_VERSION}-darwin-${archLabel}/bin/node`]);
    const extracted = path.join(extractDir, `node-${NODE_LTS_VERSION}-darwin-${archLabel}`, 'bin', 'node');
    if (!isStandaloneMacBinary(extracted)) throw new Error('下载的 Node 二进制未通过独立性检查');
    copyFile(extracted, cachedBin, 0o755);
  } finally {
    fs.rmSync(extractDir, {recursive: true, force: true});
    fs.rmSync(tarPath, {force: true});
  }
  console.log('已就绪官方独立 Node 运行时：' + cachedBin);
  return cachedBin;
}

function stageAppRuntime(appDir) {
  fs.mkdirSync(appDir, {recursive: true});
  copyFile(path.join(root, 'cli.js'), path.join(appDir, 'cli.js'));
  const releasePkg = {
    name: pkg.name,
    version: pkg.version,
    private: true,
    license: pkg.license,
    type: pkg.type,
    engines: pkg.engines,
    scripts: {
      start: 'node cli.js',
      panel: 'node cli.js panel',
      host: 'node cli.js host',
      restore: 'node cli.js --restore',
      uninstall: 'node cli.js --uninstall',
    },
  };
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify(releasePkg, null, 2) + '\n');
  copyTree(path.join(root, 'src'), path.join(appDir, 'src'));
  if (!isWin) {
    const hostsSh = path.join(appDir, 'src', 'bridge', 'system', 'hosts.sh');
    if (fs.existsSync(hostsSh)) fs.chmodSync(hostsSh, 0o755);
  }

  copyFile(path.join(root, 'native', 'routepeer', 'location.js'), path.join(appDir, 'native', 'routepeer', 'location.js'));
  const relPeer = path.relative(root, routePeerPath);
  copyFile(routePeerPath, path.join(appDir, relPeer), 0o755);
  let relMacHelper = null;
  if (isMac && macHelperPath) {
    if (!isStandaloneMacBinary(macHelperPath)) throw new Error('macOS 免密助手依赖未随包提供的动态库');
    copyFile(path.join(root, 'native', 'helper', 'macos', 'location.js'), path.join(appDir, 'native', 'helper', 'macos', 'location.js'));
    relMacHelper = path.relative(root, macHelperPath);
    copyFile(macHelperPath, path.join(appDir, relMacHelper), 0o755);
  }
  copyTree(vdjSource, path.join(appDir, 'native', 'virtualdj', 'build', vdjArtifact));

  const manifest = {
    name: pkg.name,
    version: pkg.version,
    buildDate,
    platform: process.platform,
    os: osLabel,
    arch: archLabel,
    commit,
    archiveName: `${bundleName}.zip`,
    license: pkg.license,
    sourceArchive: sourceName,
    builtAt: new Date().toISOString(),
    packaging: isMac ? 'macos-app' : 'windows-single-exe',
    nativeArtifacts: {
      routepeer: relPeer.replaceAll('\\', '/'),
      ...(relMacHelper ? {macHelper: relMacHelper.replaceAll('\\', '/')} : {}),
      virtualdj: `native/virtualdj/build/${vdjArtifact}`,
    },
  };
  fs.writeFileSync(path.join(appDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  // Verify every non-browser JS module resolves cleanly inside the standalone staged runtime.
  execFileSync(process.execPath, ['-e', [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'function walk(dir) {',
    '  for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {',
    '    const full = path.join(dir, ent.name);',
    '    if (ent.isDirectory()) {',
    '      if (full.endsWith(path.join("panel", "public"))) continue;',
    '      walk(full);',
    '    } else if (ent.name.endsWith(".js")) {',
    '      require(full);',
    '    }',
    '  }',
    '}',
    'walk(path.join(process.cwd(), "src"));',
  ].join('\n')], {cwd: appDir, stdio: 'inherit'});
}

function writeMacEmergencyRestore(dest) {
  const script = `#!/usr/bin/env bash
# DJ 串流桥（DJ Streaming Bridge）独立紧急还原脚本（不依赖 App 或 Node.js，应用异常时也可安全还原系统网络）
set -euo pipefail

echo "=================================================="
echo "  DJ 串流桥（DJ Streaming Bridge）- 紧急还原系统网络"
echo "=================================================="
echo ""
echo "[1/3] 正在停止可能残留的桥接/网关进程..."
pkill -f "DJ Streaming Bridge" 2>/dev/null || true
pkill -f "DJ Music Bridge" 2>/dev/null || true
pkill -f "cli.js host" 2>/dev/null || true
pkill -f "cli.js panel" 2>/dev/null || true

echo "[2/3] 正在请求管理员权限清理 /etc/hosts 中的桥接条目并刷新 DNS..."
TMP_CLEAN="$(mktemp /tmp/dj-bridge-restore.XXXXXX.sh)"
trap 'rm -f "$TMP_CLEAN"' EXIT
cat <<'EOF' > "$TMP_CLEAN"
#!/usr/bin/env bash
set -euo pipefail
HOSTS="/etc/hosts"
RECEIPT="/etc/hosts.dj-music-bridge-session"
if [[ -f "/Library/LaunchDaemons/com.opendeck.dj-music-bridge.helper.plist" ]]; then
  /bin/launchctl bootout system/com.opendeck.dj-music-bridge.helper 2>/dev/null || true
  echo "已暂停 DJ 串流桥免密助手。"
fi
if grep -q "# dj-music-bridge" "$HOSTS" 2>/dev/null; then
  TMP_HOSTS="$(mktemp /etc/hosts.dj-restore.XXXXXX)"
  awk 'index($0, "# dj-music-bridge") == 0 { print }' "$HOSTS" > "$TMP_HOSTS"
  chmod 644 "$TMP_HOSTS"
  mv "$TMP_HOSTS" "$HOSTS"
  echo "已清除 /etc/hosts 中的 DJ 串流桥接管条目。"
else
  echo "/etc/hosts 已干净，无需修改。"
fi
rm -f "$RECEIPT"
dscacheutil -flushcache || true
killall -HUP mDNSResponder 2>/dev/null || true
EOF
chmod 700 "$TMP_CLEAN"
/usr/bin/osascript -e 'on run argv
  do shell script "/bin/bash " & quoted form of (item 1 of argv) with administrator privileges
end run' "$TMP_CLEAN"

echo "[3/3] 系统 hosts 与 DNS 缓存已恢复正常！"
echo ""
read -r -p "是否同时移除本机根证书与免密助手（完全卸载时选 y，仅临时恢复直接回车）[y/N]：" REMOVE_CA
if [[ "\${REMOVE_CA:-}" =~ ^[Yy]$ ]]; then
  CA_PEM="$HOME/Library/Application Support/DJ Streaming Bridge/certs/ca.pem"
  [[ -f "$CA_PEM" ]] || CA_PEM="$HOME/Library/Application Support/DJ Music Bridge/certs/ca.pem"
  if [[ -f "$CA_PEM" ]]; then
    /usr/bin/security remove-trusted-cert "$CA_PEM" 2>/dev/null || true
    /usr/bin/security delete-certificate -c "dj-music-bridge-local-ca" "$HOME/Library/Keychains/login.keychain-db" 2>/dev/null || true
    /usr/bin/osascript -e 'on run argv
      do shell script "security remove-trusted-cert -d " & quoted form of (item 1 of argv) with administrator privileges
    end run' "$CA_PEM" 2>/dev/null || true
    echo "已从钥匙串移除本机根证书。"
  else
    echo "未找到本机根证书文件，跳过。"
  fi
  if [[ -f "/Library/LaunchDaemons/com.opendeck.dj-music-bridge.helper.plist" || -f "/Library/PrivilegedHelperTools/com.opendeck.dj-music-bridge.helper" ]]; then
    /usr/bin/osascript -e 'do shell script "/bin/launchctl bootout system/com.opendeck.dj-music-bridge.helper 2>/dev/null || true; rm -f /Library/LaunchDaemons/com.opendeck.dj-music-bridge.helper.plist /Library/PrivilegedHelperTools/com.opendeck.dj-music-bridge.helper /Library/PrivilegedHelperTools/com.opendeck.dj-music-bridge.helper.tmp /Library/PrivilegedHelperTools/com.opendeck.dj-music-bridge.helper.json /Library/PrivilegedHelperTools/com.opendeck.dj-music-bridge.helper.json.tmp /var/run/dj-music-bridge-helper.sock /var/log/dj-music-bridge-helper.log" with administrator privileges' 2>/dev/null || true
    echo "已移除 macOS 免密助手。"
  fi
fi

echo ""
read -r -p "全部完成，按回车键关闭窗口..."
`;
  fs.writeFileSync(dest, script, {mode: 0o755});
}

function writeWinEmergencyRestore(dest) {
  // Pure Batch + PowerShell (no UTF-8 BOM so cmd.exe parses @echo off cleanly; zero Node/exe dependency!)
  const lines = [
    '@echo off',
    'setlocal',
    'set "PATH=%SystemRoot%\\System32;%SystemRoot%\\System32\\WindowsPowerShell\\v1.0;%PATH%"',
    'chcp 65001 >nul',
    'title DJ Streaming Bridge - 紧急还原系统网络',
    'net session >nul 2>nul',
    'if errorlevel 1 (',
    '  echo 正在请求管理员权限以还原系统 hosts 与网络设置...',
    '  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath \'%~f0\' -Verb RunAs"',
    '  exit /b',
    ')',
    'echo ==================================================',
    'echo   DJ 串流桥（DJ Streaming Bridge）- 紧急还原系统网络',
    'echo ==================================================',
    'echo.',
    'echo [1/3] 正在停止可能残留的桥接进程...',
    'taskkill /F /IM "DJ Streaming Bridge.exe" >nul 2>nul',
    'taskkill /F /IM "DJ Music Bridge.exe" >nul 2>nul',
    'taskkill /F /IM "routepeer.exe" >nul 2>nul',
    'powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq \'node.exe\' -and ($_.CommandLine -like \'*DJ Streaming Bridge*\' -or $_.CommandLine -like \'*DJ Music Bridge*\') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"',
    'echo [2/3] 正在清理系统 hosts 中的桥接条目并刷新 DNS...',
    'powershell -NoProfile -ExecutionPolicy Bypass -Command "$hosts = Join-Path $env:SystemRoot \'System32\\drivers\\etc\\hosts\'; $raw = [IO.File]::ReadAllText($hosts, [Text.Encoding]::Default); $crlf = [string][char]13 + [string][char]10; $eol = if ($raw.Contains($crlf)) { $crlf } else { [string][char]10 }; $lines = $raw -split [regex]::Escape($crlf) + \'|\' + [regex]::Escape([string][char]10); $kept = @($lines | Where-Object { $_ -notmatch \'# dj-music-bridge\' }); $removed = $lines.Count - $kept.Count; if ($removed -gt 0) { [IO.File]::WriteAllText($hosts, ($kept -join $eol), [Text.Encoding]::Default); Write-Host (\'已清理 \' + $removed + \' 条 DJ 串流桥接管条目。\') } else { Write-Host \'系统 hosts 已干净，无需修改。\' }; foreach ($dir in @(\'DJ Streaming Bridge\', \'DJ Music Bridge\')) { $marker = Join-Path $env:LOCALAPPDATA ($dir + \'\\.state\\recovery\\hosts-session.txt\'); if (Test-Path $marker) { Remove-Item -Force $marker -ErrorAction SilentlyContinue } }"',
    'ipconfig /flushdns >nul 2>nul',
    'echo [3/3] 系统 hosts 与 DNS 缓存已恢复正常！',
    'echo.',
    'set /p REMOVE_CA=是否同时移除本机根证书（完全卸载输入 y，仅还原网络直接回车）[y/N]：',
    'if /I "%REMOVE_CA%"=="y" (',
    '  powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-ChildItem Cert:\\LocalMachine\\Root,Cert:\\CurrentUser\\Root -ErrorAction SilentlyContinue | Where-Object { $_.Subject -like \'*dj-music-bridge-local-ca*\' } | ForEach-Object { Remove-Item $_.PSPath -Force -ErrorAction SilentlyContinue; Write-Host (\'已移除本机根证书：\' + $_.Thumbprint) }"',
    '  certutil -delstore CA "dj-music-bridge-local-ca" >nul 2>nul',
    ')',
    'echo.',
    'echo 全部完成！',
    'pause',
  ];
  fs.writeFileSync(dest, lines.join('\r\n') + '\r\n');
}

function writeGuide(dest) {
  const lines = isMac ? [
    `DJ 串流桥 / DJ Streaming Bridge（macOS ${archLabel} 独立应用版 v${pkg.version} · ${buildDate}）`,
    '',
    '已内置 Node.js、FFmpeg 和 FFprobe。',
    '将「DJ Streaming Bridge.app」拖进「应用程序」文件夹或其他文件夹，双击打开。',
    '首次打开时，如果系统提示无法验证开发者，请先核对应用来源。',
    '浏览器会自动打开控制面板。以后也可以点击菜单栏里的串流桥图标重新打开。',
    '',
  ] : [
    `DJ 串流桥 / DJ Streaming Bridge（Windows ${archLabel} 单文件版 v${pkg.version} · ${buildDate}）`,
    '',
    '已内置 Node.js、FFmpeg 和 FFprobe。',
    '双击「DJ Streaming Bridge.exe」。首次启动时，串流桥会自动解压所需文件。',
    '浏览器会自动打开控制面板。以后也可以右键点击系统托盘里的串流桥图标，选择「打开控制面板」。',
    '如需使用便携模式，请在「DJ Streaming Bridge.exe」所在的文件夹里新建 plugins 文件夹。',
    '',
  ];
  lines.push(
    '第一次使用',
    '1. 选择 DJ 软件，点「下一步」。',
    '2. 选择曲库。如果列表是空的，请把来源可信的 .js 曲库插件拖到面板里。',
    '3. 点「保存并继续」，按提示登录音乐平台。需要系统授权时，请先核对要修改的设置。',
    '4. 回到 DJ 软件里搜歌。可以关闭控制面板，但请让串流桥在后台运行。',
    '',
    '在哪里搜歌？',
    'VirtualDJ 用户请在左侧展开「网络曲库」，选择 DJMusicBridge。即使显示「0 Songs」，也可以在歌曲列表右上角搜歌。刚装好插件时，请先重启 VirtualDJ。',
    '使用其他 DJ 软件时，请按串流桥首页的提示找到曲库入口。首次使用时，先在 DJ 软件里点「登录」，再搜歌。',
    '',
    '更换曲库时，在首页选中 DJ 软件，点「编辑曲库」。切换账号时，打开「音乐账号」。',
    isMac ? '要退出串流桥，请右键点按程序坞里的串流桥图标，选择「退出」，或在串流桥中按 Command + Q。'
      : '要退出串流桥，请右键点击系统托盘里的串流桥图标，选择「退出 DJ 串流桥」。',
    '退出时，串流桥会停止网关并还原 hosts 文件。',
    '',
    '遇到问题时，可以点面板右上角的「导出日志到桌面」。',
    '如果串流桥异常退出或无法启动，请双击同一文件夹里的「紧急还原系统网络.' + (isMac ? 'command' : 'bat') + '」还原网络设置。',
    '建议先关闭其他代理软件，以免影响曲库连接；请务必先启动串流桥，再启动 DJ 软件。如需同时使用代理，请参阅项目首页的代理设置说明。',
    'https://github.com/OpenDeckDJ/dj-streaming-bridge',
    '',
  );
  lines.push('本程序使用独立的 FFmpeg 和 ffprobe（LGPL 2.1+）及 LAME。许可全文见 licenses，版本与说明见 THIRD-PARTY-NOTICES.txt。', '对应源码和构建脚本见同版 ' + sourceName);
  fs.writeFileSync(dest, isWin ? ('\uFEFF' + lines.join('\r\n') + '\r\n') : (lines.join('\n') + '\n'));
}

function compileWinResourceSyso(buildDir, goArch = 'amd64') {
  const sysoName = `rsrc_windows_${goArch}.syso`;
  const sysoPath = path.join(buildDir, sysoName);
  const icoPath = path.join(buildDir, 'app.ico');
  writeWinResourceSyso({
    icoPath,
    outPath: sysoPath,
    arch: goArch,
    versionInfo: {
      version: pkg.version,
      companyName: 'OpenDeck',
      fileDescription: 'DJ Streaming Bridge',
      internalName: 'DJ Streaming Bridge',
      originalFilename: 'DJ Streaming Bridge.exe',
      productName: 'DJ Streaming Bridge',
    },
  });
  console.log(`已生成 Go 兼容 Windows 应用图标与版本资源（${sysoName}）`);
  return 'builtin';
}

function buildMacBundle() {
  const standaloneNode = ensureMacStandaloneNode();
  const appBundle = path.join(stageDir, 'DJ Streaming Bridge.app');
  const contents = path.join(appBundle, 'Contents');
  const macOSDir = path.join(contents, 'MacOS');
  const resourcesDir = path.join(contents, 'Resources');
  const runtimeDir = path.join(contents, 'Runtime');
  const appDir = path.join(resourcesDir, 'app');

  fs.mkdirSync(macOSDir, {recursive: true});
  fs.mkdirSync(resourcesDir, {recursive: true});
  fs.mkdirSync(runtimeDir, {recursive: true});

  // 1. Info.plist, AppIcon.icns & MenuBarIcon.png
  const plist = fs.readFileSync(path.join(root, 'native', 'launcher', 'macos', 'Info.plist.in'), 'utf8')
    .replaceAll('@VERSION@', pkg.version);
  fs.writeFileSync(path.join(contents, 'Info.plist'), plist);
  writeIcons({icnsPath: path.join(resourcesDir, 'AppIcon.icns')});
  const menuBarAsset = path.join(root, 'native', 'launcher', 'assets', 'icon-128.png');
  if (fs.existsSync(menuBarAsset)) copyFile(menuBarAsset, path.join(resourcesDir, 'MenuBarIcon.png'));

  // 2. Compile native Cocoa menu bar + Dock launcher binary (or overlay Apple-Developer-signed Host + SystemExtension when Developer ID is present or BRIDGE_SIGN_NETEXT=1 / --sign-netext is requested)
  let signedNetExt = null;
  const allowDevProfile = process.env.BRIDGE_SIGN_NETEXT === '1' || args.includes('--sign-netext');
  if (process.env.BRIDGE_SKIP_NETEXT !== '1') {
    try {
      const netExtBuild = require(path.join(root, 'native', 'macos-netext', 'build.js'));
      const detected = netExtBuild.detectSigningIdentityAndTeam();
      if (detected && (detected.isDevId || allowDevProfile)) {
        const built = netExtBuild.buildSignedNetExt({teamId: detected.teamId});
        if (built?.built) signedNetExt = {...built, signBundle: netExtBuild.signAssembledMacAppBundle};
      }
    } catch (err) {
      console.warn('警告：未能签名构建 macOS Network Extension，将回退为标准打包：' + (err?.message || err));
    }
  }

  if (signedNetExt) {
    const signedApp = path.join(signedNetExt.distRoot, 'DJ Streaming Bridge.app');
    copyFile(
      path.join(signedApp, 'Contents', 'MacOS', 'DJ Streaming Bridge'),
      path.join(macOSDir, 'DJ Streaming Bridge'),
    );
    copyFile(
      path.join(signedApp, 'Contents', 'embedded.provisionprofile'),
      path.join(contents, 'embedded.provisionprofile'),
    );
    copyTree(
      path.join(signedApp, 'Contents', 'Library', 'SystemExtensions'),
      path.join(contents, 'Library', 'SystemExtensions'),
    );
  } else {
    run('clang', [
      '-fobjc-arc', '-mmacosx-version-min=12.0', '-O2', '-Wall', '-Wextra', '-Wno-unused-parameter',
      '-framework', 'Cocoa',
      path.join(root, 'native', 'launcher', 'macos', 'main.m'),
      '-o', path.join(macOSDir, 'DJ Streaming Bridge'),
    ]);
  }

  // 3. Embed standalone official Node 22 binary & app runtime
  stageRuntimeTools(runtimeDir, resourcesDir, standaloneNode);
  stageAppRuntime(appDir);

  // 4. Sign bundle (inside-out Developer signing with SystemExtension when available, else ad-hoc for Apple Silicon)
  if (signedNetExt) {
    signedNetExt.signBundle(
      appBundle,
      signedNetExt.signing,
      path.join(signedNetExt.distRoot, 'HostSigning.entitlements'),
    );
  } else {
    run('codesign', ['--force', '--deep', '--sign', '-', appBundle]);
  }

  // 5. Standalone emergency restore script & quick guide beside .app
  writeMacEmergencyRestore(path.join(stageDir, '紧急还原系统网络.command'));
  writeGuide(path.join(stageDir, '使用说明.txt'));

  // 6. Archive as clean macOS .zip (preserves .app permissions & signature)
  const archiveFile = path.join(outDir, `${bundleName}.zip`);
  fs.rmSync(archiveFile, {force: true});
  run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', stageDir, archiveFile]);
  return archiveFile;
}

function buildWinBundle() {
  const payloadStage = path.join(outDir, '.win-payload-stage');
  const launcherBuild = path.join(outDir, '.win-launcher-build');
  fs.rmSync(payloadStage, {recursive: true, force: true});
  fs.rmSync(launcherBuild, {recursive: true, force: true});

  try {
    // 1. Stage the self-contained runtime and application.
    stageRuntimeTools(payloadStage, payloadStage, process.execPath);
    stageAppRuntime(payloadStage);

    // 2. Copy Go launcher source & generate app.ico + payload.zip
    copyTree(path.join(root, 'native', 'launcher', 'windows'), launcherBuild);
    writeIcons({icoPath: path.join(launcherBuild, 'app.ico')});

    const payloadZip = path.join(launcherBuild, 'payload.zip');
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const zipCmd = "Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:DJ_SRC, $env:DJ_DST, [IO.Compression.CompressionLevel]::Optimal, $false)";
    execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', zipCmd], {
      env: {...process.env, DJ_SRC: payloadStage, DJ_DST: payloadZip},
      stdio: 'inherit',
    });

    const payloadHash = sha256File(payloadZip);
    fs.writeFileSync(path.join(launcherBuild, 'payload.sha256'), payloadHash + '\n');

    // 3. Generate Go-compatible PE/COFF resource (.syso) containing 3D app icon + VersionInfo
    const goArch = archLabel === 'arm64' ? 'arm64' : 'amd64';
    compileWinResourceSyso(launcherBuild, goArch);

    // 4. Build single-file GUI Win32 exe with embedded payload.zip
    const exeOut = path.join(stageDir, 'DJ Streaming Bridge.exe');
    const goBuildArgs = [
      'build',
      '-tags', 'embedpayload',
      '-ldflags', '-s -w -H=windowsgui',
      '-o', exeOut,
      '.',
    ];
    const goEnv = {...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: goArch};
    execFileSync('go', goBuildArgs, {cwd: launcherBuild, env: goEnv, stdio: 'inherit'});

    // 5. Write standalone emergency restore script & quick guide beside .exe
    writeWinEmergencyRestore(path.join(stageDir, '紧急还原系统网络.bat'));
    writeGuide(path.join(stageDir, '使用说明.txt'));

    // 6. Archive final release zip (with top-level folder so extraction stays tidy)
    const archiveFile = path.join(outDir, `${bundleName}.zip`);
    fs.rmSync(archiveFile, {force: true});
    const releaseZipCmd = "Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:DJ_SRC, $env:DJ_DST, [IO.Compression.CompressionLevel]::Optimal, $true)";
    execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', releaseZipCmd], {
      env: {...process.env, DJ_SRC: stageDir, DJ_DST: archiveFile},
      stdio: 'inherit',
    });
    return archiveFile;
  } finally {
    fs.rmSync(payloadStage, {recursive: true, force: true});
    fs.rmSync(launcherBuild, {recursive: true, force: true});
  }
}

if (!isMac && !isWin) throw new Error('仅支持 macOS 与 Windows 打包');
if (execFileSync('git', ['status', '--porcelain'], {cwd: root, encoding: 'utf8'}).trim()) {
  throw new Error('请先提交源码变更，确保二进制与对应源码来自同一提交');
}
if (!noBuild) {
  if (!fs.existsSync(path.join(mediaDir, isWin ? 'ffmpeg.exe' : 'ffmpeg'))) {
    run('bash', ['scripts/build-media.sh', process.platform + '-' + archLabel]);
  }
  run(process.execPath, [path.join(root, 'native/routepeer/build.js')]);
  if (isMac) run(process.execPath, [path.join(root, 'native/helper/macos/build.js')]);
  if (!fs.existsSync(vdjSource)) run(process.execPath, [path.join(root, 'native/virtualdj/build.js')]);
}

if (!fs.existsSync(routePeerPath)) throw new Error('缺少已构建的 routepeer：' + routePeerPath);
if (isMac && (!macHelperPath || !fs.existsSync(macHelperPath))) throw new Error('缺少已构建的 macOS 免密助手：' + macHelperPath);
if (!fs.existsSync(vdjSource)) throw new Error('缺少已构建的 VirtualDJ 插件：' + vdjSource);

fs.rmSync(stageDir, {recursive: true, force: true});
fs.mkdirSync(stageDir, {recursive: true});

let archiveFile;
archiveSources();
if (isMac) archiveFile = buildMacBundle();
else archiveFile = buildWinBundle();

console.log('已打包成品：' + archiveFile);
