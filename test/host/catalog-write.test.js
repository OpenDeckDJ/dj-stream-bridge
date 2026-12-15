'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const {randomUUID} = require('node:crypto');
const {test} = require('node:test');
const {slotHandler} = require('../../src/host/slots');
const {createPlaybackTable} = require('../../src/host/catalog/playback');
const {createCatalogWriter} = require('../../src/host/catalog/write');
const {createLoginFlowCoordinator} = require('../../src/host/accounts/login-flows');
const ids = require('../../src/host/catalog/source-ids');

async function serve(t, provider, options = {}) {
  const state = options.state || {uid: 'user-1', revision: 1, provider: 'amber'};
  const playback = createPlaybackTable();
  const handler = slotHandler(options.client || 'djay', null, new Map([['amber', {provider, chartId: null}]]), null, {
    services: options.services === null ? undefined : (options.services || {
      accountFor: () => (state.uid ? {authenticated: true, account: {uid: state.uid}} : {authenticated: false, account: null}),
    }),
    loginFlows: options.loginFlows,
    writer: options.writer,
    catalogCache: options.catalogCache,
    bindings: {
      current() {
        if (!state.provider) return {list: () => [], get: () => null};
        const item = {slot: 'one', provider: state.provider, bindingId: ids.bindingId('one', state.provider), bindingRevision: state.revision};
        return {list: () => [item], get: (_c, s) => (s === 'one' ? item : null)};
      },
    },
    playback,
  });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { playback.close(); server.close(resolve); server.closeAllConnections?.(); }));
  return {port: server.address().port, state, base: 'http://127.0.0.1:' + server.address().port + '/v1/slots'};
}

async function read(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  return {status: res.status, text, body: text ? JSON.parse(text) : null};
}

function library() {
  const playlists = [];
  const tracks = new Map();
  const liked = new Map();
  const calls = [];
  let serial = 1;
  const rev = () => 'p1.' + (++serial);
  const provider = {
    searchTracks: (_q, p) => ({items: [], total: 0, ...p}),
    getUserPlaylists: (_u, p = {offset: 0, limit: 200}) => ({items: playlists.slice(p.offset, p.offset + p.limit).map((r) => ({...r})), total: playlists.length}),
    getPlaylist: (id) => { const f = playlists.find((r) => r.id === id); return f ? {...f} : null; },
    getPlaylistTracks: (id, p) => {
      const f = playlists.find((r) => r.id === id);
      if (!f) throw Object.assign(new Error('missing'), {status: 404, code: 'not_found'});
      const list = tracks.get(id) || [];
      return {items: list.slice(p.offset, p.offset + p.limit), total: list.length, revision: f.revision};
    },
    createPlaylist(name) {
      calls.push('create');
      const row = {id: 'pl-' + serial, title: name, revision: rev(), trackCount: 0, editable: true, deletable: true, owned: true};
      playlists.push(row);
      tracks.set(row.id, []);
      return {...row};
    },
    updatePlaylist(id, patch) {
      calls.push('update');
      const f = playlists.find((r) => r.id === id);
      f.title = patch.name;
      f.revision = rev();
      return {...f};
    },
    deletePlaylist(id) {
      calls.push('delete');
      playlists.splice(playlists.findIndex((r) => r.id === id), 1);
      tracks.delete(id);
    },
    addPlaylistTracks(id, trackIds) {
      calls.push(['add', [...trackIds]]);
      const f = playlists.find((r) => r.id === id);
      const list = tracks.get(id);
      for (const tid of trackIds) list.push({id: tid, title: tid});
      f.trackCount = list.length;
      f.revision = rev();
      return {...f, added: trackIds.length};
    },
    removePlaylistTracks(id, trackIds) {
      calls.push(['remove', [...trackIds]]);
      const f = playlists.find((r) => r.id === id);
      const list = tracks.get(id).filter((r) => !trackIds.includes(r.id));
      tracks.set(id, list);
      f.trackCount = list.length;
      f.revision = rev();
      return {...f, removed: trackIds.length};
    },
    setTrackLiked(id, val) { calls.push(['like', id, val]); liked.set(id, val); },
  };
  return {provider, playlists, tracks, liked, calls};
}

const hdrs = (session, extra = {}) => ({
  'content-type': 'application/json; charset=utf-8',
  'x-bridge-binding-id': session.bindingId,
  'x-bridge-binding-revision': String(session.bindingRevision),
  'x-bridge-account-revision': session.accountRevision,
  'idempotency-key': randomUUID(),
  ...extra,
});

test('write capabilities reflect implemented provider methods and stay closed without services', async (t) => {
  const partial = {searchTracks: () => ({items: [], total: 0}), createPlaylist: (name) => ({id: 'p', title: name, revision: 'p1.1', trackCount: 0})};
  const a = await serve(t, partial);
  const b = await serve(t, partial, {services: null});
  const ca = (await read(a.base + '/one/session')).body.capabilities.writes;
  const cb = (await read(b.base + '/one/session')).body.capabilities.writes;
  assert.equal(ca.createPlaylist, true);
  assert.equal(ca.deletePlaylist, false);
  assert.equal(cb.createPlaylist, false);
});

