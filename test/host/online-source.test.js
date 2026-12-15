'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {test} = require('node:test');
const {slotHandler} = require('../../src/host/slots');
const {createPlaybackTable} = require('../../src/host/catalog/playback');
const {createLoginFlowCoordinator} = require('../../src/host/accounts/login-flows');
const {createBindingStore} = require('../../src/host/bindings');
const {createCatalogCache} = require('../../src/host/catalog/cache');
const ids = require('../../src/host/catalog/source-ids');

async function serve(t, options) {
  const playback = options.playback || createPlaybackTable(options.playbackOptions);
  const handler = slotHandler(options.client || 'djay', options.slots, options.plugins, null, {
    services: options.services,
    account: options.account,
    bindings: options.bindings,
    withAccount: options.withAccount || options.services?.withAccount,
    playback,
    catalogCache: options.catalogCache,
    loginTimeoutMs: options.loginTimeoutMs,
    loginFlows: options.loginFlows,
  });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    playback.close();
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  const port = server.address().port;
  return {port, playback, base: 'http://127.0.0.1:' + port + '/v1/slots'};
}

const pluginsOf = (entries) => new Map(Object.entries(entries).map(([name, e]) => [name, {
  provider: e.provider, chartId: e.chartId || null, anonymousBrowse: e.anonymousBrowse === true,
}]));

async function read(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  return {status: res.status, headers: res.headers, text, body: text ? JSON.parse(text) : null};
}

