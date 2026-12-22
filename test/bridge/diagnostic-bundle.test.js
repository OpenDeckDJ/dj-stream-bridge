'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {test} = require('node:test');
const {buildDiagnosticZip, sanitizeDiagnosticText} = require('../../src/host/panel/desktop-log');
const {collectDjClientLogs} = require('../../src/bridge/system/client-logs');
const {applyWindowsHosts} = require('../../src/host/system/integration');

function parseZip(buf) {
  // Locate End of Central Directory (PK\x05\x06)
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'ZIP EOCD signature missing');
  const count = buf.readUInt16LE(eocd + 10);
  let cdOff = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(cdOff), 0x02014b50, 'ZIP central dir header invalid');
    const method = buf.readUInt16LE(cdOff + 10);
    const compSize = buf.readUInt32LE(cdOff + 20);
    const nameLen = buf.readUInt16LE(cdOff + 28);
    const extraLen = buf.readUInt16LE(cdOff + 30);
    const commentLen = buf.readUInt16LE(cdOff + 32);
    const localOff = buf.readUInt32LE(cdOff + 42);
    const name = buf.subarray(cdOff + 46, cdOff + 46 + nameLen).toString('utf8');
    cdOff += 46 + nameLen + extraLen + commentLen;

    assert.equal(buf.readUInt32LE(localOff), 0x04034b50, 'ZIP local header invalid');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    const raw = method === 0 ? comp : zlib.inflateRawSync(comp);
    files.set(name, raw.toString('utf8'));
  }
  return files;
}