test('playlist CRUD, track add/remove by itemId, likes, and If-Match enforcement', async (t) => {
  const lib = library();
  const {base} = await serve(t, lib.provider);
  const session = (await read(base + '/one/session')).body;

  // Create
  const created = await read(base + '/one/playlists', {method: 'POST', headers: hdrs(session), body: JSON.stringify({name: 'Warmup'})});
  assert.equal(created.status, 201);
  const plPath = created.body.playlist.path;
  let rev = created.body.playlist.revision;

  // Missing If-Match -> 428, weak/wrong ETag -> 400/409
  assert.equal((await read(base + '/one/playlists/' + encodeURIComponent(plPath), {method: 'PATCH', headers: hdrs(session), body: JSON.stringify({name: 'X'})})).status, 428);
  assert.equal((await read(base + '/one/playlists/' + encodeURIComponent(plPath), {method: 'PATCH', headers: hdrs(session, {'if-match': 'W/"' + rev + '"'}), body: JSON.stringify({name: 'X'})})).status, 400);
  assert.equal((await read(base + '/one/playlists/' + encodeURIComponent(plPath), {method: 'PATCH', headers: hdrs(session, {'if-match': '"p1.stale"'}), body: JSON.stringify({name: 'X'})})).status, 409);

  // Rename
  const renamed = await read(base + '/one/playlists/' + encodeURIComponent(plPath), {method: 'PATCH', headers: hdrs(session, {'if-match': '"' + rev + '"'}), body: JSON.stringify({name: 'Peak Hour'})});
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.playlist.name, 'Peak Hour');
  rev = renamed.body.playlist.revision;

  // Add tracks (dedup + preserve order)
  const u1 = ids.uniqueId('one', 'amber', 't1');
  const u2 = ids.uniqueId('one', 'amber', 't2');
  const added = await read(base + '/one/playlists/' + encodeURIComponent(plPath) + '/items', {
    method: 'POST', headers: hdrs(session, {'if-match': '"' + rev + '"'}), body: JSON.stringify({trackIds: [u1, u2, u1]}),
  });
  assert.equal(added.status, 200);
  assert.equal(added.body.changed, 2);
  rev = added.body.revision;

  // Remove first item by itemId
  const items = (await read(base + '/one/folders/items?path=' + encodeURIComponent(plPath))).body.items;
  const removed = await read(base + '/one/playlists/' + encodeURIComponent(plPath) + '/items/' + encodeURIComponent(items[0].itemId), {
    method: 'DELETE', headers: hdrs(session, {'if-match': '"' + rev + '"', 'content-type': undefined}),
  });
  assert.equal(removed.status, 200);
  rev = removed.body.revision;

  // Like / unlike
  const liked = await read(base + '/one/me/liked/' + encodeURIComponent(u1), {method: 'PUT', headers: hdrs(session, {'content-type': undefined})});
  assert.equal(liked.status, 200);
  assert.equal(liked.body.liked, true);
  assert.equal((await read(base + '/one/me/liked/' + encodeURIComponent(u1), {method: 'DELETE', headers: hdrs(session, {'content-type': undefined})})).body.liked, false);

  // Delete playlist
  const deleted = await read(base + '/one/playlists/' + encodeURIComponent(plPath), {method: 'DELETE', headers: hdrs(session, {'if-match': '"' + rev + '"', 'content-type': undefined})});
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, true);
});

test('read-only favorited playlist returns 403, and duplicate track over 1000 items returns 409 ambiguous_item', async (t) => {
  const lib = library();
  lib.playlists.push({id: 'fav', title: 'Fav', revision: 'p1.f', trackCount: 0, favorited: true, owned: false});
  lib.playlists.push({id: 'big', title: 'Big', revision: 'p1.b', trackCount: 1005, editable: true, deletable: true, owned: true});
  const bigTracks = Array.from({length: 1005}, (_, i) => ({id: i === 1004 ? 't-dup' : (i === 0 ? 't-dup' : 't-' + i), title: 'S'}));
  lib.tracks.set('big', bigTracks);
  const {base} = await serve(t, lib.provider);
  const session = (await read(base + '/one/session')).body;

  const favPath = ids.folderPath('one', 'amber', 'playlist', 'fav');
  assert.equal((await read(base + '/one/playlists/' + encodeURIComponent(favPath), {
    method: 'PATCH', headers: hdrs(session, {'if-match': '"p1.f"'}), body: JSON.stringify({name: 'Hack'}),
  })).status, 403);

  const bigPath = ids.folderPath('one', 'amber', 'playlist', 'big');
  const firstItem = (await read(base + '/one/folders/items?path=' + encodeURIComponent(bigPath) + '&limit=5&offset=0')).body.items[0];
  const dupDel = await read(base + '/one/playlists/' + encodeURIComponent(bigPath) + '/items/' + encodeURIComponent(firstItem.itemId), {
    method: 'DELETE', headers: hdrs(session, {'if-match': '"p1.b"', 'content-type': undefined}),
  });
  assert.equal(dupDel.status, 409);
  assert.equal(dupDel.body.code, 'ambiguous_item');
});

