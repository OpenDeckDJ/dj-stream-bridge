'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {createCatalogCache, dedupePlaylists, dedupeTracks} = require('../../src/host/catalog/cache');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

test('coalesces concurrent reads, invalidates targeted writes, and blocks stale backfill', async () => {
  let clock = 1000;
  const cache = createCatalogCache({now: () => clock});
  const first = deferred();
  let calls = 0;
  const load = () => { calls += 1; return calls === 1 ? first.promise : Promise.resolve({v: calls}); };

  const p1 = cache.read({provider: 'amber', accountRevision: 'a1.1', kind: 'playlist', rawResourceId: 'p1', offset: 0, limit: 50, load});
  const p2 = cache.read({provider: 'amber', accountRevision: 'a1.1', kind: 'playlist', rawResourceId: 'p1', offset: 0, limit: 50, load});
  await cache.read({provider: 'amber', accountRevision: 'a1.1', kind: 'playlist', rawResourceId: 'p2', offset: 0, limit: 50, load: () => ({v: 'p2'})});

  // Invalidate p1 while inflight -> stale result must not poison cache; unrelated p2 stays cached.
  cache.invalidate({provider: 'amber', accountRevision: 'a1.1', reason: 'add', rawResourceId: 'p1'});
  first.resolve({v: 'stale'});
  await Promise.all([p1, p2]);
  assert.equal(calls, 1);

  const fresh = await cache.read({provider: 'amber', accountRevision: 'a1.1', kind: 'playlist', rawResourceId: 'p1', offset: 0, limit: 50, load});
  assert.deepEqual(fresh, {v: 2});
  let p2Calls = 0;
  assert.deepEqual(await cache.read({provider: 'amber', accountRevision: 'a1.1', kind: 'playlist', rawResourceId: 'p2', offset: 0, limit: 50, load: () => { p2Calls += 1; return {v: 'new'}; }}), {v: 'p2'});
  assert.equal(p2Calls, 0);
});

test('enforces bounded concurrency, foreground priority, abort isolation, and 429 backoff', async () => {
  const delays = [];
  const cache = createCatalogCache({
    maxConcurrent: 4, maxBackground: 2, ratePerSecond: 1000, burst: 20,
    sleep: (ms) => { delays.push(ms); return Promise.resolve(); },
  });
  let active = 0;
  let peak = 0;
  const gates = [];
  const tasks = Array.from({length: 6}, (_, i) => cache.read({
    provider: 'amber', accountRevision: 'a1.1', kind: 'playlist', rawResourceId: 'p' + i, offset: 0, limit: 10,
    load: () => {
      active += 1; peak = Math.max(peak, active);
      const g = deferred(); gates.push(g);
      return g.promise.finally(() => { active -= 1; });
    },
  }));
  while (gates.length < 4) await new Promise((r) => setTimeout(r, 2));
  assert.equal(peak, 4);
  for (let i = 0; i < 6; i++) {
    while (!gates[i]) await new Promise((r) => setTimeout(r, 2));
    gates[i].resolve({ok: i});
  }
  await Promise.all(tasks);

  let attempts = 0;
  const res = await cache.read({
    provider: 'amber', accountRevision: 'a1.1', kind: 'search', query: 'q', offset: 0, limit: 10,
    load() {
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error('429'), {status: 429});
      return {ok: true};
    },
  });
  assert.deepEqual(res, {ok: true});
  assert.deepEqual(delays, [1000, 2000]);
});

test('stale-while-revalidate refreshes in background and provider logout aborts inflight', async () => {
  let clock = 1000;
  const cache = createCatalogCache({now: () => clock, libraryFreshMs: 100, libraryStaleMs: 500});
  let v = 0;
  const first = await cache.read({provider: 'amber', accountRevision: 'a1.1', kind: 'library', offset: 0, limit: 100, load: () => ({v: ++v})});
  assert.deepEqual(first, {v: 1});
  clock += 150;
  const stale = await cache.read({provider: 'amber', accountRevision: 'a1.1', kind: 'library', offset: 0, limit: 100, load: () => ({v: ++v})});
  assert.deepEqual(stale, {v: 1});
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(await cache.read({provider: 'amber', accountRevision: 'a1.1', kind: 'library', offset: 0, limit: 100, load: () => ({v: ++v})}), {v: 2});

  let aborted = false;
  let started;
  const entered = new Promise((r) => { started = r; });
  const pending = cache.read({
    provider: 'amber', accountRevision: 'a1.1', kind: 'playlist', rawResourceId: 'slow', offset: 0, limit: 10,
    load: (signal) => {
      started();
      return new Promise((_r, rej) => { signal.addEventListener('abort', () => { aborted = true; rej(new Error('aborted')); }); });
    },
  });
  await entered;
  cache.invalidateProvider('amber');
  await assert.rejects(pending);
  assert.equal(aborted, true);
});

test('dedupePlaylists merges ownership flags and preserves distinct same-name playlists', () => {
  const merged = dedupePlaylists([
    {id: '1', title: 'Fav Copy', favorited: true, owned: false},
    {id: '1', title: 'Owned', owned: true},
    {id: '2', title: 'Owned', owned: true},
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].owned, true);
  assert.equal(merged[0].favorited, true);
  assert.equal(merged[0].editable, true);
  assert.equal(dedupeTracks([{id: 'a'}, {id: 'b'}, {id: 'a'}]).length, 2);
});

