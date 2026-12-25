'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {test} = require('node:test');

const {
  parseRegValues,
  collectWindowsRegistryCandidates,
  collectWindowsPathCandidates,
  installedClients,
} = require('../../src/host/system/installed-clients');
const {
  stripPathQuotes,
  resolveManualClientExecutable,
  createClientPathsStore,
} = require('../../src/host/system/client-paths');
const {resolveVirtualDjPluginDir} = require('../../src/host/system/integration');
const {createEntryModuleRegistry} = require('../../src/host/entries');
const {openPanel} = require('../../src/host/panel/controller');
const {createPanelServer} = require('../../src/host/panel/server');
const {buildDiagnosticZip} = require('../../src/host/panel/desktop-log');

function tempDir(prefix = 'dj-win-disc-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function request(port, {method = 'GET', path: route = '/', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: route,
      headers,
      setHost: !headers.host,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({status: res.statusCode, headers: res.headers, text, json});
      });
    });
    req.on('error', reject);
    if (body) req.end(body);
    else req.end();
  });
}

function readZipEntries(buf) {
  const out = {};
  let pos = 0;
  while (pos + 30 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
    const method = buf.readUInt16LE(pos + 8);
    const compSize = buf.readUInt32LE(pos + 18);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const name = buf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
    const dataStart = pos + 30 + nameLen + extraLen;
    const slice = buf.subarray(dataStart, dataStart + compSize);
    out[name] = (method === 8 ? zlib.inflateRawSync(slice) : slice).toString('utf8');
    pos = dataStart + compSize;
  }
  return out;
}

test('Windows 的 Path 缺少 System32 时，控制面板仍从实际系统目录调用浏览器', (t) => {
  t.mock.method(os, 'platform', () => 'win32');
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = {SystemRoot: 'D:\\Windows', PATH: 'E:\\DJ Tools'};
  const launch = t.mock.method(require('node:child_process'), 'execFile', () => {});
  const url = 'http://127.0.0.1:54321/?token=panel-test';
  openPanel(url);
  const [exe, args, options] = launch.mock.calls[0].arguments;
  assert.equal(exe, 'D:\\Windows\\System32\\rundll32.exe');
  assert.deepEqual(args, ['url.dll,FileProtocolHandler', url]);
  assert.deepEqual(options, {windowsHide: true});
  assert.equal(process.env.PATH, 'E:\\DJ Tools');
});

test('浏览器打开失败时记录错误码并隐去一次性面板链接', (t) => {
  const log = t.mock.method(console, 'error', () => {});
  t.mock.method(require('node:child_process'), 'execFile', (exe, args, options, done) => {
    done(Object.assign(new Error('spawn ' + args.join(' ')), {code: 'ENOENT'}));
  });
  openPanel('http://127.0.0.1:54321/?token=panel-test');
  const message = log.mock.calls[0].arguments.join(' ');
  assert.match(message, /ENOENT/);
  assert.doesNotMatch(message, /127\.0\.0\.1|panel-test/);
});