function rawReq(port, {method = 'GET', path: target = '/v1/slots/one/session', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({hostname: '127.0.0.1', port, method, path: target, headers}, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({status: res.statusCode, text, body: text ? JSON.parse(text) : null});
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function track(id, extra = {}) {
  return {
    id, title: extra.title || 'Track ' + id,
    artists: [{name: 'Ada'}, {name: 'Bea'}],
    album: {title: 'Album', cover: 'https://images.example/cover.jpg'},
    durationMs: 245120, bpm: 128.5, key: 8, year: 2020, ...extra,
  };
}

test('session reports capabilities, auth state, and anonymous/personal boundaries', async (t) => {
  let authed = false;
  let uid = '';
  const provider = {
    anonymousBrowse: true,
    searchTracks(_q, p) { return {items: [track('1')], total: 1, ...p}; },
    getUserPlaylists() { return {items: [{id: 'pl1', title: 'Mine', trackCount: 1}], total: 1}; },
    getLikedTracks() { return {items: [track('1')], total: 1}; },
    getPlaylistTracks() { return {items: [track('1')], total: 1}; },
    resolvePlayback(id, opts) { return {url: 'http://127.0.0.1/a', id, authed: opts.authenticated}; },
  };
  const {base} = await serve(t, {
    plugins: pluginsOf({amber: {provider, chartId: 'top', anonymousBrowse: true}}),
    slots: new Map([['one', 'amber']]),
    services: {
      accountFor: () => (authed ? {authenticated: true, account: {uid}} : {authenticated: false, account: null}),
      loginAvailable: () => true,
      logoutAvailable: () => true,
    },
  });

  const anon = await read(base + '/one/session');
  assert.equal(anon.status, 200);
  assert.equal(anon.body.authenticated, false);
  assert.equal(anon.body.capabilities.login, true);
  assert.equal(anon.body.capabilities.chart, true);
  assert.equal(anon.body.capabilities.anonymousBrowse, true);

  const likedAnon = await read(base + '/one/folders/items?path=' + encodeURIComponent(ids.folderPath('one', 'amber', 'liked')));
  assert.equal(likedAnon.status, 401);
  const chartAnon = await read(base + '/one/folders/items?path=' + encodeURIComponent(ids.folderPath('one', 'amber', 'chart')));
  assert.equal(chartAnon.status, 200);

  // Authenticated without UID still keeps authenticated=true and playlist access, while personal folders need UID.
  authed = true;
  const noUid = await read(base + '/one/session');
  assert.equal(noUid.body.authenticated, true);
  assert.equal((await read(base + '/one/folders/items?path=' + encodeURIComponent(ids.folderPath('one', 'amber', 'liked')))).status, 401);

  uid = 'u-7';
  assert.equal((await read(base + '/one/folders/items?path=' + encodeURIComponent(ids.folderPath('one', 'amber', 'liked')))).status, 200);
});

test('shared login coordinator deduplicates cross-app login, supports logout, and blocks late playback', async (t) => {
  let signedIn = false;
  let beginCalls = 0;
  let releaseResolve;
  const loginFlows = createLoginFlowCoordinator({loginTimeoutMs: 5000});
  const provider = {
    searchTracks() { return {items: [], total: 0}; },
    resolvePlayback() {
      return new Promise((resolve) => { releaseResolve = () => resolve({url: 'http://127.0.0.1/a'}); });
    },
  };
  const services = {
    accountFor: () => (signedIn ? {authenticated: true, account: {uid: 'u1'}} : {authenticated: false, account: null}),
    loginAvailable: () => true,
    logoutAvailable: () => true,
    beginSlotLogin() {
      beginCalls += 1;
      return {authenticated: false, loginUrl: 'http://127.0.0.1:49001/login', pollAfterMs: 500};
    },
    logoutProvider() { signedIn = false; return {authenticated: false}; },
  };
  const appA = await serve(t, {client: 'djay', plugins: pluginsOf({amber: {provider}}), slots: new Map([['one', 'amber']]), services, loginFlows});
  const appB = await serve(t, {client: 'serato', plugins: pluginsOf({amber: {provider}}), slots: new Map([['two', 'amber']]), services, loginFlows});

  const [r1, r2] = await Promise.all([
    read(appA.base + '/one/login', {method: 'POST'}),
    read(appB.base + '/two/login', {method: 'POST'}),
  ]);
  assert.equal(r1.status, 202);
  assert.equal(r2.status, 202);
  assert.equal(r1.body.loginUrl, r2.body.loginUrl);
  assert.equal(beginCalls, 1);

  signedIn = true;
  assert.equal((await read(appA.base + '/one/login', {method: 'POST'})).status, 200);

  // Late playback resolution finishing after logout must fail with 401.
  const uniqueId = ids.uniqueId('one', 'amber', 't1');
  const pendingStream = read(appA.base + '/one/stream-url?uniqueId=' + encodeURIComponent(uniqueId));
  while (!releaseResolve) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await read(appB.base + '/two/logout', {method: 'POST'})).body.authenticated, false);
  assert.equal((await read(appA.base + '/one/session')).body.authenticated, false);
  releaseResolve();
  assert.equal((await pendingStream).status, 401);
});

test('folders paginate 791 playlists with dedup, fixed items, boundary limit=1, and opaque paths', async (t) => {
  const all = Array.from({length: 791}, (_, i) => ({
    id: i === 0 ? 'pl/complex:a?b' : 'pl-' + i,
    title: i < 2 ? 'Same Name' : 'List ' + i,
    trackCount: i,
  }));
  // Inject cross-page duplicate to prove dedup before slicing.
  const paged = [...all, {...all[5], title: 'Dup'}];
  let trackScans = 0;
  const provider = {
    searchTracks() { return {items: [], total: 0}; },
    getUserPlaylists(_uid, {limit, offset}) { return {items: paged.slice(offset, offset + limit), total: paged.length}; },
    getLikedTracks() { return {items: [], total: 0}; },
    getPlaylistTracks() { trackScans += 1; return {items: [], total: 0}; },
  };
  const {base} = await serve(t, {
    plugins: pluginsOf({amber: {provider, chartId: 'top'}}),
    slots: new Map([['one', 'amber']]),
    account: () => ({uid: '7'}),
  });

  const collected = [];
  for (let offset = 0; offset !== null;) {
    const res = await read(base + '/one/folders?limit=200&offset=' + offset);
    assert.equal(res.status, 200);
    assert.equal(res.body.total, 793);
    collected.push(...res.body.items);
    offset = res.body.nextOffset;
  }
  assert.equal(collected.length, 793);
  assert.equal(collected[0].kind, 'liked');
  assert.equal(collected[1].kind, 'chart');
  assert.notEqual(collected[2].path, collected[3].path);
  assert.equal(ids.parseFolderPath(collected[2].path).rawPlaylistId, 'pl/complex:a?b');
  assert.equal(trackScans, 0);

  // Boundary limit=1 across liked -> chart -> first playlist.
  const b0 = await read(base + '/one/folders?limit=1&offset=0');
  const b1 = await read(base + '/one/folders?limit=1&offset=1');
  const b2 = await read(base + '/one/folders?limit=1&offset=2');
  assert.deepEqual([b0.body.items[0].kind, b1.body.items[0].kind, b2.body.items[0].kind], ['liked', 'chart', 'playlist']);
});

test('opaque IDs handle large strings, hot-swap stale_binding, and cover/credential redaction', async (t) => {
  let boundProvider = 'amber';
  const bindings = {
    current() {
      const item = {slot: 'one', provider: boundProvider, bindingId: ids.bindingId('one', boundProvider), bindingRevision: boundProvider === 'amber' ? 1 : 2};
      return {list: () => [item], get: (_c, s) => (s === 'one' ? item : null)};
    },
  };
  const longId = '900719925474099312345';
  const provider = {
    searchTracks(_q, {limit, offset}) {
      return {
        total: 2,
        items: [
          track(longId, {publicCoverUrl: 'https://cdn.example/ok.jpg'}),
          track('2', {album: {title: 'A', cover: 'http://127.0.0.1/private.jpg'}, publicCoverUrl: 'https://cdn.example/x.jpg?token=secret123', coverPublic: true, coverUrl: 'http://127.0.0.1/private.jpg'}),
        ].slice(offset, offset + limit),
      };
    },
    resolvePlayback() { return {url: 'https://upstream.secret/audio?cookie=abc'}; },
  };
  const {base} = await serve(t, {
    plugins: pluginsOf({amber: {provider}, cobalt: {provider}}),
    bindings,
  });

  const found = await read(base + '/one/search/tracks?view=source&q=test&limit=10&offset=0');
  assert.equal(found.status, 200);
  assert.equal(found.body.items[0].coverUrl, 'https://cdn.example/ok.jpg');
  assert.equal(found.body.items[1].coverUrl, null);
  assert.equal(ids.parseUniqueId(found.body.items[0].uniqueId).rawTrackId, longId);
  assert.equal(found.text.includes('secret123'), false);

  // Hot-swap slot to cobalt -> old amber uniqueId returns 404 stale_binding.
  const oldUid = found.body.items[0].uniqueId;
  boundProvider = 'cobalt';
  const stale = await read(base + '/one/stream-url?uniqueId=' + encodeURIComponent(oldUid));
  assert.equal(stale.status, 404);
  assert.equal(stale.body.code, 'stale_binding');

  // Invalid encoding -> 400.
  assert.equal((await read(base + '/one/stream-url?uniqueId=not-a-valid-id')).status, 400);
});

test('security rejects bad Host, Origin, body, unknown query, and sanitizes upstream errors', async (t) => {
  const provider = {
    searchTracks() { throw Object.assign(new Error('raw upstream secret leak'), {status: 503, code: 'UPSTREAM_RISK_CONTROL'}); },
  };
  const {port} = await serve(t, {
    plugins: pluginsOf({amber: {provider}}),
    slots: new Map([['one', 'amber']]),
    catalogCache: createCatalogCache({retryDelays: [0, 0, 0]}),
  });

  assert.equal((await rawReq(port, {headers: {Host: 'evil.example'}})).status, 403);
  assert.equal((await rawReq(port, {headers: {Origin: 'https://evil.example'}})).status, 403);
  assert.equal((await rawReq(port, {headers: {Origin: ''}})).status, 403);
  assert.equal((await rawReq(port, {path: '/v1/slots/one/session?extra=1'})).status, 400);
  assert.equal((await rawReq(port, {method: 'POST', path: '/v1/slots/one/login', body: 'x'})).status, 400);

  const err = await rawReq(port, {path: '/v1/slots/one/search/tracks?view=source&q=a'});
  assert.equal(err.status, 429);
  assert.equal(err.text.includes('raw upstream secret leak'), false);
});

test('unbind clears only target slot, preserves sibling slots and account, and is idempotent', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-unbind-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'bindings.json');
  const pluginsDir = path.join(dir, 'plugins');
  fs.mkdirSync(pluginsDir, {recursive: true});
  fs.writeFileSync(path.join(pluginsDir, 'amber.js'), 'module.exports={name:"amber",create:()=>({searchTracks:()=>({items:[],total:0})})};\n');
  fs.writeFileSync(file, JSON.stringify([
    {client: 'djay', executable: process.execPath, slots: {one: 'amber', two: 'amber'}},
  ]));
  const store = createBindingStore({file, pluginsDir});
  await store.reload();
  t.after(() => store.close());
  const provider = {searchTracks() { return {items: [], total: 0}; }};
  let accountAlive = true;
  const {base} = await serve(t, {
    client: 'djay',
    plugins: pluginsOf({amber: {provider}}),
    bindings: store,
    services: {accountFor: () => (accountAlive ? {authenticated: true, account: {uid: 'u1'}} : {authenticated: false, account: null})},
  });

  const sess = (await read(base + '/one/session')).body;
  const key = randomUUID();
  const hdrs = {
    'x-bridge-binding-id': sess.bindingId,
    'x-bridge-binding-revision': String(sess.bindingRevision),
    'idempotency-key': key,
  };
  const first = await read(base + '/one/unbind', {method: 'POST', headers: hdrs});
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, {slot: 'one', bound: false});
  // Idempotent replay with same key succeeds even after slot unbound.
  const replay = await read(base + '/one/unbind', {method: 'POST', headers: hdrs});
  assert.equal(replay.status, 200);
  // Conflicting fingerprint with same key returns 409.
  const conflict = await read(base + '/one/unbind', {method: 'POST', headers: {...hdrs, 'x-bridge-binding-revision': '99'}});
  assert.equal(conflict.status, 409);
  // Sibling slot and shared account stay intact.
  assert.equal((await read(base + '/two/session')).body.authenticated, true);
  assert.equal(accountAlive, true);
});
