'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createClientPathsStore, defaultClientPathsFile} = require('./client-paths');

const discoverable = ['djay', 'serato', 'rekordbox', 'virtualdj', 'crossdj'];
const VIRTUALDJ_EXE_NAMES = ['virtualdj.exe', 'virtualdj8.exe', 'virtualdj_64.exe', 'virtualdj_32.exe'];
const CROSSDJ_EXE_NAMES = ['CrossDJ.exe', 'Cross DJ.exe', 'Cross DJ 4.exe'];
const WIN_DRIVE_LETTERS = ['C:', 'D:', 'E:', 'F:', 'G:', 'H:'];

function normalizeWinPath(value) {
  return String(value || '').replace(/^"|"$/g, '').trim().replace(/\//g, '\\').toLowerCase();
}

function extractExeFromCommand(cmd) {
  const text = String(cmd || '').trim();
  if (!text) return '';
  const quoted = /^"([^"]+\.exe)"/i.exec(text);
  if (quoted) return quoted[1];
  const bare = /^([^\s]+\.exe)\b/i.exec(text);
  return bare ? bare[1] : '';
}

function isInstallerExecutable(file, record = null) {
  const norm = normalizeWinPath(file);
  if (!norm || !norm.endsWith('.exe')) return true;
  if (/\\package cache\\|\\windows\\installer\\|\\appdata\\local\\temp\\/i.test(norm)) return true;
  const base = norm.split('\\').pop() || '';
  if (/^(?:unins\d*|uninstall|setup|install|bootstrapper|msiexec)/i.test(base) || /(?:unins\d*|uninstall|installer|setup)\.exe$/i.test(base)) {
    return true;
  }
  if (record && typeof record === 'object') {
    const bundle = normalizeWinPath(record.bundleCache);
    if (bundle && norm === bundle) return true;
    const uninst = normalizeWinPath(extractExeFromCommand(record.uninstall));
    if (uninst && norm === uninst) return true;
  }
  return false;
}

function parseRegValues(stdout) {
  const out = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const match = /^\s*(\(Default\)|\S[^\t]*?)\s+(REG_(?:SZ|EXPAND_SZ))\s+(.*)$/.exec(rawLine);
    if (!match) continue;
    const value = match[3].trim();
    if (!value) continue;
    out.push({name: match[1].trim(), type: match[2], value});
  }
  return out;
}

function expandWinEnv(value, env = process.env) {
  return String(value || '').replace(/%([^%]+)%/g, (match, name) => {
    if (env[name] !== undefined) return env[name];
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? env[key] : match;
  });
}

function collectWindowsRegistryCandidates(records, requested = discoverable) {
  const out = [];
  for (const rec of Array.isArray(records) ? records : []) {
    const name = String(rec?.name || '');
    const dir = String(rec?.dir || '').replace(/^"|"$/g, '').trim();
    const icon = String(rec?.icon || '').replace(/,-?\d+\s*$/, '').replace(/^"|"$/g, '').trim();
    if (requested.includes('serato') && /serato\s*dj/i.test(name) && !/\b(?:drivers?|models?)\b/i.test(name)) {
      if (/\.exe$/i.test(icon) && !isInstallerExecutable(icon, rec)) out.push(['serato', icon]);
      if (dir) {
        out.push(['serato', path.win32.join(dir, 'Serato DJ Pro.exe')]);
        out.push(['serato', path.win32.join(dir, 'Serato DJ Lite.exe')]);
      }
    } else if (requested.includes('rekordbox') && /rekordbox/i.test(name)) {
      if (/\.exe$/i.test(icon) && !isInstallerExecutable(icon, rec)) out.push(['rekordbox', icon]);
      if (dir) out.push(['rekordbox', path.win32.join(dir, 'rekordbox.exe')]);
    } else if (requested.includes('virtualdj') && /virtual\s*dj/i.test(name)) {
      if (/\.exe$/i.test(icon) && !isInstallerExecutable(icon, rec)) out.push(['virtualdj', icon]);
      if (dir) {
        for (const exe of VIRTUALDJ_EXE_NAMES) out.push(['virtualdj', path.win32.join(dir, exe)]);
      }
    } else if (requested.includes('crossdj') && /cross\s*dj/i.test(name)) {
      if (/\.exe$/i.test(icon) && !isInstallerExecutable(icon, rec)) out.push(['crossdj', icon]);
      if (dir) {
        for (const exe of CROSSDJ_EXE_NAMES) out.push(['crossdj', path.win32.join(dir, exe)]);
      }
    }
  }
  return out;
}