test('collectWindowsRegistryCandidates 支持 Virtual DJ 空格名称、virtualdj8.exe 并过滤安装器路径', () => {
  const records = [
    {
      name: 'Virtual DJ 2025',
      dir: '"D:\\DJ Tools\\VirtualDJ"',
      icon: 'C:\\Windows\\Installer\\{11111111-2222-3333-4444-555555555555}\\icon.exe,0',
      uninstall: 'MsiExec.exe /X{11111111-2222-3333-4444-555555555555}',
    },
    {
      name: 'VirtualDJ 8',
      dir: '',
      icon: '"E:\\Portable\\VirtualDJ\\virtualdj8.exe",0',
      uninstall: '"E:\\Portable\\VirtualDJ\\unins000.exe"',
    },
    {
      name: 'Serato DJ Pro',
      dir: 'F:\\Serato\\Serato DJ Pro',
      icon: 'F:\\Serato\\Serato DJ Pro\\Serato DJ Pro.exe,0',
    },
    {
      name: 'Serato DJ Drivers',
      dir: 'C:\\Program Files\\Serato\\Drivers',
      icon: 'C:\\Program Files\\Serato\\Drivers\\setup.exe',
    },
    {
      name: 'rekordbox 7.2.14',
      dir: 'D:\\rekordbox\\rekordbox 7.2.14',
      icon: 'D:\\rekordbox\\rekordbox 7.2.14\\rekordbox.exe,0',
    },
  ];
  const candidates = collectWindowsRegistryCandidates(records);
  assert.equal(candidates.some(([p, f]) => p === 'virtualdj' && f === 'D:\\DJ Tools\\VirtualDJ\\virtualdj.exe'), true);
  assert.equal(candidates.some(([p, f]) => p === 'virtualdj' && f === 'D:\\DJ Tools\\VirtualDJ\\virtualdj8.exe'), true);
  assert.equal(candidates.some(([p, f]) => p === 'virtualdj' && f === 'E:\\Portable\\VirtualDJ\\virtualdj8.exe'), true);
  assert.equal(candidates.some(([, f]) => /Windows\\Installer/i.test(f)), false);
  assert.equal(candidates.some(([, f]) => /Drivers/i.test(f)), false);
  assert.equal(candidates.some(([p, f]) => p === 'serato' && f === 'F:\\Serato\\Serato DJ Pro\\Serato DJ Pro.exe'), true);
  assert.equal(candidates.some(([p, f]) => p === 'rekordbox' && f === 'D:\\rekordbox\\rekordbox 7.2.14\\rekordbox.exe'), true);
});

test('collectWindowsPathCandidates 识别进程与快捷方式指向的自定义盘符主程序并过滤安装器与辅助进程', () => {
  const candidates = collectWindowsPathCandidates([
    '"D:\\MyDJ\\VirtualDJ\\virtualdj8.exe"',
    'E:\\Apps\\Virtual DJ\\virtualdj_64.exe',
    'C:\\Users\\Alice\\Downloads\\install_virtualdj_2025_pc.exe',
    'D:\\MyDJ\\VirtualDJ\\uninstall.exe',
    'F:\\Serato\\Serato DJ Lite\\Serato DJ Lite.exe',
    'F:\\Serato\\Serato DJ Lite\\QtWebEngineProcess.exe',
    'G:\\Rekordbox\\rekordbox.exe',
  ]);
  assert.deepEqual(candidates, [
    ['virtualdj', 'D:\\MyDJ\\VirtualDJ\\virtualdj8.exe'],
    ['virtualdj', 'E:\\Apps\\Virtual DJ\\virtualdj_64.exe'],
    ['serato', 'F:\\Serato\\Serato DJ Lite\\Serato DJ Lite.exe'],
    ['rekordbox', 'G:\\Rekordbox\\rekordbox.exe'],
  ]);
});

test('parseRegValues 正确解析 reg.exe query 输出的默认值与展开路径', () => {
  const sample = [
    '',
    'HKEY_CURRENT_USER\\Software\\VirtualDJ',
    '    (Default)    REG_SZ    D:\\VirtualDJ\\virtualdj.exe',
    '    ProgramFolder    REG_SZ    D:\\VirtualDJ',
    '    HomeFolder    REG_EXPAND_SZ    %OneDrive%\\Documents\\VirtualDJ',
    '    Version    REG_DWORD    0x8',
    '',
  ].join('\r\n');
  assert.deepEqual(parseRegValues(sample), [
    {name: '(Default)', type: 'REG_SZ', value: 'D:\\VirtualDJ\\virtualdj.exe'},
    {name: 'ProgramFolder', type: 'REG_SZ', value: 'D:\\VirtualDJ'},
    {name: 'HomeFolder', type: 'REG_EXPAND_SZ', value: '%OneDrive%\\Documents\\VirtualDJ'},
  ]);
});

