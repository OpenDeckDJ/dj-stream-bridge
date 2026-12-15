'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const discoverable = ['djay', 'serato', 'rekordbox', 'virtualdj'];

function installedClients(requested = discoverable) {
  const entries = [];
  function add(profile, file) {
    if (!fs.statSync(file, {throwIfNoEntry: false})?.isFile()) return false;
    const resolved = fs.realpathSync.native(file);
    if (!entries.some(entry => entry.profile === profile && entry.file === resolved)) {
      entries.push({profile, file: resolved});
    }
    return true;
  }
  if (process.platform === 'darwin') {
    const ids = {
      djay: [
        'com.algoriddim.djay-iphone-free',
        'com.algoriddim.djay-pro-mac',
        'com.algoriddim.djay-pro-2-mac',
      ],
      serato: ['com.serato.seratodj', 'com.serato.seratodjlite'],
      rekordbox: ['com.pioneerdj.rekordboxdj'],
      virtualdj: ['com.atomixproductions.virtualdj'],
    };
    const bundleIds = requested.flatMap(p => ids[p] || []);
    const script = `ObjC.import('AppKit');
      function run(ids) {
        const matches = [];
        for (const id of ids) {
          const urls = $.NSWorkspace.sharedWorkspace.URLsForApplicationsWithBundleIdentifier(id);
          for (let i = 0; i < Number(urls.count); i++) {
            const bundle = $.NSBundle.bundleWithURL(urls.objectAtIndex(i));
            if (ObjC.unwrap(bundle.bundleIdentifier) === id && bundle.executableURL.path.js) {
              matches.push([id, bundle.executableURL.path.js]);
            }
          }
        }
        return JSON.stringify(matches);
      }`;
    const output = bundleIds.length
      ? execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, ...bundleIds])
      : '[]';
    const roots = ['/Applications/', path.join(os.homedir(), 'Applications') + '/'];
    for (const [id, file] of JSON.parse(output)) {
      if (!roots.some(root => file.startsWith(root))) continue;
      const profile = requested.find(p => (ids[p] || []).includes(id));
      if (add(profile, file) && profile === 'serato') {
        const contents = path.dirname(path.dirname(file));
        add(profile, path.join(contents, 'qt/lib/QtWebEngineCore.framework/Versions/Current/Helpers/QtWebEngineProcess.app/Contents/MacOS/QtWebEngineProcess'));
      }
    }
  } else if (process.platform === 'win32') {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const roots = new Set([process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]);
    const addSeratoExe = (exe) => {
      if (add('serato', exe)) add('serato', path.join(path.dirname(exe), 'QtWebEngineProcess.exe'));
    };
    if (requested.includes('serato')) {
      for (const root of roots) {
        if (!root) continue;
        addSeratoExe(path.join(root, 'Serato', 'Serato DJ Pro', 'Serato DJ Pro.exe'));
        addSeratoExe(path.join(root, 'Serato', 'Serato DJ Lite', 'Serato DJ Lite.exe'));
      }
    }
    if (requested.includes('rekordbox')) {
      for (const root of roots) {
        if (!root) continue;
        for (const vendor of ['rekordbox', 'Pioneer']) {
          const base = path.join(root, vendor);
          let children = [];
          try { children = fs.readdirSync(base, {withFileTypes: true}); } catch { continue; }
          for (const child of children) {
            if (!child.isDirectory() || !/^rekordbox/i.test(child.name)) continue;
            add('rekordbox', path.join(base, child.name, 'rekordbox.exe'));
          }
        }
      }
    }
    if (requested.includes('virtualdj')) {
      for (const root of roots) {
        if (!root) continue;
        add('virtualdj', path.join(root, 'VirtualDJ', 'virtualdj.exe'));
      }
    }
    if (requested.some(p => p === 'serato' || p === 'rekordbox' || p === 'virtualdj')) {
      // Also scan Uninstall registry hives so installs on custom drives (e.g. D:\) are discovered.
      const regScript = `$ErrorActionPreference = 'SilentlyContinue'
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $keys = @(
          'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
          'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
          'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
        )
        $items = @(foreach ($k in $keys) {
          Get-ItemProperty $k | Where-Object { $_.DisplayName -match 'Serato DJ|rekordbox|VirtualDJ' } | ForEach-Object {
            @{ name = [string]$_.DisplayName; dir = [string]$_.InstallLocation; icon = [string]$_.DisplayIcon }
          }
        })
        ConvertTo-Json -InputObject $items -Compress`;
      try {
        const raw = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', regScript], {windowsHide: true, timeout: 5000, encoding: 'utf8'});
        const parsed = raw.trim() ? JSON.parse(raw) : [];
        const records = Array.isArray(parsed) ? parsed : [parsed];
        for (const rec of records) {
          const name = String(rec?.name || '');
          const dir = String(rec?.dir || '').replace(/^"|"$/g, '').trim();
          const icon = String(rec?.icon || '').replace(/,-?\d+\s*$/, '').replace(/^"|"$/g, '').trim();
          if (requested.includes('serato') && /serato\s*dj/i.test(name)) {
            if (/\.exe$/i.test(icon)) addSeratoExe(icon);
            if (dir) {
              addSeratoExe(path.join(dir, 'Serato DJ Pro.exe'));
              addSeratoExe(path.join(dir, 'Serato DJ Lite.exe'));
            }
          } else if (requested.includes('rekordbox') && /rekordbox/i.test(name)) {
            if (/\.exe$/i.test(icon)) add('rekordbox', icon);
            if (dir) add('rekordbox', path.join(dir, 'rekordbox.exe'));
          } else if (requested.includes('virtualdj') && /virtualdj/i.test(name)) {
            if (/\.exe$/i.test(icon)) add('virtualdj', icon);
            if (dir) add('virtualdj', path.join(dir, 'virtualdj.exe'));
          }
        }
      } catch { /* Registry lookup is best-effort alongside default install paths */ }
    }
    if (requested.includes('djay')) {
      const script = `$ErrorActionPreference = 'Stop'
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $paths = @(foreach ($pkg in Get-AppxPackage -Name '59BEBC1A.djay') {
          if ($pkg.PackageFamilyName -ne '59BEBC1A.djay_e3tqh12mt5rj6') { continue }
          $manifest = Get-AppxPackageManifest -Package $pkg.PackageFullName
          foreach ($app in $manifest.Package.Applications.Application) {
            if ($app.Executable -like '*.exe') { Join-Path $pkg.InstallLocation $app.Executable }
          }
        })
        ConvertTo-Json -InputObject $paths -Compress`;
      try {
        const output = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {windowsHide: true, timeout: 5000, encoding: 'utf8'});
        const parsed = output.trim() ? JSON.parse(output) : [];
        for (const file of (Array.isArray(parsed) ? parsed : [parsed])) add('djay', file);
      } catch { /* Appx lookup is best-effort */ }
    }
  } else {
    throw new Error('应用发现支持 macOS 和 Windows');
  }
  return entries;
}

// Existing callers can still supply explicit executable paths for any profile.
function resolveRegistrations(args) {
  const pairs = [], needed = new Set();
  for (let i = 0; i < args.length;) {
    const profile = args[i++];
    if (i < args.length && path.isAbsolute(args[i])) {
      pairs.push([profile, args[i++]]);
    } else if (discoverable.includes(profile)) {
      needed.add(profile);
    } else {
      throw new Error(profile + ' 需要可执行文件绝对路径');
    }
  }
  if (needed.size) {
    const installed = installedClients([...needed]);
    for (const profile of needed) {
      const matches = installed.filter(entry => entry.profile === profile);
      if (!matches.length) throw new Error('未找到已安装的 ' + profile + '，可在软件名后指定可执行文件绝对路径');
      for (const {file} of matches) pairs.push([profile, file]);
    }
  }
  return pairs.flat();
}

module.exports = {installedClients, resolveRegistrations};
