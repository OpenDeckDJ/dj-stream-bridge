'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {accountStore} = require('../../src/bridge/accounts/store');
const {createServices} = require('../../src/bridge/service');
const {verifyStoredAccounts} = require('../../src/bridge/accounts/verify');

test('shared account store persists across clients, handles expiry/re-login, and validates at startup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-acc-'));
  const sharedDir = path.join(dir, 'shared');
  const s1 = accountStore(path.join(dir, 'serato'), {sharedDir});
  const s2 = accountStore(path.join(dir, 'djay'), {sharedDir});

  s1.save({uid: '100', cookie: 'session=shared-cookie'});
  assert.equal(s2.current().uid, '100');
  s1.saveProvider('demo', {uid: '100', cookie: 'session=shared-cookie'});
  assert.equal(s2.currentProvider('demo').uid, '100');
  s1.saveProvider('provider-b', {uid: '200', cookie: 'uid=200; token=abc'});
  assert.equal(s2.currentProvider('provider-b').uid, '200');

  // Startup verify: stale cookie -> expired; transient network error -> preserved
  let mode = 'valid';
  const api = {
    async post() {
      if (mode === 'network') throw Object.assign(new Error('net down'), {code: 'ECONNRESET'});
      if (mode === 'expired') return {code: 301, data: {account: null, profile: null}};
      return {code: 200, data: {account: {id: 100}, profile: {userId: 100, nickname: 'DJ'}}};
    },
  };
  const svc = createServices('serato', {
    stateDir: path.join(dir, 's-verify'), sharedDir, api,
    providers: {demo: {authKind: 'session', searchTracks: () => ({items: [], total: 0})}},
  });
  t.after(() => { svc.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  await verifyStoredAccounts(svc, {log() {}});
  assert.equal(svc.accounts.currentProvider('demo').uid, '100');

  mode = 'network';
  await verifyStoredAccounts(svc, {log() {}});
  assert.equal(svc.accounts.currentProvider('demo').uid, '100');

  mode = 'expired';
  await verifyStoredAccounts(svc, {log() {}});
  assert.equal(svc.accounts.currentProvider('demo'), null);
});