test('resolveVirtualDjPluginDir 在 Windows 支持自定义 HomeFolder、OneDrive 与迁移后的文档目录', () => {
  // 1. VirtualDJ 自定义 HomeFolder 优先级最高
  const customHome = resolveVirtualDjPluginDir({
    platform: 'win32',
    homeDir: 'C:\\Users\\DJ',
    env: {USERPROFILE: 'C:\\Users\\DJ', OneDrive: 'C:\\Users\\DJ\\OneDrive'},
    queryReg: (key, name) => (key === 'HKCU\\Software\\VirtualDJ' && name === 'HomeFolder' ? 'E:\\VDJData' : null),
    existsSync: (target) => target === 'E:\\VDJData\\Plugins64',
  });
  assert.equal(customHome, 'E:\\VDJData\\Plugins64\\OnlineSources');

  // 2. OneDrive 文档重定向（含环境变量展开）
  const oneDriveDocs = resolveVirtualDjPluginDir({
    platform: 'win32',
    homeDir: 'C:\\Users\\DJ',
    env: {USERPROFILE: 'C:\\Users\\DJ', OneDrive: 'C:\\Users\\DJ\\OneDrive'},
    queryReg: (key, name) => (key.includes('User Shell Folders') && name === 'Personal' ? '%OneDrive%\\Documents' : null),
    existsSync: (target) => target === 'C:\\Users\\DJ\\OneDrive\\Documents\\VirtualDJ',
  });
  assert.equal(oneDriveDocs, 'C:\\Users\\DJ\\OneDrive\\Documents\\VirtualDJ\\Plugins64\\OnlineSources');

  // 3. 文档目录迁移到 D:\Documents（即便 VirtualDJ 还没建子目录也选真实文档目录）
  const movedDocs = resolveVirtualDjPluginDir({
    platform: 'win32',
    homeDir: 'C:\\Users\\DJ',
    env: {USERPROFILE: 'C:\\Users\\DJ'},
    queryReg: (key, name) => (key.includes('User Shell Folders') && name === 'Personal' ? 'D:\\Documents' : null),
    existsSync: (target) => target === 'D:\\Documents',
  });
  assert.equal(movedDocs, 'D:\\Documents\\VirtualDJ\\Plugins64\\OnlineSources');

  // 4. homeDir 与 USERPROFILE 不同（如测试隔离临时目录）时不查询实时注册表
  const isolated = resolveVirtualDjPluginDir({
    platform: 'win32',
    homeDir: 'C:\\Temp\\sandbox-home',
    env: {USERPROFILE: 'C:\\Users\\RealUser', OneDrive: 'C:\\Users\\RealUser\\OneDrive'},
    existsSync: () => false,
  });
  assert.equal(isolated, 'C:\\Temp\\sandbox-home\\Documents\\VirtualDJ\\Plugins64\\OnlineSources');
});