function collectWindowsPathCandidates(paths, requested = discoverable) {
  const out = [];
  for (const raw of Array.isArray(paths) ? paths : []) {
    const cleaned = String(raw || '').replace(/^"|"$/g, '').trim();
    if (!cleaned || !/\.exe$/i.test(cleaned) || isInstallerExecutable(cleaned)) continue;
    const base = path.win32.basename(cleaned);
    if (/^qtwebengineprocess\.exe$/i.test(base)) continue;
    if (requested.includes('virtualdj') && /^virtual\s*dj.*\.exe$/i.test(base)) {
      out.push(['virtualdj', cleaned]);
    } else if (requested.includes('rekordbox') && /^rekordbox\.exe$/i.test(base)) {
      out.push(['rekordbox', cleaned]);
    } else if (requested.includes('serato') && /^serato\s*dj(?:\s*(?:pro|lite))?\.exe$/i.test(base)) {
      out.push(['serato', cleaned]);
    } else if (requested.includes('djay') && /^djay(?:app|\s*pro)?\.exe$/i.test(base)) {
      out.push(['djay', cleaned]);
    } else if (requested.includes('crossdj') && /^cross\s*dj.*\.exe$/i.test(base)) {
      out.push(['crossdj', cleaned]);
    }
  }
  return out;
}

