'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {test} = require('node:test');
const {rollback, rollbackContents} = require('../../src/bridge/system/rollback-hosts');

const session = '56df6351-0a9a-4c66-9395-121a74cbb085';
const row = '127.0.0.1 catalog.example.test # dj-music-bridge ' + session;
const ipv6 = '::1 catalog.example.test # dj-music-bridge ' + session;
const receipt = Buffer.from([session, row, ipv6, ''].join('\n'));

test('精确匹配本轮写入记录，保留旧标记、同域映射和手工修改', () => {
  const originals = Buffer.from('\ufeff# 私人配置\r\n' +
    '192.0.2.7\tcatalog.example.test alias.example.test # 用户规则\r\n' +
    '127.0.0.1 catalog.example.test # dj-music-bridge\r\n');
  const modified = Buffer.from(ipv6 + ' # 已编辑\r\n# 运行期间添加，末行无换行');
  const current = Buffer.concat([originals, Buffer.from(row + '\r\n'), modified]);
  const result = rollbackContents(current, receipt);
  assert.equal(result.removed, 1);
  assert.deepEqual(result.contents, Buffer.concat([originals, modified]));
  assert.equal(rollbackContents(result.contents, receipt).removed, 0);
});

test('记录损坏或缺失时原文件保持完整，重复回滚可重试',
  {skip: !['darwin', 'win32'].includes(process.platform)}, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-hosts-test-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const hosts = path.join(dir, 'hosts'), ledger = path.join(dir, 'receipt');
    const original = '127.0.0.1 localhost\n';
    const current = Buffer.from(original + row + '\n' + ipv6 + '\n');
    fs.writeFileSync(hosts, current);
    assert.throws(() => rollback(hosts, ledger), {code: 'ENOENT'});
    fs.writeFileSync(ledger, 'not a receipt');
    assert.throws(() => rollback(hosts, ledger), /写入记录/);
    assert.deepEqual(fs.readFileSync(hosts), current);
    fs.writeFileSync(ledger, receipt);
    assert.equal(rollback(hosts, ledger), 2);
    assert.equal(rollback(hosts, ledger), 0);
    assert.equal(fs.readFileSync(hosts, 'utf8'), original);
  });

test('macOS 启停两次，保留启动前映射及运行期间增加的行',
  {skip: process.platform !== 'darwin'}, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-hosts-lifecycle-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const hosts = path.join(dir, 'hosts');
    const script = path.join(dir, 'hosts.sh');
    const source = fs.readFileSync(path.join(__dirname, '../../src/bridge/system/hosts.sh'), 'utf8');
    // Exercise the normal on/off logic in a private directory with reserved test
    // names. Neither the system hosts file nor the DNS cache is touched.
    fs.writeFileSync(script, source.replace('HOSTS=/etc/hosts', 'HOSTS="$PWD/hosts"')
      .replaceAll('"/etc/hosts.bak-dj-music-bridge"', '"$PWD/hosts.bak"')
      .replace(/^DOMAINS=.*$/m, 'DOMAINS=(catalog.example.test library.example.test)'));
    fs.copyFileSync(path.join(__dirname, '../../src/bridge/system/rollback-hosts.js'), path.join(dir, 'rollback-hosts.js'));
    fs.writeFileSync(path.join(dir, 'sudo'), '#!/bin/sh\nexit 0\n', {mode: 0o700});
    const run = command => execFileSync('/bin/bash', [script, '--locked', process.execPath, command], {
      cwd: dir, env: {...process.env, PATH: dir + ':' + process.env.PATH},
    });
    const original = '192.0.2.1 ALIAS.EXAMPLE.TEST CATALOG.EXAMPLE.TEST. # 现有规则\n';
    fs.writeFileSync(hosts, original);
    run('on');
    const first = fs.readFileSync(hosts, 'utf8');
    assert.equal(first.split('library.example.test').length - 1, 2);
    assert.equal(first.toLowerCase().split('catalog.example.test').length - 1, 1);
    run('on');
    assert.equal(fs.readFileSync(hosts, 'utf8'), first);
    const later = '127.0.0.1 later.example.test # 单独添加\n';
    fs.appendFileSync(hosts, later);
    run('off');
    run('off');
    assert.equal(fs.readFileSync(hosts, 'utf8'), original + later);
  });