test('诊断 ZIP 打包桥日志、安全配置与 DJ 软件日志，严格脱敏并排除账号与设置文件', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-diag-zip-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const rootDir = path.join(dir, 'app-root');
  const stateDir = path.join(rootDir, '.state', 'recovery');
  const sharedDir = path.join(rootDir, 'shared');
  const fakeHome = path.join(dir, 'Users', 'alice-secret');
  const fakeAppData = path.join(fakeHome, 'AppData', 'Roaming');
  const rbLogDir = path.join(fakeAppData, 'Pioneer', 'rekordbox6');
  fs.mkdirSync(stateDir, {recursive: true});
  fs.mkdirSync(sharedDir, {recursive: true});
  fs.mkdirSync(rbLogDir, {recursive: true});

  const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOiI0MiIsInJvbGUiOiJkajEifQ.sig1234567890';
  const fakeKey = '-----' + 'BEGIN RSA PRIVATE KEY-----\nSUPERSECRETKEYDATA\n-----' + 'END RSA PRIVATE KEY-----';
  fs.writeFileSync(path.join(stateDir, 'entry-gateway.log'), [
    '2026-12-22T18:00:00.000Z [sc] client=rekordbox GET /tracks/1/play',
    'Authorization: Bearer top-secret-bearer-token-9999',
    'Cookie: MUSIC_U=deadbeef123456; __csrf=xyz987',
    'jwt=' + fakeJwt,
    fakeKey,
    'path=C:\\Users\\alice-secret\\Desktop\\foo.txt /Users/alice-secret/Library/Logs/test.log',
  ].join('\n'));
  fs.writeFileSync(path.join(path.dirname(stateDir), 'app.log'), '2026-12-22T18:00:01Z launcher started\n');
  fs.writeFileSync(path.join(rootDir, 'bindings.json'), JSON.stringify({version: 1, clients: {rekordbox: {one: {provider: 'alpha'}}}}, null, 2));
  fs.writeFileSync(path.join(sharedDir, 'playlist-order.json'), JSON.stringify({alpha: {pinnedIds: ['1']}}));
  // Sensitive files that MUST NEVER be collected
  fs.writeFileSync(path.join(sharedDir, 'netease-account.json'), '{"cookie":"MUSIC_U=must_never_leak"}');
  fs.writeFileSync(path.join(rbLogDir, 'SoundCloud.log'), 'SoundCloudStream StatusCode=-1 access_token=sc_secret_123\n');
  fs.writeFileSync(path.join(rbLogDir, 'Tidal.log'), 'Tidal HTTP error: url=https://api.tidal.com/v1/sessions\n');
  fs.writeFileSync(path.join(rbLogDir, 'TidalSetting.txt'), 'refresh_token=must_never_be_collected\n');
  fs.writeFileSync(path.join(rbLogDir, 'master.db'), 'sqlite-binary-must-never-be-collected');

  const {buffer, fileCount} = await buildDiagnosticZip('2026-12-22T18:05:00.000Z', {
    stateDir,
    rootDir,
    sharedDir,
    clients: [{clientId: 'rekordbox', version: '7.2.14', installCount: 1, running: true, detected: true}],
    selected: ['rekordbox'],
    events: [{at: '2026-12-22T18:00:00.000Z', kind: 'entry', status: 'pass'}],
    collectClientLogs: (opts) => collectDjClientLogs({
      ...opts,
      platform: 'win32',
      home: fakeHome,
      env: {APPDATA: fakeAppData, LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local')},
      includeSchannel: false,
    }),
  });

  const files = parseZip(buffer);
  assert.equal(files.size, fileCount);
  assert.ok(files.has('summary.txt'));
  assert.ok(files.has('bridge/diagnostics.jsonl'));
  assert.ok(files.has('bridge/entry-gateway.log'));
  assert.ok(files.has('bridge/app.log'));
  assert.ok(files.has('bridge/bindings.json'));
  assert.ok(files.has('bridge/playlist-order.json'));
  assert.ok(files.has('dj-apps/rekordbox/SoundCloud.log'));
  assert.ok(files.has('dj-apps/rekordbox/Tidal.log'));
  assert.ok(files.has('manifest.json'));

  // Excluded sensitive files
  for (const name of files.keys()) {
    assert.doesNotMatch(name, /account\.json|TidalSetting|master\.db/i);
  }

  // Verify redaction across every entry in the ZIP
  const allText = [...files.values()].join('\n');
  assert.doesNotMatch(allText, /top-secret-bearer-token-9999/);
  assert.doesNotMatch(allText, /deadbeef123456/);
  assert.doesNotMatch(allText, /SUPERSECRETKEYDATA/);
  assert.doesNotMatch(allText, /sig1234567890/);
  assert.doesNotMatch(allText, /sc_secret_123/);
  assert.doesNotMatch(allText, /must_never_leak|must_never_be_collected/);
  assert.doesNotMatch(allText, /alice-secret/);
  assert.match(files.get('bridge/entry-gateway.log'), /\[REDACTED_PRIVATE_KEY\]/);
  assert.match(files.get('bridge/entry-gateway.log'), /\[REDACTED_JWT\]/);
  assert.match(files.get('dj-apps/rekordbox/SoundCloud.log'), /access_token=\[REDACTED\]/);

  const manifest = JSON.parse(files.get('manifest.json'));
  assert.equal(manifest.schema, 1);
  assert.ok(manifest.files.some((f) => f.name === 'dj-apps/rekordbox/SoundCloud.log'));
  assert.equal(sanitizeDiagnosticText('Bearer abcdef123456'), 'Bearer [REDACTED]');
});

test('applyWindowsHosts 默认仅写入 IPv4 (127.0.0.1)，显式 includeIpv6=true 时才附带 ::1', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-win-hosts-ipv4-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const hostsFile = path.join(dir, 'hosts');
  const markerFile = path.join(dir, 'hosts-marker');
  fs.writeFileSync(hostsFile, '127.0.0.1 localhost\r\n');

  await applyWindowsHosts(hostsFile, markerFile, ['api.tidal.com', 'cloud.kuvo.com']);
  const ipv4Only = fs.readFileSync(hostsFile, 'utf8');
  assert.match(ipv4Only, /^127\.0\.0\.1 api\.tidal\.com # dj-music-bridge /m);
  assert.match(ipv4Only, /^127\.0\.0\.1 cloud\.kuvo\.com # dj-music-bridge /m);
  assert.doesNotMatch(ipv4Only, /^::1 /m);

  await applyWindowsHosts(hostsFile, markerFile, ['api.tidal.com'], {includeIpv6: true});
  const dualStack = fs.readFileSync(hostsFile, 'utf8');
  assert.match(dualStack, /^127\.0\.0\.1 api\.tidal\.com # dj-music-bridge /m);
  assert.match(dualStack, /^::1 api\.tidal\.com # dj-music-bridge /m);
});