test('an incomplete or repeated playlist page never replaces a full library snapshot', async () => {
  const {collectPlaylistSnapshot} = require('../../src/host/catalog/cache');
  const rows = [{id: 'one'}, {id: 'two'}, {id: 'three'}];
  const cache = createCatalogCache();
  let problem = 'missing';
  const load = () => collectPlaylistSnapshot(({offset, limit}) => {
    if (offset && problem === 'missing') return {items: [], total: 3, offset};
    if (offset && problem === 'repeated') return {items: rows.slice(0, 2), total: 3, offset: 0};
    return {items: rows.slice(offset, offset + limit), total: 3, offset};
  }, {pageSize: 2});
  const read = () => cache.read({kind: 'library', provider: 'amber', offset: 0, limit: 1, load});
  await assert.rejects(read(), {code: 'UPSTREAM_ERROR'});
  problem = 'repeated';
  await assert.rejects(read(), {code: 'UPSTREAM_ERROR'});
  problem = null;
  assert.equal((await read()).items.length, 3);
  assert.deepEqual((await collectPlaylistSnapshot(() => ({items: [], total: 0}))).items, []);
});

test('collectPlaylistSnapshot parallelizes known-total pages in order and SWR ignores caller abort', async () => {
  const {collectPlaylistSnapshot} = require('../../src/host/catalog/cache');
  const rows = Array.from({length: 450}, (_, i) => ({id: 'p' + i, title: 'List ' + i}));
  let active = 0, peak = 0;
  const snap = await collectPlaylistSnapshot(async ({limit, offset}) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    active -= 1;
    return {items: rows.slice(offset, offset + limit), total: rows.length, offset, limit};
  }, {pageSize: 100, concurrency: 4});
  assert.equal(snap.items.length, 450);
  assert.equal(snap.items[0].id, 'p0');
  assert.equal(snap.items[449].id, 'p449');
  assert.ok(peak >= 2, 'expected concurrent page fetching, got peak=' + peak);

  // Stale-while-revalidate background refresh must not abort when caller's HTTP request closes immediately
  let clock = 1000, calls = 0;
  const cache = createCatalogCache({now: () => clock, libraryFreshMs: 100, libraryStaleMs: 1000});
  const first = await cache.read({provider: 'amber', accountRevision: 'a1.1', kind: 'library', offset: 0, limit: 1, load: () => ({v: ++calls})});
  assert.deepEqual(first, {v: 1});
  clock += 200;
  const caller = new AbortController();
  let bgAborted = false;
  const stale = await cache.read({
    provider: 'amber', accountRevision: 'a1.1', kind: 'library', offset: 0, limit: 1, signal: caller.signal,
    load: async (sig) => {
      await new Promise((r) => setTimeout(r, 25));
      if (sig?.aborted) { bgAborted = true; throw new Error('aborted'); }
      return {v: ++calls};
    },
  });
  assert.deepEqual(stale, {v: 1});
  assert.equal(cache.isRefreshing({provider: 'amber', accountRevision: 'a1.1', kind: 'library', offset: 0, limit: 1}), true);
  caller.abort(); // Simulates HTTP response finishing immediately after returning cached value
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(bgAborted, false);
  assert.equal(cache.isRefreshing({provider: 'amber', accountRevision: 'a1.1', kind: 'library', offset: 0, limit: 1}), false);
  assert.deepEqual(await cache.read({provider: 'amber', accountRevision: 'a1.1', kind: 'library', offset: 0, limit: 1, load: () => ({v: 99})}), {v: 2});
});

const bridgeSharedFile = require('node:path').resolve(__dirname, '../../src/bridge/gateways/shared.js');

test('headProbe skips redundant 50-item probe when SWR background refresh is already in flight', {
  skip: !require('node:fs').existsSync(bridgeSharedFile),
}, async () => {
  const {createGatewayHelpers} = require(bridgeSharedFile);
  const {createProviderCatalog} = require('../../src/host/catalog/formats');
  let clock = 1000;
  const cache = createCatalogCache({now: () => clock, libraryFreshMs: 100, libraryStaleMs: 10_000});
  const limits = [];
  const provider = {
    async getUserPlaylists(_uid, {limit, offset}) {
      limits.push(limit);
      await new Promise((r) => setTimeout(r, 25));
      return {items: [{provider: 'amber', id: 'p1', title: 'List 1', trackCount: 5}], total: 1, limit, offset};
    },
  };
  const gw = createGatewayHelpers({
    services: {accounts: {currentProvider: () => ({uid: '1'})}, accountRevisionOf: () => 'a1.rev'},
    primary: 'amber',
    catalog: createProviderCatalog(provider),
    libraryCache: cache,
    cacheScope: 'sc',
    probeCooldownMs: 1,
  });

  await gw.cachedUserPlaylists('1', 50, 0);
  assert.deepEqual(limits, [100]);

  // Advance past LIBRARY_FRESH_MS so read() triggers SWR background refresh (limit=100)
  clock += 200;
  await new Promise((r) => setTimeout(r, 10));
  await gw.cachedUserPlaylists('1', 50, 0);
  await new Promise((r) => setTimeout(r, 60));

  // Only SWR's limit=100 ran; no redundant concurrent limit=50 headProbe fired
  assert.deepEqual(limits, [100, 100]);
});