function queryRegKey(key) {
  try {
    const regExe = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    const out = execFileSync(regExe, ['query', key], {
      windowsHide: true, timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseRegValues(out);
  } catch {
    return [];
  }
}

function installedClients(requested = discoverable, options = {}) {
  const entries = [];
  function add(profile, file) {
    if (!file || !fs.statSync(file, {throwIfNoEntry: false})?.isFile()) return false;
    const resolved = fs.realpathSync.native(file);
    const sameFile = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
    if (!entries.some(entry => entry.profile === profile && sameFile(entry.file, resolved))) {
      entries.push({profile, file: resolved});
    }
    return true;
  }
  function addSerato(exe) {
    if (!add('serato', exe)) return false;
    if (process.platform === 'win32') {
      add('serato', path.join(path.dirname(exe), 'QtWebEngineProcess.exe'));
    } else if (process.platform === 'darwin') {
      const contents = path.dirname(path.dirname(exe));
      add('serato', path.join(contents, 'qt/lib/QtWebEngineCore.framework/Versions/Current/Helpers/QtWebEngineProcess.app/Contents/MacOS/QtWebEngineProcess'));
    }
    return true;
  }

  // Always check user-configured manual paths first so custom/portable installs work immediately.
  if (options.includeManual !== false) {
    const pathsFile = options.clientPathsFile
      || (options.sharedDir ? path.join(options.sharedDir, 'client-paths.json') : defaultClientPathsFile());
    try {
      const manual = createClientPathsStore(pathsFile).listEntries({validateExists: true});
      for (const item of manual) {
        if (!requested.includes(item.profile)) continue;
        if (item.profile === 'serato') addSerato(item.file);
        else add(item.profile, item.file);
      }
    } catch {}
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
      crossdj: ['com.mixvibes.CrossDJiPhone', 'com.mixvibes.CrossDJ', 'com.mixvibes.crossdj'],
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
      if (profile === 'serato') addSerato(file);
      else add(profile, file);
    }
  } else if (process.platform === 'win32') {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const localAppData = process.env.LOCALAPPDATA;
    const roots = new Set([
      process.env.ProgramW6432,
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      localAppData,
      localAppData ? path.join(localAppData, 'Programs') : null,
      ...WIN_DRIVE_LETTERS.flatMap((d) => [d + '\\', d + '\\Program Files', d + '\\Program Files (x86)']),
    ].filter(Boolean));

    const addVirtualDjInDir = (dir) => {
      if (!dir) return;
      for (const name of VIRTUALDJ_EXE_NAMES) add('virtualdj', path.join(dir, name));
      let children = [];
      try { children = fs.readdirSync(dir, {withFileTypes: true}); } catch { return; }
      for (const child of children) {
        if (!child.isFile() || !/^virtual\s*dj.*\.exe$/i.test(child.name)) continue;
        const full = path.join(dir, child.name);
        if (!isInstallerExecutable(full)) add('virtualdj', full);
      }
    };

    const addCandidate = (profile, candidate) => {
      if (profile === 'serato') addSerato(candidate);
      else add(profile, candidate);
    };

    // Tier 1: Fast direct filesystem scan across Program Files, AppData, and mounted drive roots.
    if (requested.includes('serato')) {
      for (const root of roots) {
        addSerato(path.join(root, 'Serato', 'Serato DJ Pro', 'Serato DJ Pro.exe'));
        addSerato(path.join(root, 'Serato', 'Serato DJ Lite', 'Serato DJ Lite.exe'));
      }
    }
    if (requested.includes('rekordbox')) {
      for (const root of roots) {
        for (const vendor of ['rekordbox', 'Pioneer']) {
          const base = path.join(root, vendor);
          add('rekordbox', path.join(base, 'rekordbox.exe'));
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
        addVirtualDjInDir(path.join(root, 'VirtualDJ'));
        addVirtualDjInDir(path.join(root, 'Virtual DJ'));
        addVirtualDjInDir(path.join(root, 'Atomix Productions', 'VirtualDJ'));
        addVirtualDjInDir(path.join(root, 'Atomix Productions', 'Virtual DJ'));
      }
    }
    if (requested.includes('crossdj')) {
      for (const root of roots) {
        for (const sub of [
          path.join(root, 'Mixvibes', 'Cross DJ'),
          path.join(root, 'Mixvibes', 'CrossDJ'),
          path.join(root, 'Mixvibes', 'Cross DJ 4'),
          path.join(root, 'Cross DJ'),
          path.join(root, 'CrossDJ'),
        ]) {
          for (const exe of CROSSDJ_EXE_NAMES) add('crossdj', path.join(sub, exe));
        }
      }
    }

    // Tier 2: Fast native reg.exe queries for App Paths and VirtualDJ registry keys (no PowerShell cold start).
    const regTargets = [];
    if (requested.includes('virtualdj')) {
      regTargets.push(
        ['virtualdj', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\virtualdj.exe'],
        ['virtualdj', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\virtualdj.exe'],
        ['virtualdj', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\virtualdj8.exe'],
        ['virtualdj', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\virtualdj8.exe'],
        ['virtualdj', 'HKLM\\SOFTWARE\\VirtualDJ'],
        ['virtualdj', 'HKCU\\SOFTWARE\\VirtualDJ'],
        ['virtualdj', 'HKLM\\SOFTWARE\\WOW6432Node\\VirtualDJ'],
        ['virtualdj', 'HKLM\\SOFTWARE\\Atomix Productions\\VirtualDJ'],
        ['virtualdj', 'HKCU\\SOFTWARE\\Atomix Productions\\VirtualDJ'],
      );
    }
    if (requested.includes('rekordbox')) {
      regTargets.push(
        ['rekordbox', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\rekordbox.exe'],
        ['rekordbox', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\rekordbox.exe'],
      );
    }
    if (requested.includes('serato')) {
      regTargets.push(
        ['serato', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Serato DJ Pro.exe'],
        ['serato', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Serato DJ Lite.exe'],
      );
    }
    if (requested.includes('crossdj')) {
      regTargets.push(
        ['crossdj', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\CrossDJ.exe'],
        ['crossdj', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\CrossDJ.exe'],
        ['crossdj', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Cross DJ 4.exe'],
        ['crossdj', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Cross DJ 4.exe'],
      );
    }
    for (const [profile, key] of regTargets) {
      for (const item of queryRegKey(key)) {
        if (!/^(?:\(Default\)|Path|ProgramFolder|InstallDir|InstallPath|ExePath|ApplicationPath)$/i.test(item.name)) continue;
        const expanded = expandWinEnv(item.value).replace(/^"|"$/g, '').trim();
        if (!expanded) continue;
        if (/\.exe$/i.test(expanded)) {
          if (!isInstallerExecutable(expanded)) addCandidate(profile, expanded);
        } else if (profile === 'virtualdj') {
          addVirtualDjInDir(expanded);
        } else if (profile === 'rekordbox') {
          add('rekordbox', path.join(expanded, 'rekordbox.exe'));
        } else if (profile === 'serato') {
          addSerato(path.join(expanded, 'Serato DJ Pro.exe'));
          addSerato(path.join(expanded, 'Serato DJ Lite.exe'));
        } else if (profile === 'crossdj') {
          for (const exe of CROSSDJ_EXE_NAMES) add('crossdj', path.join(expanded, exe));
        }
      }
    }

    // Tier 3: Single combined PowerShell pass (15s timeout) for running processes, shortcuts, Uninstall hives, and djay Appx.
    const wantDesktop = requested.some(p => p === 'serato' || p === 'rekordbox' || p === 'virtualdj' || p === 'crossdj');
    const wantDjay = requested.includes('djay');
    if (wantDesktop || wantDjay) {
      const psScript = `$ErrorActionPreference = 'SilentlyContinue'
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $records = @()
        $paths = @()
        $djay = @()
        if ($env:DJ_SCAN_DESKTOP -eq '1') {
          foreach ($proc in @(Get-Process | Where-Object { $_.ProcessName -match 'virtual|rekordbox|serato|djay|cross' })) {
            try { if ($proc.Path) { $paths += [string]$proc.Path } } catch {}
          }
          $lnkRoots = @(
            [Environment]::GetFolderPath('DesktopDirectory'),
            [Environment]::GetFolderPath('CommonDesktopDirectory'),
            [Environment]::GetFolderPath('Programs'),
            [Environment]::GetFolderPath('CommonPrograms')
          ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
          $ws = $null
          try { $ws = New-Object -ComObject WScript.Shell } catch {}
          if ($ws) {
            foreach ($r in $lnkRoots) {
              foreach ($lnk in @(Get-ChildItem -LiteralPath $r -Filter '*.lnk' -Recurse -Depth 2)) {
                if ($lnk.Name -notmatch 'virtual\\s*dj|rekordbox|serato|djay|cross\\s*dj') { continue }
                try {
                  $target = [string]$ws.CreateShortcut($lnk.FullName).TargetPath
                  if ($target) { $paths += $target }
                } catch {}
              }
            }
          }
          $keys = @(
            'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
            'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
            'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
          )
          foreach ($k in $keys) {
            foreach ($item in @(Get-ItemProperty $k | Where-Object { $_.DisplayName -match 'Serato\\s*DJ|rekordbox|Virtual\\s*DJ|Cross\\s*DJ' })) {
              $records += @{
                name = [string]$item.DisplayName
                dir = [string]$item.InstallLocation
                icon = [string]$item.DisplayIcon
                uninstall = [string]$item.UninstallString
                bundleCache = [string]$item.BundleCachePath
              }
            }
          }
        }
        if ($env:DJ_SCAN_DJAY -eq '1') {
          foreach ($pkg in @(Get-AppxPackage -Name '59BEBC1A.djay')) {
            if ($pkg.PackageFamilyName -ne '59BEBC1A.djay_e3tqh12mt5rj6') { continue }
            $manifest = Get-AppxPackageManifest -Package $pkg.PackageFullName
            foreach ($app in $manifest.Package.Applications.Application) {
              if ($app.Executable -like '*.exe') { $djay += (Join-Path $pkg.InstallLocation $app.Executable) }
            }
          }
        }
        ConvertTo-Json -InputObject @{records=$records;paths=$paths;djay=$djay} -Depth 4 -Compress`;
      try {
        const raw = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', psScript], {
          windowsHide: true,
          timeout: 15000,
          encoding: 'utf8',
          env: {...process.env, DJ_SCAN_DESKTOP: wantDesktop ? '1' : '0', DJ_SCAN_DJAY: wantDjay ? '1' : '0'},
        });
        const parsed = raw.trim() ? JSON.parse(raw) : {};
        const records = Array.isArray(parsed.records) ? parsed.records : (parsed.records ? [parsed.records] : []);
        const directPaths = Array.isArray(parsed.paths) ? parsed.paths : (parsed.paths ? [parsed.paths] : []);
        const djayPaths = Array.isArray(parsed.djay) ? parsed.djay : (parsed.djay ? [parsed.djay] : []);
        for (const [profile, candidate] of collectWindowsPathCandidates(directPaths, requested)) {
          addCandidate(profile, candidate);
        }
        for (const [profile, candidate] of collectWindowsRegistryCandidates(records, requested)) {
          addCandidate(profile, candidate);
        }
        for (const file of djayPaths) add('djay', file);
      } catch { /* Combined PowerShell scan is best-effort alongside filesystem and reg.exe discovery */ }
    }
  } else {
    throw new Error('应用发现支持 macOS 和 Windows');
  }
  return entries;
}

// Existing callers can still supply explicit executable paths for any profile.
function resolveRegistrations(args, options = {}) {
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
    const installed = installedClients([...needed], options);
    for (const profile of needed) {
      const matches = installed.filter(entry => entry.profile === profile);
      if (!matches.length) throw new Error('未找到已安装的 ' + profile + '，可在软件名后指定可执行文件绝对路径');
      for (const {file} of matches) pairs.push([profile, file]);
    }
  }
  return pairs.flat();
}

module.exports = {
  installedClients,
  resolveRegistrations,
  isInstallerExecutable,
  parseRegValues,
  collectWindowsRegistryCandidates,
  collectWindowsPathCandidates,
};