test('idempotency deduplicates concurrent writes, rejects conflicting payloads, and serializes shared playlists', async (t) => {
  const lib = library();
  let active = 0;
  let peak = 0;
  const origUpdate = lib.provider.updatePlaylist.bind(lib.provider);
  lib.provider.updatePlaylist = async (id, patch) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 25));
    active -= 1;
    return origUpdate(id, patch);
  };
  const writer = createCatalogWriter();
  const loginFlows = createLoginFlowCoordinator();
  const appA = await serve(t, lib.provider, {client: 'djay', writer, loginFlows});
  const appB = await serve(t, lib.provider, {client: 'serato', writer, loginFlows});
  const sA = (await read(appA.base + '/one/session')).body;
  const sB = (await read(appB.base + '/one/session')).body;

  const key = randomUUID();
  const [c1, c2] = await Promise.all([
    read(appA.base + '/one/playlists', {method: 'POST', headers: hdrs(sA, {'idempotency-key': key}), body: JSON.stringify({name: 'Once'})}),
    read(appA.base + '/one/playlists', {method: 'POST', headers: hdrs(sA, {'idempotency-key': key}), body: JSON.stringify({name: 'Once'})}),
  ]);
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 201);
  assert.equal(lib.calls.filter((c) => c === 'create').length, 1);

  const conflict = await read(appA.base + '/one/playlists', {method: 'POST', headers: hdrs(sA, {'idempotency-key': key}), body: JSON.stringify({name: 'Different'})});
  assert.equal(conflict.status, 409);

  // Two apps updating same playlist concurrently -> serialized (peak=1), second sees 409 revision_conflict.
  const plPath = c1.body.playlist.path;
  const rev = c1.body.playlist.revision;
  const [u1, u2] = await Promise.all([
    read(appA.base + '/one/playlists/' + encodeURIComponent(plPath), {method: 'PATCH', headers: hdrs(sA, {'if-match': '"' + rev + '"'}), body: JSON.stringify({name: 'A'})}),
    read(appB.base + '/one/playlists/' + encodeURIComponent(plPath), {method: 'PATCH', headers: hdrs(sB, {'if-match': '"' + rev + '"'}), body: JSON.stringify({name: 'B'})}),
  ]);
  assert.equal(peak, 1);
  assert.deepEqual([u1.status, u2.status].sort(), [200, 409]);
});

test('timeout readback confirms committed create/add and flags partial batch add as 409 outcome_unknown', async (t) => {
  const lib = library();
  const origCreate = lib.provider.createPlaylist.bind(lib.provider);
  lib.provider.createPlaylist = (name) => { origCreate(name); throw Object.assign(new Error('timeout'), {timeout: true}); };
  const {base} = await serve(t, lib.provider);
  const session = (await read(base + '/one/session')).body;

  const created = await read(base + '/one/playlists', {method: 'POST', headers: hdrs(session), body: JSON.stringify({name: 'Recovered'})});
  assert.equal(created.status, 201);

  const plPath = created.body.playlist.path;
  const rev = created.body.playlist.revision;
  const origAdd = lib.provider.addPlaylistTracks.bind(lib.provider);
  lib.provider.addPlaylistTracks = (id, list) => { origAdd(id, [list[0]]); throw Object.assign(new Error('timeout'), {timeout: true}); };
  const partial = await read(base + '/one/playlists/' + encodeURIComponent(plPath) + '/items', {
    method: 'POST', headers: hdrs(session, {'if-match': '"' + rev + '"'}),
    body: JSON.stringify({trackIds: [ids.uniqueId('one', 'amber', 'a'), ids.uniqueId('one', 'amber', 'b')]}),
  });
  assert.equal(partial.status, 409);
  assert.equal(partial.body.code, 'outcome_unknown');
});

test('binding and account revision mismatches and bad Sec-Fetch-Site are rejected', async (t) => {
  const lib = library();
  const {base, state} = await serve(t, lib.provider);
  const session = (await read(base + '/one/session')).body;

  assert.equal((await read(base + '/one/playlists', {method: 'POST', headers: hdrs(session, {'sec-fetch-site': 'cross-site'}), body: JSON.stringify({name: 'X'})})).status, 403);
  state.revision = 2;
  assert.equal((await read(base + '/one/playlists', {method: 'POST', headers: hdrs(session), body: JSON.stringify({name: 'X'})})).status, 409);
  state.revision = 1;
  state.uid = 'user-2';
  assert.equal((await read(base + '/one/playlists', {method: 'POST', headers: hdrs(session), body: JSON.stringify({name: 'X'})})).status, 409);
});
