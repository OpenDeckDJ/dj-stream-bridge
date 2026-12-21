'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {createServices} = require('../../src/bridge/service');
const {createTidalGateway} = require('../../src/bridge/gateways/tidal');
const {createSoundCloudGateway} = require('../../src/bridge/gateways/soundcloud');
const {capabilitiesOf} = require('../../src/host/catalog/read');

function writableLibrary() {
  const creator = {id: '1', name: 'DJ'};
  const playlists = new Map([
    ['p1', {provider: 'amber', id: 'p1', title: 'Owned', trackCount: 2, owned: true, editable: true, deletable: true, revision: 'r1', creator}],
    ['p2', {provider: 'amber', id: 'p2', title: 'Subscribed', trackCount: 1, favorited: true, owned: false, revision: 'r2', creator}],
  ]);
  const tracks = new Map([['p1', [
    {provider: 'amber', id: 't1', title: 'One', artists: [{id: 'a1', name: 'A'}], album: {id: 'al1', title: 'Al'}, durationMs: 120000},
    {provider: 'amber', id: 't2', title: 'Two', artists: [{id: 'a2', name: 'B'}], album: {id: 'al1', title: 'Al'}, durationMs: 120000},
  ]]]);
  const likes = new Map();
  let seq = 10;
  let trackScans = 0;
  const provider = {
    authKind: 'session',
    searchTracks: (_q, p = {limit: 25, offset: 0}) => ({items: [{provider: 'amber', id: 't1', title: 'One', artists: [{id: 'a1', name: 'A'}], album: {id: 'al1', title: 'Al'}, durationMs: 120000}], total: 1, ...p}),
    getTrack: (id) => ({provider: 'amber', id, title: 'Track ' + id, artists: [{id: 'a1', name: 'A'}], album: {id: 'al1', title: 'Al'}, durationMs: 120000}),
    getUserPlaylists: (_u, p = {limit: 50, offset: 0}) => ({
      items: [
        {provider: 'amber', id: 'p1', title: 'Owned Fav Copy', favorited: true, owned: false, trackCount: 2, creator},
        ...playlists.values(),
      ],
      total: playlists.size + 1,
      ...p,
    }),
    getPlaylist: (id) => playlists.get(id) || null,
    getPlaylistTracks: (id, p = {limit: 50, offset: 0}) => {
      trackScans += 1;
      return {items: [...(tracks.get(id) || [])], total: (tracks.get(id) || []).length, ...p};
    },
    createPlaylist(name) {
      if (!name) return {id: ''};
      const id = 'p' + (++seq);
      const row = {provider: 'amber', id, title: name, trackCount: 0, owned: true, editable: true, deletable: true, revision: 'r' + seq, creator};
      playlists.set(id, row);
      tracks.set(id, []);
      return row;
    },
    updatePlaylist(id, {name}) {
      const row = playlists.get(id);
      row.title = name;
      return row;
    },
    deletePlaylist(id) { playlists.delete(id); tracks.delete(id); return {deleted: true}; },
    addPlaylistTracks(id, list) {
      const arr = tracks.get(id) || [];
      for (const tid of list) arr.push({provider: 'amber', id: tid, title: tid, artists: [{id: 'a1', name: 'A'}], album: {id: 'al1', title: 'Al'}, durationMs: 120000});
      tracks.set(id, arr);
      playlists.get(id).trackCount = arr.length;
      return {added: list.length, count: arr.length};
    },
    removePlaylistTracks(id, list) {
      const arr = (tracks.get(id) || []).filter((r) => !list.includes(r.id));
      tracks.set(id, arr);
      playlists.get(id).trackCount = arr.length;
      return {removed: list.length, count: arr.length};
    },
    setTrackLiked(id, liked) { likes.set(id, liked); return {liked}; },
  };
  return {provider, playlists, tracks, likes, trackScans: () => trackScans};
}

async function req(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  return {status: res.status, body: text ? JSON.parse(text) : null};
}