test('resolveManualClientExecutable 支持去引号、目录自动找 exe、macOS .app 解析与非法路径拦截', (t) => {
  assert.equal(stripPathQuotes('  "D:\\VirtualDJ\\virtualdj.exe"  '), 'D:\\VirtualDJ\\virtualdj.exe');

  // Windows: 传入目录自动定位 virtualdj8.exe，并支持带引号的路径
  const winFiles = new Set([
    'd:\\virtualdj\\virtualdj8.exe',
    'd:\\rekordbox\\rekordbox 7.2.14\\rekordbox.exe',
    'd:\\downloads\\setup_virtualdj.exe',
  ]);
  const winDirs = new Map([
    ['d:\\virtualdj', [{name: 'virtualdj8.exe', isDirectory: () => false}]],
    ['d:\\rekordbox', [{name: 'rekordbox 7.2.14', isDirectory: () => true}]],
    ['d:\\rekordbox\\rekordbox 7.2.14', [{name: 'rekordbox.exe', isDirectory: () => false}]],
  ]);
  const winDeps = {
    platform: 'win32',
    statSync: (p) => {
      const k = String(p).toLowerCase();
      if (winFiles.has(k)) return {isFile: () => true, isDirectory: () => false};
      if (winDirs.has(k)) return {isFile: () => false, isDirectory: () => true};
      return undefined;
    },
    readdirSync: (p) => winDirs.get(String(p).toLowerCase()) || [],
    realpathSync: (p) => p,
  };
  assert.equal(resolveManualClientExecutable('virtualdj', '"D:\\VirtualDJ"', winDeps), 'D:\\VirtualDJ\\virtualdj8.exe');
  assert.equal(resolveManualClientExecutable('rekordbox', 'D:\\rekordbox', winDeps), 'D:\\rekordbox\\rekordbox 7.2.14\\rekordbox.exe');
  assert.throws(() => resolveManualClientExecutable('virtualdj', 'D:\\Downloads\\setup_virtualdj.exe', winDeps), {code: 'INSTALLER_EXE'});
  assert.throws(() => resolveManualClientExecutable('virtualdj', 'relative\\virtualdj.exe', winDeps), {code: 'BAD_CLIENT_PATH'});

  // macOS: 传入 .app 目录自动解析 Contents/MacOS/<CFBundleExecutable>（使用纯 POSIX 虚拟夹具，Windows/macOS 均可运行）
  const macAppDir = '/Applications/VirtualDJ.app';
  const macPlist = '/Applications/VirtualDJ.app/Contents/Info.plist';
  const macBin = '/Applications/VirtualDJ.app/Contents/MacOS/VirtualDJ';
  const macDeps = {
    platform: 'darwin',
    statSync: (p) => {
      if (p === macAppDir) return {isFile: () => false, isDirectory: () => true};
      if (p === macPlist || p === macBin) return {isFile: () => true, isDirectory: () => false};
      return undefined;
    },
    readFileSync: (p) => (p === macPlist
      ? '<plist><dict><key>CFBundleExecutable</key><string>VirtualDJ</string></dict></plist>'
      : ''),
    readdirSync: () => [],
    realpathSync: (p) => p,
  };
  assert.equal(resolveManualClientExecutable('virtualdj', macAppDir, macDeps), macBin);

  // 当前平台真实文件系统持久化存储 + installedClients 自动读取手动路径
  const dir = tempDir('dj-manual-store-');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  let inputTarget, expectedBin;
  if (process.platform === 'win32') {
    const vdjDir = path.join(dir, 'VirtualDJ');
    expectedBin = path.join(vdjDir, 'virtualdj8.exe');
    fs.mkdirSync(vdjDir, {recursive: true});
    fs.writeFileSync(expectedBin, 'stub');
    inputTarget = vdjDir;
  } else {
    inputTarget = path.join(dir, 'VirtualDJ.app');
    expectedBin = path.join(inputTarget, 'Contents', 'MacOS', 'VirtualDJ');
    fs.mkdirSync(path.dirname(expectedBin), {recursive: true});
    fs.writeFileSync(path.join(inputTarget, 'Contents', 'Info.plist'),
      '<plist><dict><key>CFBundleExecutable</key><string>VirtualDJ</string></dict></plist>');
    fs.writeFileSync(expectedBin, '#!/bin/sh\n', {mode: 0o755});
  }
  const realExpected = fs.realpathSync.native(expectedBin);
  const storeFile = path.join(dir, 'client-paths.json');
  const store = createClientPathsStore(storeFile);
  const saved = store.set('virtualdj', inputTarget);
  assert.equal(saved.clientId, 'virtualdj');
  assert.equal(saved.path, realExpected);
  assert.equal(createClientPathsStore(storeFile).getAll().virtualdj, realExpected);

  const found = installedClients(['virtualdj'], {clientPathsFile: storeFile});
  assert.equal(found.some((entry) => entry.profile === 'virtualdj' && entry.file === realExpected), true);
});

