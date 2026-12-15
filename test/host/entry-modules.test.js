'use strict';

const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {X509Certificate} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {createEntryModuleRegistry, discoverEntryModules} = require('../../src/host/entries');
const {createPlatformIntegration} = require('../../src/host/system/integration');
const {createRecoveryEngine} = require('../../src/host/system/recovery');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-modules-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

const empty = {interceptDomains: [], passthroughDomains: [], needsCert: false, needsHosts: false, activeModules: []};
const row = (client, one, two = null) => ({client, slots: {one, two}});
const registry = discoverEntryModules();
const privateEntry = path.resolve(__dirname, '../../src/bridge/gateways/adapters.js');
const hostsScript = path.resolve(__dirname, '../../src/bridge/system/hosts.sh');

test('空载忽略绑定，跳过 hosts 和证书安装，并移除旧服务器证书中的外部域名', async (t) => {
  const rootDir = tempDir(t);
  const blank = discoverEntryModules(rootDir);
  assert.deepEqual(blank.networkPlan([row('djay', 'blue')]), empty);
  assert.deepEqual(blank.permittedDomains({clients: ['djay']}), []);
  assert.equal(blank.slotMetaFor('djay').one.label, '槽位 1');
  assert.equal(blank.slotForHost('old.example'), null);
  const stateDir = path.join(rootDir, 'state');
  const recovery = createRecoveryEngine({stateDir, mode: 'managed'});
  const integration = createPlatformIntegration({rootDir, stateDir, recovery, hostsDomains: ['old.example']});
  await integration.ensureMaterials({domains: ['old.example']});
  const cert = () => new X509Certificate(fs.readFileSync(path.join(rootDir, 'certs/server.pem')));
  assert.equal(cert().checkHost('old.example'), 'old.example');
  assert.equal((await integration.ensureMaterials({domains: []})).code, 'NO_DOMAINS');
  assert.deepEqual(cert().subjectAltName.split(', ').filter((s) => s.startsWith('DNS:')), ['DNS:localhost']);
  assert.equal((await integration.startManagedHosts([])).code, 'NO_DOMAINS');
  assert.equal((await integration.installCert({domains: []})).status, 'skipped');
  assert.equal(recovery.receipts().length, 0);
});

test('原生插件单独绑定两个槽位无需网络接管', () => {
  assert.deepEqual(registry.networkPlan([row('virtualdj', 'blue', 'green')]), empty);
});

test('面板快照按槽位选取客户端，域名去重并排序，解绑后恢复为空', () => {
  const modules = createEntryModuleRegistry([{
    id: 'first', slot: 'one',
    domains({clients}) {
      assert.deepEqual(clients, ['djay']);
      return {intercept: ['z.test', 'a.test', 'Z.test'], passthrough: ['p.test', 'p.test']};
    },
  }, {id: 'second', slot: 'two', domains: () => assert.fail('未绑定的模块不应执行')}]);
  const slots = [{slot: 'one', providerId: 'blue'}, {slot: 'two', providerId: null}];
  const snapshot = {clients: [{client: 'djay', slots}]};
  assert.deepEqual(modules.networkPlan(snapshot), {
    interceptDomains: ['a.test', 'z.test'], passthroughDomains: ['p.test'],
    needsCert: true, needsHosts: true, activeModules: ['first'],
  });
  slots[0].providerId = null;
  assert.deepEqual(modules.networkPlan(snapshot), empty);
});

test('单槽绑定仅启用对应模块，两个槽位的域名互不混入', {skip: !fs.existsSync(privateEntry)}, () => {
  const first = registry.networkPlan([row('serato', 'blue')]);
  const second = registry.networkPlan([row('serato', null, 'blue')]);
  assert.equal(first.activeModules.length, 1);
  assert.equal(second.activeModules.length, 1);
  assert.ok(first.interceptDomains.length && second.interceptDomains.length);
  assert.ok(second.interceptDomains.every((name) => !first.interceptDomains.includes(name)));
  assert.deepEqual(first.passthroughDomains, ['sera.to', 'serato.com']);
  assert.equal(registry.slotForHost(second.interceptDomains[0], [row('serato', 'blue')]), null);
});

test('实时快照仅为绑定槽位一的 rekordbox 追加专用域名', {skip: !fs.existsSync(privateEntry)}, () => {
  const rows = [row('djay', 'blue'), row('rekordbox', null, 'green')];
  const snapshot = {get: (id, slot) => rows.find((item) => item.client === id)?.slots[slot]};
  const includes = () => registry.networkPlan(snapshot).interceptDomains.includes('cloud.kuvo.com');
  assert.equal(includes(), false);
  rows[1].slots.one = 'blue';
  assert.equal(includes(), true);
  assert.equal(registry.networkPlan(snapshot, {clients: ['djay']}).interceptDomains.includes('cloud.kuvo.com'), false);
  rows.length = 0;
  assert.deepEqual(registry.networkPlan(snapshot), empty);
});

test('hosts 脚本仅写入环境变量选中的域名，显式空值跳过', {
  skip: process.platform !== 'darwin' || !fs.existsSync(hostsScript),
}, (t) => {
  const dir = tempDir(t);
  const source = fs.readFileSync(hostsScript, 'utf8').replaceAll('/etc/hosts', '$PWD/hosts')
    .replace(/^DOMAINS=.*$/m, 'DOMAINS=(a.test b.test c.test unused.test)');
  fs.writeFileSync(path.join(dir, 'hosts.sh'), source);
  fs.writeFileSync(path.join(dir, 'hosts'), '');
  fs.writeFileSync(path.join(dir, 'sudo'), '#!/bin/sh\nexit 0\n', {mode: 0o700});
  const run = (domains) => execFileSync('/bin/bash', ['hosts.sh', '--locked', process.execPath, 'on'], {
    cwd: dir, env: {PATH: dir + ':/usr/bin:/bin', BRIDGE_HOSTS_DOMAINS: domains},
  });
  run('');
  assert.equal(fs.existsSync(path.join(dir, 'hosts.dj-music-bridge-session')), false);
  run('a.test,b.test c.test');
  const lines = fs.readFileSync(path.join(dir, 'hosts'), 'utf8').trim().split('\n');
  assert.deepEqual(lines.map((line) => line.split(' ')[1]), ['a.test', 'a.test', 'b.test', 'b.test', 'c.test', 'c.test']);
});