test('TIDAL gateway playlist CRUD, permission 403, unauthenticated 401, and ownership merge without scanning tracks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-gw-write-'));
  const lib = writableLibrary();
  const services = createServices('serato', {stateDir: path.join(dir, 'state'), providers: {amber: lib.provider}});
  const server = http.createServer(createTidalGateway({services, providerName: 'amber', audioDir: path.join(dir, 'a')}));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + server.address().port;

  // Unauthenticated write -> 401
  assert.equal((await req(base + '/v1/users/1/playlists', {method: 'POST', body: JSON.stringify({title: 'NoAuth'})})).status, 401);

  services.accounts.save({uid: '1', cookie: 'session=ok'});

  // Ownership merge deduplicates p1 and never scans playlist contents
  const lists = await req(base + '/v1/playlists');
  assert.equal(lists.status, 200);
  const p1 = lists.body.items.find((r) => String(r.uuid).includes('p1'));
  assert.equal(p1.owned, true);
  assert.equal(p1.favorited, true);
  assert.equal(lib.trackScans(), 0);

  // Subscribed (favorited, non-owned) playlist write -> 403
  assert.equal((await req(base + '/v1/playlists/pl_amber:p2', {method: 'PATCH', body: JSON.stringify({title: 'No'})})).status, 403);

  // Create -> rename -> add track (resolved via client ID) -> remove by position -> delete
  const created = await req(base + '/v1/users/1/playlists', {method: 'POST', body: JSON.stringify({title: 'Live Set'})});
  assert.equal(created.status, 201);
  const id = String(created.body.uuid);
  assert.equal((await req(base + '/v1/playlists/' + id, {method: 'PATCH', body: JSON.stringify({title: 'Renamed'})})).status, 200);
  const track = (await req(base + '/v1/search/tracks?query=x')).body.items[0];
  assert.equal((await req(base + '/v1/playlists/' + id + '/items', {method: 'POST', body: JSON.stringify({trackIds: [track.id]})})).status, 200);
  assert.equal((await req(base + '/v1/playlists/' + id + '/items/0', {method: 'DELETE'})).status, 200);
  assert.equal((await req(base + '/v1/playlists/' + id, {method: 'DELETE'})).status, 200);

  // Track like (path + form body) & favoritePlaylist unsupported 501
  assert.equal((await req(base + '/v1/favorites/tracks/' + track.id, {method: 'POST'})).status, 200);
  assert.equal(lib.likes.get('t1'), true);
  assert.equal((await req(base + '/v1/users/1/favorites/tracks', {
    method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: 'trackIds=' + track.id,
  })).status, 200);
  assert.equal((await req(base + '/v1/favorites/playlists/pl_amber:p1', {method: 'POST'})).status, 501);

  // TIDAL v2 create-playlist via query params + form comma-separated trackIds + multi-index delete
  const v2Pl = await req(base + '/v2/my-collection/playlists/folders/create-playlist?name=V2%20Set', {method: 'POST'});
  assert.equal(v2Pl.status, 200);
  assert.equal(v2Pl.body.itemType, 'PLAYLIST');
  const v2Uuid = v2Pl.body.data.uuid;
  const addCsv = await req(base + '/v1/playlists/' + v2Uuid + '/items', {
    method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: 'trackIds=' + track.id + ',' + track.id,
  });
  assert.equal(addCsv.status, 200);
  const delMulti = await req(base + '/v1/playlists/' + v2Uuid + '/items/0', {method: 'DELETE'});
  assert.equal(delMulti.status, 200);
});