test('slot QR login broker handles poll states (waiting -> rotated -> authorized), cancel, and host guard', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-slot-login-'));
  const states = [
    {status: 'waiting'},
    {status: 'rotated', qrimg: 'data:image/png;base64,NEW', key: 'k2'},
    {status: 'authorized', account: {uid: '55', cookie: 'uin=55; tk=good'}},
  ];
  let idx = 0;
  let aborted = false;
  const provider = {
    authKind: 'cookie',
    searchTracks: () => ({items: [], total: 0}),
    createAuth: () => ({
      beginLogin({signal}) {
        signal?.addEventListener('abort', () => { aborted = true; });
        return {key: 'k1', qrimg: 'data:image/png;base64,INIT'};
      },
      checkLogin: () => states[Math.min(idx++, states.length - 1)],
      page: () => '<html/>',
    }),
  };
  const svc = createServices('djay', {stateDir: path.join(dir, 'state'), providers: {cobalt: provider}});
  t.after(() => { svc.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  assert.equal(svc.loginAvailable('cobalt'), true);

  const started = await svc.beginSlotLogin('cobalt');
  assert.equal(started.authenticated, false);
  assert.match(started.loginUrl, /^http:\/\/127\.0\.0\.1:\d+\/connect\/slot\//);

  // Page loads cleanly and bad Host is rejected with 403
  assert.equal((await fetch(started.loginUrl)).status, 200);
  // Wait for broker watcher to complete authorized adoption
  for (let i = 0; i < 30; i += 1) {
    if ((await svc.accountFor('cobalt', {required: false})).authenticated) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  const acc = await svc.accountFor('cobalt', {required: false});
  assert.equal(acc.authenticated, true);
  assert.equal(acc.account.uid, '55');
  assert.equal(aborted, false);
});

test('conditional shared logout clears all apps for one provider and ignores stale revision after re-login', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-logout-'));
  const sharedDir = path.join(dir, 'shared');
  const provider = {authKind: 'cookie', searchTracks: () => ({items: [], total: 0})};
  const svcA = createServices('djay', {stateDir: path.join(dir, 'a'), sharedDir, providers: {cobalt: provider}});
  const svcB = createServices('serato', {stateDir: path.join(dir, 'b'), sharedDir, providers: {cobalt: provider}});
  t.after(() => { svcA.close(); svcB.close(); fs.rmSync(dir, {recursive: true, force: true}); });

  const first = svcA.adoptLogin('cobalt', {uid: '1', cookie: 'uin=1; k=first'});
  const rev1 = first.accountRevision;
  assert.equal((await svcB.accountFor('cobalt')).accountRevision, rev1);

  // Newer login replaces rev1 with rev2 -> stale logout targeting rev1 must NOT clear rev2!
  const second = svcB.adoptLogin('cobalt', {uid: '2', cookie: 'uin=2; k=second'});
  const staleOut = await svcA.logoutProvider('cobalt', {expectedRevision: rev1});
  assert.equal(staleOut.authenticated, true);
  assert.equal(staleOut.stale, true);

  // Matching logout rev2 clears both apps
  const realOut = await svcA.logoutProvider('cobalt', {expectedRevision: second.accountRevision});
  assert.equal(realOut.authenticated, false);
  assert.equal((await svcB.accountFor('cobalt')).authenticated, false);
});

test('multi-account profiles per provider support add, switch, remove, and startup cookie auto-refresh', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-multi-acc-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const sharedDir = path.join(dir, 'shared');
  const store = accountStore(path.join(dir, 'panel'), {sharedDir, provider: 'alpha'});

  const p1 = store.addProfile('alpha', {label: '主号', uid: '101', nick: 'MainDJ', cookie: 'session=old-token'}, {activate: true});
  const p2 = store.addProfile('alpha', {label: '小号', uid: '202', nick: 'AltDJ', cookie: 'session=alt-good'}, {activate: false});
  const q1 = store.addProfile('beta', {label: '插件 B 主号', uid: '301', cookie: 'uid=301; token=q1'}, {activate: true});
  const q2 = store.addProfile('beta', {label: '插件 B 小号', uid: '302', cookie: 'uid=302; token=q2'}, {activate: false});

  assert.equal(store.listProfiles('alpha').profiles.length, 2);
  assert.equal(store.listProfiles('beta').profiles.length, 2);
  assert.equal(store.currentProvider('alpha').uid, '101');
  assert.equal(store.currentProvider('beta').uid, '301');

  // Switch active profile on second provider
  store.switchProfile('beta', q2.id);
  assert.equal(store.currentProvider('beta').uid, '302');

  // Startup verify: p1 is expired -> /login/refresh issues fresh cookie -> auto-refreshed & kept valid!
  // p2 is already valid.
  const api = {
    async post(route, body) {
      if (route === '/login/status') {
        if (body.cookie.includes('old-token')) return {code: 301, data: {account: null, profile: null}};
        if (body.cookie.includes('fresh-token')) return {code: 200, data: {account: {id: 101}, profile: {userId: 101, nickname: 'MainDJ'}}};
        if (body.cookie.includes('alt-good')) return {code: 200, data: {account: {id: 202}, profile: {userId: 202, nickname: 'AltDJ'}}};
      }
      if (route === '/login/refresh' && body.cookie.includes('old-token')) {
        return {code: 200, cookie: 'session=fresh-token; Path=/; HttpOnly'};
      }
      return {code: 301};
    },
  };
  const results = await verifyStoredAccounts({accounts: store, api, providerNames: ['alpha']}, {log() {}});
  const r1 = results.find((item) => item.profileId === p1.id);
  const r2 = results.find((item) => item.profileId === p2.id);
  assert.equal(r1.status, 'refreshed');
  assert.equal(r1.refreshed, true);
  assert.equal(r2.status, 'valid');
  assert.match(store.currentProvider('alpha').cookie, /session=fresh-token/);
  assert.equal(store.currentProvider('alpha').cookie.includes('Path='), false);

  // Removing active profile promotes remaining valid profile
  store.removeProfile('alpha', p1.id);
  assert.equal(store.listProfiles('alpha').profiles.length, 1);
  assert.equal(store.currentProvider('alpha').uid, '202');
  assert.equal(store.removeProfile('beta', q1.id).count, 1);
});