test('面板手动路径接口可保存、扫描识别、调用文件选择器、移除并写入脱敏诊断包', async (t) => {
  const dir = tempDir('dj-panel-manual-');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const sharedDir = path.join(dir, 'shared');
  const stateDir = path.join(dir, '.state', 'recovery');
  fs.mkdirSync(sharedDir, {recursive: true});
  fs.mkdirSync(stateDir, {recursive: true});

  const fakeBin = path.join(dir, process.platform === 'win32' ? 'virtualdj.exe' : 'VirtualDJ');
  fs.writeFileSync(fakeBin, 'stub');
  const realBin = fs.realpathSync.native(fakeBin);

  const clientPaths = createClientPathsStore(path.join(sharedDir, 'client-paths.json'));
  const panel = await createPanelServer({
    stateDir,
    rootDir: dir,
    sharedDir,
    clientPaths,
    onPickClientPath: async (clientId) => ({cancelled: false, path: fakeBin, clientId}),
    integration: {
      async inspect() {
        const list = clientPaths.listEntries({validateExists: true});
        return {
          clients: list.map((item) => ({
            clientId: item.profile,
            installationId: item.file,
            displayName: 'VirtualDJ',
            version: '2025',
            installCount: 1,
            running: false,
            pluginState: 'missing',
            availableModes: ['native', 'managed'],
          })),
          ports: {17650: 'listen', 443: 'closed', 3000: 'closed'},
          plugin: {state: 'missing'},
        };
      },
    },
  });
  t.after(() => panel.close());

  const opened = await request(panel.port, {path: '/?token=' + encodeURIComponent(panel.token)});
  const cookie = String(opened.headers['set-cookie']).split(';')[0];
  const boot = await request(panel.port, {path: '/panel/v1/bootstrap', headers: {cookie}});
  const csrf = boot.json.data.csrfToken;
  const headers = {
    cookie,
    host: '127.0.0.1:' + panel.port,
    origin: 'http://127.0.0.1:' + panel.port,
    'sec-fetch-site': 'same-origin',
    'x-panel-csrf': csrf,
    'content-type': 'application/json',
  };

  // 初始扫描为空
  const scan0 = await request(panel.port, {method: 'POST', path: '/panel/v1/discovery/scan', headers, body: '{}'});
  assert.equal(scan0.status, 200);
  assert.deepEqual(scan0.json.data.clients, []);
  assert.deepEqual(scan0.json.data.manualPaths, {});

  // 文件选择器返回选中路径
  const picked = await request(panel.port, {method: 'POST', path: '/panel/v1/clients/pick-path', headers, body: JSON.stringify({clientId: 'virtualdj'})});
  assert.equal(picked.status, 200);
  assert.equal(picked.json.data.cancelled, false);
  assert.equal(picked.json.data.path, fakeBin);

  // 保存手动路径后立刻在 scan 中可见
  const setRes = await request(panel.port, {
    method: 'POST',
    path: '/panel/v1/clients/manual-paths',
    headers,
    body: JSON.stringify({clientId: 'virtualdj', path: '"' + fakeBin + '"'}),
  });
  assert.equal(setRes.status, 200);
  assert.equal(setRes.json.data.path, realBin);
  assert.equal(setRes.json.data.scan.clients.length, 1);
  assert.equal(setRes.json.data.scan.clients[0].clientId, 'virtualdj');

  // 诊断包包含脱敏后的 client-paths.json 且 summary 标注手动路径
  const zipRes = await buildDiagnosticZip('2026-12-24T12:00:00.000Z', {
    audio: {},
    clients: setRes.json.data.scan.clients,
    selected: ['virtualdj'],
    manualPaths: setRes.json.data.paths,
    stateDir,
    rootDir: dir,
    sharedDir,
    events: [],
  });
  const files = readZipEntries(zipRes.buffer);
  assert.equal(Boolean(files['bridge/client-paths.json']), true);
  assert.match(files['summary.txt'], /手动指定路径\s+virtualdj/);

  // 移除手动路径后恢复为空
  const delRes = await request(panel.port, {
    method: 'DELETE',
    path: '/panel/v1/clients/manual-paths/virtualdj',
    headers,
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.data.removed, true);
  assert.deepEqual(delRes.json.data.paths, {});
  assert.deepEqual(delRes.json.data.scan.clients, []);
});

test('Cross DJ 仅支持 macOS 发现与手动路径解析，Windows 忽略并在面板仅暴露支持的槽位', async (t) => {
  const regHits = collectWindowsRegistryCandidates([
    {name: 'Cross DJ 4', dir: 'C:\\Program Files\\Mixvibes\\Cross DJ 4', icon: 'C:\\Program Files\\Mixvibes\\Cross DJ 4\\Cross DJ 4.exe,0'},
  ], ['crossdj']);
  assert.deepEqual(regHits, []);

  const pathHits = collectWindowsPathCandidates([
    'D:\\Apps\\CrossDJ\\CrossDJ.exe',
    'D:\\Downloads\\CrossDJ_setup.exe',
  ], ['crossdj']);
  assert.deepEqual(pathHits, []);

  assert.throws(() => resolveManualClientExecutable('crossdj', 'D:\\Mixvibes\\CrossDJ.exe', {
    platform: 'win32',
    statSync: () => ({isFile: () => true, isDirectory: () => false}),
  }), {code: 'BAD_CLIENT'});

  const macDirs = new Set(['/Applications/CrossDJ.app']);
  const macFiles = new Set([
    '/Applications/CrossDJ.app/Contents/Info.plist',
    '/Applications/CrossDJ.app/Contents/MacOS/CrossDJ',
  ]);
  assert.equal(resolveManualClientExecutable('crossdj', '/Applications/CrossDJ.app', {
    platform: 'darwin',
    statSync: (p) => {
      if (macFiles.has(p)) return {isFile: () => true, isDirectory: () => false};
      if (macDirs.has(p)) return {isFile: () => false, isDirectory: () => true};
      return undefined;
    },
    readFileSync: () => '<key>CFBundleExecutable</key><string>CrossDJ</string>',
    realpathSync: (p) => p,
  }), '/Applications/CrossDJ.app/Contents/MacOS/CrossDJ');

  const dir = tempDir('dj-panel-crossdj-');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const stateDir = path.join(dir, '.state', 'recovery');
  const sharedDir = path.join(dir, 'shared');
  fs.mkdirSync(stateDir, {recursive: true});
  fs.mkdirSync(sharedDir, {recursive: true});

  const registry = createEntryModuleRegistry([
    {id: 'one', slot: 'one', domains: () => [], supportsClient: (c) => c !== 'crossdj', slotMeta: () => ({label: '入口一'})},
    {id: 'two', slot: 'two', domains: () => [], slotMeta: () => ({label: '入口二'})},
  ]);

  const panel = await createPanelServer({
    stateDir, rootDir: dir, sharedDir, registry,
    integration: {
      async inspect() {
        return {
          clients: [{
            clientId: 'crossdj',
            installationId: '/Applications/CrossDJ.app/Contents/MacOS/CrossDJ',
            displayName: 'Cross DJ',
            version: '5.5.0',
            installCount: 1,
            running: false,
            pluginState: 'not_tested',
            availableModes: ['managed'],
          }],
          ports: {17650: 'listen', 443: 'closed', 3000: 'closed'},
        };
      },
    },
  });
  t.after(() => panel.close());

  const opened = await request(panel.port, {path: '/?token=' + encodeURIComponent(panel.token)});
  const cookie = String(opened.headers['set-cookie']).split(';')[0];
  const boot = await request(panel.port, {path: '/panel/v1/bootstrap', headers: {cookie}});
  const headers = {
    cookie,
    host: '127.0.0.1:' + panel.port,
    origin: 'http://127.0.0.1:' + panel.port,
    'sec-fetch-site': 'same-origin',
    'x-panel-csrf': boot.json.data.csrfToken,
    'content-type': 'application/json',
  };
  await request(panel.port, {method: 'POST', path: '/panel/v1/discovery/scan', headers, body: '{}'});
  const bindRes = await request(panel.port, {path: '/panel/v1/bindings', headers: {cookie}});
  assert.equal(bindRes.status, 200);
  const crossRow = bindRes.json.data.clients.find((c) => c.client === 'crossdj');
  assert.ok(crossRow);
  assert.deepEqual(crossRow.slots.map((s) => s.slot), ['two']);
  assert.equal(crossRow.slots[0].label, '入口二');
});