test('SoundCloud gateway playlist CRUD, likes, and malformed upstream write guards', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-sc-write-'));
  const lib = writableLibrary();
  const services = createServices('serato', {stateDir: path.join(dir, 'state'), providers: {amber: lib.provider}});
  services.accounts.save({uid: '1', cookie: 'session=ok'});
  const server = http.createServer(createSoundCloudGateway({services, providerName: 'amber', audioDir: path.join(dir, 'a')}));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + server.address().port;

  // Empty create returning empty id -> 502
  assert.equal((await req(base + '/v2/playlists', {method: 'POST', body: JSON.stringify({title: ''})})).status, 502);

  const created = await req(base + '/v2/playlists', {method: 'POST', body: JSON.stringify({title: 'SC Set'})});
  assert.equal(created.status, 201);
  assert.equal(created.body.kind, 'playlist');
  assert.match(created.body.urn, /^soundcloud:playlists:\d+$/);
  const trackNum = (await req(base + '/v2/search/tracks?q=x')).body.collection[0].id;
  assert.equal((await req(base + '/v2/playlists/' + created.body.id + '/tracks', {method: 'POST', body: JSON.stringify({track_ids: [trackNum]})})).status, 200);
  assert.equal((await req(base + '/v2/playlists/' + created.body.id + '/tracks/' + trackNum, {method: 'DELETE'})).status, 200);
  assert.equal((await req(base + '/v2/likes/tracks/' + trackNum, {method: 'PUT'})).status, 200);

  // djay Pro nested SoundCloud CRUD: POST {playlist: {title, tracks}} + PUT {playlist: {title, tracks}} diff sync
  const nested = await req(base + '/playlists', {
    method: 'POST',
    body: JSON.stringify({playlist: {title: 'djay Set', tracks: [{urn: 'soundcloud:tracks:' + trackNum}]}}),
  });
  assert.equal(nested.status, 201);
  assert.equal(nested.body.tracks.length, 1);
  const updated = await req(base + '/playlists/' + nested.body.urn, {
    method: 'PUT',
    body: JSON.stringify({playlist: {title: 'djay Set Renamed', tracks: []}}),
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.title, 'djay Set Renamed');
  assert.equal(updated.body.tracks.length, 0);

  assert.equal((await req(base + '/v2/playlists/' + created.body.id, {method: 'DELETE'})).status, 200);
  assert.equal((await req(base + '/v2/playlists/' + nested.body.id, {method: 'DELETE'})).status, 200);

  // djay Pro SoundCloud fixes:
  // 1) Newly created playlist matches /me user.id & user.urn, supports form-encoded playlist[title], includes uri/tracks_uri,
  //    and OMITS `tracks` key so djay's ARCSoundCloudResponseSerializer parses the created playlist instead of treating tracks:[] as empty page
  const me = await req(base + '/me');
  assert.equal(me.status, 200);
  const formCreated = await req(base + '/playlists', {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'djayPro/6.0.3'},
    body: 'playlist%5Btitle%5D=djay%20Form%20Set&playlist%5Bsharing%5D=private',
  });
  assert.equal(formCreated.status, 201);
  assert.equal(formCreated.body.title, 'djay Form Set');
  assert.equal(formCreated.body.sharing, 'private');
  assert.equal(formCreated.body.public, false);
  assert.equal(formCreated.body.user.id, me.body.id);
  assert.equal(formCreated.body.user.urn, me.body.urn);
  assert.equal(formCreated.body.user_id, me.body.id);
  assert.equal('tracks' in formCreated.body, false);
  assert.match(formCreated.body.tracks_uri, /\/playlists\/soundcloud:playlists:\d+\/tracks$/);

  // 2) Adding tracks via path segment POST /playlists/:urn/tracks/:trackUrn (empty body), {track_urns}, AND djay PUT /playlists/:urn {track_urns}
  const addByPath = await req(base + '/playlists/' + formCreated.body.urn + '/tracks/soundcloud:tracks:' + trackNum, {method: 'POST'});
  assert.equal(addByPath.status, 200);
  assert.equal(addByPath.body.tracks.length, 1);

  const addByUrns = await req(base + '/playlists/' + formCreated.body.urn + '/tracks', {
    method: 'POST',
    body: JSON.stringify({track_urns: ['soundcloud:tracks:' + trackNum]}),
  });
  assert.equal(addByUrns.status, 200);
  assert.equal(addByUrns.body.tracks.length, 2);

  // 3) Removing track via DELETE /playlists/:urn/tracks AND djay PUT /playlists/:urn {track_urns: []}
  const delByBody = await req(base + '/playlists/' + formCreated.body.urn + '/tracks', {
    method: 'DELETE',
    body: JSON.stringify({track_urns: ['soundcloud:tracks:' + trackNum]}),
  });
  assert.equal(delByBody.status, 200);
  assert.equal(delByBody.body.tracks.length, 0);

  const putTrackUrnsAdd = await req(base + '/playlists/' + formCreated.body.urn, {
    method: 'PUT',
    headers: {'User-Agent': 'djayPro/6.0.3'},
    body: JSON.stringify({track_urns: ['soundcloud:tracks:' + trackNum]}),
  });
  assert.equal(putTrackUrnsAdd.status, 200);
  assert.equal(putTrackUrnsAdd.body.tracks.length, 1);

  const putTrackUrnsClear = await req(base + '/playlists/' + formCreated.body.urn, {
    method: 'PUT',
    headers: {'User-Agent': 'djayPro/6.0.3'},
    body: JSON.stringify({track_urns: []}),
  });
  assert.equal(putTrackUrnsClear.status, 200);
  assert.equal(putTrackUrnsClear.body.tracks.length, 0);

  // 4) Playlist order store reorders SoundCloud /me/playlists with monotonic timestamps,
  //    and reverses order for Serato (which displays SoundCloud playlists in reverse/LIFO order)
  services.playlistOrder.save('amber', {mode: 'original', pinnedIds: ['p2'], moves: []});
  const orderedPl = await req(base + '/me/playlists?limit=50&offset=0', {headers: {'User-Agent': 'djayPro/6.0.3'}});
  assert.equal(orderedPl.status, 200);
  assert.equal(orderedPl.body.collection[0].title, 'Subscribed');
  assert.ok(Date.parse(orderedPl.body.collection[0].created_at) > Date.parse(orderedPl.body.collection[1].created_at));

  const seratoPl = await req(base + '/me/playlists?limit=50&offset=0', {headers: {'User-Agent': 'Serato DJ Pro'}});
  assert.equal(seratoPl.status, 200);
  assert.equal(seratoPl.body.collection.at(-1).title, 'Subscribed');
});

test('capabilitiesOf accurately reports write methods', () => {
  const caps = capabilitiesOf('amber', {searchTracks() {}, createPlaylist() {}, deletePlaylist() {}});
  assert.equal(caps.writes.createPlaylist, true);
  assert.equal(caps.writes.deletePlaylist, true);
  assert.equal(caps.writes.addTracks, false);
});
