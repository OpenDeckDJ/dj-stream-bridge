'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {spawnSync} = require('node:child_process');
const {resolveFfmpeg} = require('../../src/bridge/gateways/shared');
const {mp3, flac, aac} = require('./fixtures/audio');
const encoder = spawnSync(resolveFfmpeg(), ['-version'], {windowsHide: true}).status === 0;
const {createServices} = require('../../src/bridge/service');
const {createTidalGateway, pruneAudioCache} = require('../../src/bridge/gateways/tidal');
const {createKuvoProxy, issueTidalJwt} = require('../../src/bridge/gateways/kuvo');

function makeTrack(id, extra = {}) {
  return {
    provider: 'amber', id: String(id), title: extra.title || 'Song ' + id,
    artists: [{id: 'a1', name: 'Ada'}],
    album: {id: 'al1', title: 'Alb', cover: 'https://img.example/c.jpg'},
    durationMs: 210000, ...extra,
  };
}

async function startGw(t, {client = 'serato', provider: customProvider, account = {uid: '42', cookie: 'session=ok'}, strictCatalog, log} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-tidal-'));
  const audioDir = path.join(dir, 'audio');
  const audioSrv = http.createServer((req, res) => {
    const buf = req.url === '/song.flac' ? flac : req.url === '/song.m4a' ? aac : mp3(req.url === '/standard' ? 128 : 320);
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': String(buf.length), 'Accept-Ranges': 'bytes'});
    res.end(buf);
  });
  await new Promise((r) => audioSrv.listen(0, '127.0.0.1', r));
  const audioUrl = 'http://127.0.0.1:' + audioSrv.address().port + '/song.mp3';

  const provider = {
    chartPlaylistId: 'chart-1',
    authKind: 'session',
    searchTracks: (_q, p = {limit: 25, offset: 0}) => ({items: [makeTrack('101')], total: 1, ...p}),
    searchPlaylists: (_q, p = {limit: 25, offset: 0}) => ({items: [{provider: 'amber', id: 'pl-9', title: 'Found PL', trackCount: 3, creator: {id: '1', name: 'DJ'}}], total: 1, ...p}),
    getPlaylist: (id) => ({provider: 'amber', id, title: 'PL ' + id, trackCount: 1, owned: true, editable: true, deletable: true, creator: {id: '1', name: 'DJ'}}),
    getPlaylistTracks: (_id, p = {limit: 50, offset: 0}) => ({items: [makeTrack('101')], total: 1, ...p}),
    getTrack: (id) => makeTrack(id),
    getUserPlaylists: (_u, p = {limit: 50, offset: 0}) => ({items: [{provider: 'amber', id: 'pl-1', title: 'My Set', trackCount: 2, owned: true, creator: {id: '1', name: 'DJ'}}], total: 1, ...p}),
    getLikedTracks: (_u, p = {limit: 50, offset: 0}) => ({items: [makeTrack('101')], total: 1, ...p}),
    resolvePlayback: () => ({url: audioUrl, mimeType: 'audio/mpeg', format: 'mp3', bitrate: 320000}),
    ...customProvider,
  };
  const services = createServices(client, {stateDir: path.join(dir, 'state'), providers: {amber: provider}});
  if (account) services.accounts.save(account);
  const handler = createTidalGateway({services, providerName: 'amber', audioDir, strictCatalog, log});
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    await new Promise((r) => { audioSrv.close(r); audioSrv.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  return {base, dir, audioDir, services, provider, audioUrl};
}

async function req(url, init) {
  const res = await fetch(url, {redirect: 'manual', ...init});
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch {}
  return {status: res.status, headers: res.headers, text, body};
}

test('TIDAL search (flat & nested), subscription, player, and Serato/djay/rekordbox shapes', async (t) => {
  const {base} = await startGw(t);
  const flat = await req(base + '/v1/search/tracks?query=house');
  assert.equal(flat.status, 200);
  assert.equal(flat.headers.get('x-dj-music-bridge'), 'amber');
  assert.equal(flat.body.items[0].title, 'Song 101');
  assert.equal(flat.body.items[0].allowStreaming, true);

  // Nested search when types= requested (djay / rekordbox / VirtualDJ)
  const nested = await req(base + '/v1/search?query=house&types=TRACKS,PLAYLISTS');
  assert.equal(nested.status, 200);
  assert.equal(nested.body.tracks.items.length, 1);
  assert.equal(nested.body.playlists.items.length, 1);

  // rekordbox required endpoints: /me, subscription PREMIUM_PLUS + HI_RES, /config, /player/*, /me/library/*
  assert.equal((await req(base + '/v1/me')).status, 200);
  const sub = await req(base + '/v1/users/1/subscription');
  assert.equal(sub.body.subscriptionType, 'PREMIUM_PLUS');
  assert.equal(sub.body.highestSoundQuality, 'HI_RES');
  assert.equal((await req(base + '/v1/config')).body.features.djExtension, true);
  assert.equal((await req(base + '/v1/player/auth/account_key')).body.status, 'VALID');
  assert.equal((await req(base + '/v1/player/database/prepare/status')).body.status, 'READY');
  assert.equal((await req(base + '/v1/me/library/playlists')).body.items.length, 1);
  assert.equal((await req(base + '/v1/users/1/favorites/playlists')).body.items.length, 1);
  assert.equal((await req(base + '/v1/favorites/tracks')).body.items.length, 1);

  // Serato playlist items envelope {item, type, cut} + built-in UUID fallback
  const plItems = await req(base + '/v1/playlists/pl_amber:pl-1/items');
  assert.equal(plItems.body.items[0].type, 'track');
  assert.equal((await req(base + '/v1/playlists/12345678-1234-1234-1234-1234567890ab/items')).status, 200);
});

test('authorize handoff (Serato HTML, djay 302, VirtualDJ loopback 302, rekordbox no-state) and Kuvo SSO JWT', async (t) => {
  const {base} = await startGw(t);
  const serato = await req(base + '/authorize?redirect_uri=seratodjpro://tidal&state=s1', {headers: {Accept: 'text/html', 'User-Agent': 'Mozilla/5.0'}});
  assert.equal(serato.status, 200);
  assert.match(serato.text, /seratodjpro:\/\/tidal\?code=local-auth-code&state=s1/);

  const djay = await req(base + '/authorize?redirect_uri=djay-app://tidal&state=s2', {headers: {'User-Agent': 'djay Pro/6.0'}});
  assert.equal(djay.status, 302);
  assert.match(djay.headers.get('location'), /djay-app:\/\/tidal\?code=local-auth-code&state=s2/);

  const vdj = await req(base + '/authorize?redirect_uri=http://127.0.0.1:43210/cb&state=s3', {headers: {Accept: 'text/html', 'User-Agent': 'Mozilla/5.0'}});
  assert.equal(vdj.status, 302);

  // rekordbox authorize omits state, sends client_unique_key; Kuvo proxy returns SSO JWT with cuk
  const rb = await req(base + '/authorize?redirect_uri=rekordboxdj://tidal&client_unique_key=rb-cuk-9');
  assert.equal(rb.status, 302);
  assert.equal(rb.headers.get('location').includes('state='), false);

  const jwt = issueTidalJwt({cuk: 'rb-cuk-9'});
  const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(payload.cuk, 'rb-cuk-9');

  const kuvo = http.createServer(createKuvoProxy({cukStore: {get: () => 'rb-cuk-9', set() {}}}));
  await new Promise((r) => kuvo.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { kuvo.close(r); kuvo.closeAllConnections?.(); }));
  const sso = await req('http://127.0.0.1:' + kuvo.address().port + '/api/client/v1/ex_access_token/tidal');
  assert.equal(sso.status, 200);
  assert.ok(sso.body.ex_access_token);
});

test('TIDAL uses the measured format and never substitutes a stale file for a denied source', async (t) => {
  const {base, audioDir, provider, audioUrl, services} = await startGw(t);
  const tid = (await req(base + '/v1/search/tracks?query=x')).body.items[0].id;
  const url = base + '/v1/tracks/' + tid + '/playbackinfopostpaywall?audioquality=HIGH';
  const djay = {headers: {'User-Agent': 'djay Pro/6.0'}};
  const serato = {headers: {'User-Agent': 'Serato DJ Pro/5.2'}};
  const manifest = res => JSON.parse(Buffer.from(res.body.manifest, 'base64').toString('utf8'));
  const djayInfo = await req(url, djay);
  assert.equal(manifest(djayInfo).codecs, 'mp3');
  const seratoInfo = await req(url, serato);
  if (encoder) {
    assert.equal(manifest(seratoInfo).codecs, 'mp4a.40.2');
    const audio = await req(base + new URL(manifest(seratoInfo).urls[0]).pathname, serato);
    assert.equal(audio.headers.get('content-type'), 'audio/mp4');
  } else assert.equal(seratoInfo.status, 502);

  // An LC source remains usable even when its extension or the claimed bitrate is wrong.
  services.audioSettings.save({allowLowBitrate: true});
  provider.resolvePlayback = () => ({url: new URL('/song.m4a', audioUrl).href, format: 'mp3', bitrate: 320000});
  const lc = manifest(await req(url, serato));
  assert.equal(lc.codecs, 'mp4a.40.2');
  const stream = base + new URL(lc.urls[0]).pathname;
  assert.deepEqual(Buffer.from(await (await fetch(stream, serato)).arrayBuffer()), aac);
  fs.writeFileSync(path.join(audioDir, tid + '.m4a'), aac);
  fs.writeFileSync(path.join(audioDir, tid + '.m4a.json'), JSON.stringify({provider: 'amber', rawId: '101'}));
  provider.resolvePlayback = () => { throw Object.assign(new Error('rate limited'), {code: 'UPSTREAM_RISK_CONTROL'}); };
  assert.equal((await req(url, serato)).status, 429);
  assert.equal((await req(stream, serato)).status, 429);
  provider.resolvePlayback = () => ({url: audioUrl, trial: {start: 0, end: 2}});
  assert.equal((await req(url, djay)).status, 403);
  assert.equal((await req(stream, djay)).status, 403);

  // pruneAudioCache drops expired & oversized files safely
  const now = Date.now();
  const oldFile = path.join(audioDir, 'old.mp3');
  const keepFile = path.join(audioDir, 'new.mp3');
  fs.writeFileSync(oldFile, Buffer.alloc(5000));
  fs.writeFileSync(keepFile, Buffer.alloc(5000));
  fs.utimesSync(oldFile, (now - 9 * 86400_000) / 1000, (now - 9 * 86400_000) / 1000);
  const pruned = pruneAudioCache(audioDir, {maxBytes: 10000, maxAgeMs: 7 * 86400_000, now});
  assert.ok(pruned.removed >= 1);
  assert.equal(fs.existsSync(oldFile), false);
});

test('TIDAL rechecks the same address after a downgrade, including when switching back to strict quality', async t => {
  let data = mp3(), offers = 0;
  const cdn = http.createServer((_req, res) => res.end(data));
  await new Promise(resolve => cdn.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { cdn.close(resolve); cdn.closeAllConnections(); }));
  const {base, services} = await startGw(t, {provider: {
    resolvePlayback() {
      offers++;
      return {url: 'http://127.0.0.1:' + cdn.address().port + '/same.flac', bitrate: 320000, format: 'flac', mimeType: 'audio/flac'};
    },
  }});
  const tid = (await req(base + '/v1/search/tracks?query=x')).body.items[0].id;
  const url = base + '/v1/tracks/' + tid + '/playbackinfo';
  const options = {headers: {'User-Agent': 'djay Pro'}};
  const load = async (quality, allowLowBitrate, expected) => {
    services.audioSettings.save({quality, allowLowBitrate});
    const response = await req(url, options);
    if (!expected) {
      assert.equal(response.status, 403);
      assert.equal(response.body.code, 'playback_low_bitrate');
      return;
    }
    assert.equal(response.body.audioQuality, expected);
    const manifest = JSON.parse(Buffer.from(response.body.manifest, 'base64').toString());
    assert.equal(manifest.codecs, 'mp3');
    const stream = await fetch(base + new URL(manifest.urls[0]).pathname, options);
    assert.equal(stream.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await stream.arrayBuffer()), data);
  };
  await load('exhigh', false, 'HIGH');
  data = mp3(128);
  await load('exhigh', false, null);
  await load('exhigh', true, 'LOW');
  await load('standard', false, 'LOW');
  await load('exhigh', false, null);
  assert.equal(offers, 5);
  data = Buffer.alloc(8192);
  assert.equal((await req(url, options)).status, 502);
});

test('strictCatalog maps 401/403/429/502 without silence, preserves null total, and logs logout', async (t) => {
  let errCode = null;
  const logFile = path.join(os.tmpdir(), 'dj-tidal-log-' + process.pid + '-' + Date.now() + '.log');
  t.after(() => fs.rmSync(logFile, {force: true}));
  const {base, services} = await startGw(t, {
    strictCatalog: true,
    account: null,
    log: logFile,
    provider: {
      getUserPlaylists: (_u, p = {limit: 50, offset: 0}) => {
        if (errCode) throw Object.assign(new Error('boom'), {code: errCode});
        return {items: [{provider: 'amber', id: 'p1', title: 'Unknown Total', creator: {id: '1', name: 'DJ'}}], total: null, ...p};
      },
      resolvePlayback: () => { throw Object.assign(new Error('denied'), {code: errCode || 'ACCESS_DENIED'}); },
    },
  });

  // Unauthenticated personal routes return 401; chart placeholder stays 200 locally
  assert.equal((await req(base + '/v1/playlists')).status, 401);
  assert.equal((await req(base + '/v1/playlists/chart')).status, 200);

  // Authenticated with null total -> totalNumberOfItems preserved as null
  services.accounts.save({uid: '42', cookie: 'session=ok'});
  const pl = await req(base + '/v1/playlists');
  assert.equal(pl.status, 200);
  assert.equal(pl.body.totalNumberOfItems, null);

  const tid = (await req(base + '/v1/search/tracks?query=x')).body.items[0].id;
  // Upstream errors map to 429 and 403 (invalidating account on ACCESS_DENIED)
  errCode = 'UPSTREAM_RISK_CONTROL';
  assert.equal((await req(base + '/v1/stream/' + tid + '.mp3')).status, 429);
  errCode = 'ACCESS_DENIED';
  assert.equal((await req(base + '/v1/stream/' + tid + '.mp3')).status, 403);

  // Logout is observed and logged without clearing account by default
  const lo = await req(base + '/v1/oauth2/token/revoke', {method: 'POST', headers: {'User-Agent': 'djay Pro/6.0'}});
  assert.equal(lo.status, 200);
  await new Promise((r) => setTimeout(r, 25));
  assert.match(fs.readFileSync(logFile, 'utf8'), /\[logout\] POST \/oauth2\/token\/revoke ua="djay Pro/);
});

test('bridge audioSettings overrides DJ client quality (low request -> lossless FLAC, standard -> 128k allowed)', async (t) => {
  const seenLevels = [];
  const {base, services, audioUrl, provider} = await startGw(t);
  provider.resolvePlayback = (_id, opts) => {
    seenLevels.push({level: opts.level, allowLow: opts.allowLow});
    const name = opts.level === 'lossless' ? '/song.flac' : opts.level === 'standard' ? '/standard' : '/song.mp3';
    return {url: new URL(name, audioUrl).href, mimeType: 'audio/mpeg', format: 'mp3', bitrate: 320000};
  };
  const tid = (await req(base + '/v1/search/tracks?query=x')).body.items[0].id;

  // Default: quality=lossless, ignoreClientQuality=true -> even when djay asks LOW, upstream gets lossless & honest FLAC manifest
  const djayLow = await req(base + '/v1/tracks/' + tid + '/playbackinfopostpaywall?audioquality=LOW', {headers: {'User-Agent': 'djay Pro/6.0'}});
  assert.equal(djayLow.status, 200);
  assert.equal(djayLow.body.audioQuality, 'LOSSLESS');
  assert.equal(JSON.parse(Buffer.from(djayLow.body.manifest, 'base64').toString('utf8')).codecs, 'flac');
  assert.equal(seenLevels.at(-1).level, 'lossless');

  // Switch live to standard -> 128k passes bitrate gate; djay gets LOW+mp3, Serato gets LOW+m4a
  services.audioSettings.save({quality: 'standard'});
  const djayStd = await req(base + '/v1/tracks/' + tid + '/playbackinfopostpaywall?audioquality=HI_RES', {headers: {'User-Agent': 'djay Pro/6.0'}});
  assert.equal(djayStd.status, 200);
  assert.equal(djayStd.body.audioQuality, 'LOW');
  assert.equal(JSON.parse(Buffer.from(djayStd.body.manifest, 'base64').toString('utf8')).codecs, 'mp3');
  assert.deepEqual(seenLevels.at(-1), {level: 'standard', allowLow: true});

  const seratoStd = await req(base + '/v1/tracks/' + tid + '/playbackinfopostpaywall?audioquality=HIGH', {headers: {'User-Agent': 'Serato DJ Pro/5.2'}});
  if (encoder) {
    assert.equal(seratoStd.status, 200);
    assert.equal(seratoStd.body.audioQuality, 'LOW');
    assert.equal(JSON.parse(Buffer.from(seratoStd.body.manifest, 'base64').toString('utf8')).codecs, 'mp4a.40.2');
  } else assert.equal(seratoStd.status, 502);

  // Turning off ignoreClientQuality restores following djay's requested quality
  services.audioSettings.save({quality: 'lossless', ignoreClientQuality: false});
  await req(base + '/v1/tracks/' + tid + '/playbackinfopostpaywall?audioquality=HIGH', {headers: {'User-Agent': 'djay Pro/6.0'}});
  assert.equal(seenLevels.at(-1).level, 'exhigh');
});

test('uncached FLAC relay enforces audio/flac Content-Type, reuses resolved source, and windows liked tracks', async (t) => {
  const flacPayload = flac;
  const cdn = http.createServer((_req, res) => {
    // 模拟上游 CDN 把 FLAC 标成 audio/mpeg 的情况
    res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': flacPayload.length, 'Accept-Ranges': 'bytes'});
    res.end(flacPayload);
  });
  await new Promise((r) => cdn.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { cdn.close(r); cdn.closeAllConnections?.(); }));
  const cdnUrl = 'http://127.0.0.1:' + cdn.address().port + '/track.flac';

  let resolveCalls = 0, likedCalls = 0;
  const likedRows = Array.from({length: 120}, (_, i) => makeTrack('lk' + i, {title: 'Liked ' + i}));
  const {base, services} = await startGw(t, {
    provider: {
      resolvePlayback() {
        resolveCalls += 1;
        return {url: cdnUrl, mimeType: 'audio/flac', format: 'flac', bitrate: 999000, size: flacPayload.length};
      },
      getLikedTracks(_uid, {limit = 50, offset = 0} = {}) {
        likedCalls += 1;
        return {items: likedRows.slice(offset, offset + limit), total: likedRows.length};
      },
    },
  });
  services.accounts.save({uid: '42', cookie: 'session=ok'});

  const tid = (await req(base + '/v1/search/tracks?query=x')).body.items[0].id;
  const info = await req(base + '/v1/tracks/' + tid + '/playbackinfopostpaywall?audioquality=HIGH', {headers: {'User-Agent': 'Serato DJ Pro/5.2'}});
  assert.equal(info.status, 200);
  const manifest = JSON.parse(Buffer.from(info.body.manifest, 'base64').toString('utf8'));
  assert.equal(manifest.mimeType, 'audio/flac');

  const streamPath = new URL(manifest.urls[0]).pathname;
  const stream = await req(base + streamPath, {headers: {'User-Agent': 'Serato DJ Pro/5.2'}});
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get('content-type'), 'audio/flac');
  assert.equal(Number(stream.headers.get('content-length')), flacPayload.length);
  assert.equal(resolveCalls, 1);

  const l1 = await req(base + '/v1/users/1/favorites/tracks?limit=50&offset=0');
  const l2 = await req(base + '/v1/users/1/favorites/tracks?limit=50&offset=50');
  const l3 = await req(base + '/v1/users/1/favorites/tracks?limit=50&offset=100');
  assert.equal(l1.body.items.length, 50);
  assert.equal(l2.body.items.length, 50);
  assert.equal(l3.body.items.length, 20);
  assert.equal(likedCalls, 1);
});

test('editorial UUID playlists map uniquely to curatedPlaylistIds and return 404 beyond available charts', async (t) => {
  // Single chartPlaylistId only -> first editorial UUID returns 200, second returns 404 (no duplicate charts)
  const single = await startGw(t);
  const s1 = await req(single.base + '/v1/playlists/2a943025-3673-4599-b62b-12c9614c0c05');
  const s2 = await req(single.base + '/v1/playlists/8c20978f-74eb-4a27-b28c-3dcda62ef51a');
  assert.equal(s1.status, 200);
  assert.equal(s1.body.uuid, 'pl_amber:chart-1');
  assert.equal(s2.status, 404);

  // Multiple curatedPlaylistIds -> distinct playlists per editorial UUID, extras 404
  const multi = await startGw(t, {provider: {curatedPlaylistIds: ['hot-1', 'edm-2']}});
  const m1 = await req(multi.base + '/v1/playlists/2a943025-3673-4599-b62b-12c9614c0c05');
  const m2 = await req(multi.base + '/v1/playlists/8c20978f-74eb-4a27-b28c-3dcda62ef51a');
  const m3 = await req(multi.base + '/v1/playlists/406948b1-a8d4-493d-9672-90df47580540');
  assert.equal(m1.status, 200);
  assert.equal(m1.body.uuid, 'pl_amber:hot-1');
  assert.equal(m2.status, 200);
  assert.equal(m2.body.uuid, 'pl_amber:edm-2');
  assert.equal(m3.status, 404);
});

test('TIDAL startup shapes (wrapped playlistsAndFavoritePlaylists, favorites/ids, v2 folders, 31-bit IDs) & generic SQLite persistence', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-tidal-gen-'));
  const stateDir = path.join(dir, 'state'), sharedDir = path.join(dir, 'shared');
  let srv1 = null, srv2 = null, s1 = null, s2 = null;
  t.after(async () => {
    if (srv1) await new Promise((r) => { srv1.close(r); srv1.closeAllConnections?.(); });
    if (srv2) await new Promise((r) => { srv2.close(r); srv2.closeAllConnections?.(); });
    s1?.close();
    s2?.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const makeProv = (ids) => ({
    searchTracks: () => ({items: ids.map((id) => makeTrack(id, {album: {id: '3000000000', title: 'Big', cover: 'https://img.example/a.jpg'}})), total: ids.length}),
    searchPlaylists: () => ({items: [{provider: 'amber', id: 'pl-s', title: 'Search PL', trackCount: 1, creator: {id: '3999999999', name: 'BigC'}}], total: 1}),
    getUserPlaylists: () => ({items: [
      {provider: 'amber', id: 'pl-1', title: 'My Set', trackCount: 2, owned: true, creator: {id: '3999999999', name: 'BigC'}},
      {provider: 'amber', id: 'pl-fav', title: 'Saved Set', trackCount: 3, owned: false, favorited: true, creator: {id: '1', name: 'OtherDJ'}},
    ], total: 2}),
    getTrack: (id) => makeTrack(id),
    resolvePlayback: () => { throw Object.assign(new Error('rate limited'), {code: 'UPSTREAM_RISK_CONTROL'}); },
  });

  // 1) generic host persists SQLite track IDs across restarts even when load order flips
  s1 = createServices('generic', {stateDir, sharedDir, providers: {amber: makeProv(['186016', '9001'])}});
  s1.accounts.saveProvider('amber', {uid: '42', cookie: 'session=ok'});
  srv1 = http.createServer(createTidalGateway({services: s1, providerName: 'amber', audioDir: path.join(dir, 'a1')}));
  await new Promise((r) => srv1.listen(0, '127.0.0.1', r));
  const base1 = 'http://127.0.0.1:' + srv1.address().port;
  const firstSearch = await req(base1 + '/v1/search/tracks?query=x');
  const id186 = firstSearch.body.items[0].id;
  assert.ok(firstSearch.body.items[0].album.id > 0 && firstSearch.body.items[0].album.id <= 2147483647);

  // Wrapped playlistsAndFavoritePlaylists (real TIDAL v1 `playlist` wrapper required by djay 6.0.3) + favorites/ids + v2 folders + /search/playlists
  const wrapped = await req(base1 + '/v1/users/1/playlistsAndFavoritePlaylists');
  assert.equal(wrapped.status, 200);
  assert.equal(wrapped.body.items[0].type, 'USER_CREATED');
  assert.equal(wrapped.body.items[0].item, undefined);
  assert.equal(wrapped.body.items[0].playlist.uuid, 'pl_amber:pl-1');
  assert.equal(wrapped.body.items[0].playlist.sharingLevel, 'PUBLIC');
  assert.equal(wrapped.body.items[0].playlist.creator.type, 'USER');
  assert.equal(wrapped.body.items[0].playlist.creator.id, 1);
  assert.equal(wrapped.body.items[1].type, 'USER_FAVORITE');
  assert.equal(wrapped.body.items[1].playlist.uuid, 'pl_amber:pl-fav');
  assert.notEqual(wrapped.body.items[1].playlist.creator.id, 1);

  const favIds = await req(base1 + '/v1/users/1/favorites/ids');
  assert.deepEqual(favIds.body, {TRACK: [], ALBUM: [], ARTIST: [], PLAYLIST: [], VIDEO: [], MIX: []});

  const folders = await req(base1 + '/v2/my-collection/playlists/folders');
  assert.equal(folders.status, 200);
  assert.equal(folders.body.items[0].itemType, 'PLAYLIST');
  assert.equal(folders.body.items[0].data.uuid, 'pl_amber:pl-1');

  // Custom playlistOrder emits monotonic descending timestamps & optional sortable title prefixes for gateways
  s1.playlistOrder.save('amber', {mode: 'original', pinnedIds: ['pl-fav'], moves: [], prefixTitles: true});
  const orderedWrapped = await req(base1 + '/v1/users/1/playlistsAndFavoritePlaylists');
  assert.equal(orderedWrapped.body.items[0].playlist.uuid, 'pl_amber:pl-fav');
  assert.equal(orderedWrapped.body.items[0].playlist.title, '01 · ★ Saved Set');
  assert.equal(orderedWrapped.body.items[1].playlist.title, '02 · My Set');
  assert.ok(Date.parse(orderedWrapped.body.items[0].playlist.created) > Date.parse(orderedWrapped.body.items[1].playlist.created));
  s1.playlistOrder.save('amber', {mode: 'original', pinnedIds: [], moves: [], prefixTitles: false});

  const plSearch = await req(base1 + '/v1/search/playlists?query=s');
  assert.equal(plSearch.body.items[0].uuid, 'pl_amber:pl-s');
  assert.equal(plSearch.body.items[0].creator.type, 'USER');

  await new Promise((r) => { srv1.close(r); srv1.closeAllConnections?.(); });
  srv1 = null;
  s1.close();
  s1 = null;

  // 2) Restart with reversed order -> id186 still maps to 186016, never 9001
  s2 = createServices('generic', {stateDir, sharedDir, providers: {amber: makeProv(['9001', '186016'])}});
  srv2 = http.createServer(createTidalGateway({services: s2, providerName: 'amber', audioDir: path.join(dir, 'a2')}));
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
  const secondSearch = await req('http://127.0.0.1:' + srv2.address().port + '/v1/search/tracks?query=x');
  assert.equal(secondSearch.body.items.find((x) => x.title === 'Song 186016').id, id186);
});

test('TIDAL 透传真实歌单时间戳，offset=0 轻量探测发现新增/改动歌单，且跨进程 syncCatalog 立即失效缓存', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-tidal-sync-'));
  const stateDir = path.join(dir, 'state'), sharedDir = path.join(dir, 'shared');
  const prevProbeEnv = process.env.BRIDGE_PLAYLIST_PROBE_MS;
  process.env.BRIDGE_PLAYLIST_PROBE_MS = '15';
  let srv = null, s1 = null, s2 = null;
  t.after(async () => {
    if (prevProbeEnv === undefined) delete process.env.BRIDGE_PLAYLIST_PROBE_MS;
    else process.env.BRIDGE_PLAYLIST_PROBE_MS = prevProbeEnv;
    if (srv) await new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); });
    s1?.close();
    s2?.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  let playlists = [{
    provider: 'amber', id: 'pl-1', title: 'Set One', trackCount: 1,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-12-20T10:00:00.000Z', trackUpdatedAt: '2026-12-20T10:30:00.000Z',
  }];
  let tracksByPl = {'pl-1': [makeTrack('t1')]};
  let invalidateDetails = [];
  const makeProv = () => ({
    searchTracks: () => ({items: [], total: 0}),
    getUserPlaylists: (_uid, {limit = 100, offset = 0} = {}) => ({items: playlists.slice(offset, offset + limit), total: playlists.length}),
    getPlaylist: (id) => playlists.find((p) => p.id === id),
    getPlaylistTracks: (id) => ({items: tracksByPl[id] || [], total: (tracksByPl[id] || []).length}),
    getTrack: (id) => makeTrack(id),
    invalidateCache: (detail) => invalidateDetails.push(detail || 'all'),
  });

  s1 = createServices('generic', {stateDir, sharedDir, providers: {amber: makeProv()}});
  s1.accounts.saveProvider('amber', {uid: '42', cookie: 'session=ok'});
  s2 = createServices('generic', {stateDir: path.join(dir, 'state2'), sharedDir, providers: {amber: makeProv()}});
  srv = http.createServer(createTidalGateway({services: s1, providerName: 'amber', audioDir: path.join(dir, 'a')}));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;

  // 1) Real timestamps propagate into TIDAL v1 and v2 payloads
  const v1 = await req(base + '/v1/users/1/playlistsAndFavoritePlaylists?limit=50&offset=0');
  assert.equal(v1.status, 200);
  assert.equal(v1.body.items.length, 1);
  assert.equal(v1.body.items[0].playlist.created, '2026-01-01T00:00:00.000+0000');
  assert.equal(v1.body.items[0].playlist.lastUpdated, '2026-12-20T10:30:00.000+0000');
  assert.equal(v1.body.items[0].playlist.lastItemAddedAt, '2026-12-20T10:30:00.000+0000');
  const v2 = await req(base + '/v2/my-collection/playlists/folders');
  assert.equal(v2.body.items[0].lastModifiedAt, '2026-12-20T10:30:00.000Z');
  const trBefore = await req(base + '/v1/playlists/pl_amber:pl-1/tracks?limit=50&offset=0');
  assert.equal(trBefore.body.items.length, 1);

  // 2) Upstream adds a new playlist and appends a track to pl-1; after cooldown, offset=0 triggers head probe
  await new Promise((r) => setTimeout(r, 30));
  playlists = [
    {provider: 'amber', id: 'pl-2', title: 'New Night Set', trackCount: 1, updatedAt: '2026-12-22T02:00:00.000Z'},
    {...playlists[0], trackCount: 2, trackUpdatedAt: '2026-12-22T01:59:00.000Z'},
  ];
  tracksByPl['pl-1'] = [makeTrack('t1'), makeTrack('t2')];
  await req(base + '/v1/users/1/playlists?limit=50&offset=0');
  await new Promise((r) => setTimeout(r, 60));

  const afterProbe = await req(base + '/v1/users/1/playlists?limit=50&offset=0');
  assert.equal(afterProbe.body.items.length, 2);
  assert.equal(afterProbe.body.items[0].title, 'New Night Set');
  const trAfter = await req(base + '/v1/playlists/pl_amber:pl-1/tracks?limit=50&offset=0');
  assert.equal(trAfter.body.items.length, 2);
  assert.ok(invalidateDetails.some((d) => d && d.rawResourceId === 'pl-1'));

  // 3) Cross-process sync signal from s2 invalidates s1 cache immediately without waiting for cooldown
  playlists = [
    ...playlists,
    {provider: 'amber', id: 'pl-3', title: 'Instant Sync Set', trackCount: 0, updatedAt: '2026-12-22T03:00:00.000Z'},
  ];
  await new Promise((r) => setTimeout(r, 520));
  s2.syncCatalog();
  const afterSync = await req(base + '/v1/users/1/playlists?limit=50&offset=0');
  assert.equal(afterSync.body.items.length, 3);
  assert.equal(afterSync.body.items[2].title, 'Instant Sync Set');
});

test('rekordbox 自动为置顶歌单注入 #01 ★ 前缀覆盖字母排序，favorites/playlists 透传真实 created 时间，非 rekordbox 默认保持原标题', async (t) => {
  const {base, services} = await startGw(t, {
    client: 'generic',
    provider: {
      getUserPlaylists: () => ({
        items: [
          {provider: 'amber', id: 'pl-sp1', title: ' 「抓耳hook」Melody rap', trackCount: 2, owned: true, createdAt: '2026-01-01T00:00:00.000Z'},
          {provider: 'amber', id: 'pl-sp2', title: ' 无', trackCount: 1, owned: true, createdAt: '2026-01-01T00:00:00.000Z'},
          {provider: 'amber', id: 'pl-bang', title: '!Trap', trackCount: 2, owned: true, createdAt: '2026-01-01T00:00:00.000Z'},
          {provider: 'amber', id: 'pl-hash', title: '#00 Intro', trackCount: 2, owned: true, createdAt: '2026-01-01T00:00:00.000Z'},
          {provider: 'amber', id: 'pl-a', title: 'Alpha Set', trackCount: 2, owned: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z'},
          {provider: 'amber', id: 'pl-z', title: 'Zulu Fav', trackCount: 5, owned: false, favorited: true, createdAt: '2026-03-15T12:00:00.000Z', updatedAt: '2026-04-01T12:00:00.000Z'},
          {provider: 'amber', id: 'pl-c', title: '中文舞曲', trackCount: 3, owned: true, createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-05T00:00:00.000Z'},
        ],
        total: 7,
      }),
    },
  });

  // Default prefixTitles: false, pin pl-z
  services.playlistOrder.save('amber', {mode: 'original', pinnedIds: ['pl-z'], moves: [], prefixTitles: false});

  // rekordbox gets "#01 ★ " ONLY on pinned playlist, and unpinned titles starting with space/'!'/'"'/'#' never sort ahead of it
  const rbList = await req(base + '/v1/users/1/playlists?limit=50&offset=0', {headers: {'user-agent': 'rekordbox/7.2.14'}});
  assert.equal(rbList.status, 200);
  const rbTitles = rbList.body.items.map((x) => x.title);
  assert.equal(rbList.body.items[0].uuid, 'pl_amber:pl-z');
  assert.equal(rbTitles[0], '#01 ★ Zulu Fav');
  assert.equal(rbTitles[1], '「抓耳hook」Melody rap');
  assert.equal(rbTitles[2], '无');
  assert.equal(rbTitles[3], '！Trap');
  assert.equal(rbTitles[4], '＃00 Intro');
  assert.equal(rbTitles[5], 'Alpha Set');
  assert.equal(rbTitles[6], '中文舞曲');
  // Under strict code-point lexicographic sort (rekordbox juce::String::compare), pinned item is guaranteed #1
  const sortedByCodePoint = [...rbTitles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.equal(sortedByCodePoint[0], '#01 ★ Zulu Fav');
  // rekordbox /favorites/playlists returns empty page to avoid 2x duplicate sync (all playlists already served on /playlists)
  const rbFav = await req(base + '/v1/users/1/favorites/playlists?limit=50&offset=0', {headers: {'user-agent': 'rekordbox/7.2.14'}});
  assert.equal(rbFav.status, 200);
  assert.equal(rbFav.body.items.length, 0);
  assert.equal(rbFav.body.totalNumberOfItems, 0);
  // Non-rekordbox /favorites/playlists still returns full list and wrapper created inherits real playlist created
  const seratoFav = await req(base + '/v1/users/1/favorites/playlists?limit=50&offset=0', {headers: {'user-agent': 'Serato DJ Pro/5.2'}});
  assert.equal(seratoFav.status, 200);
  assert.equal(seratoFav.body.items[0].item.uuid, 'pl_amber:pl-z');
  assert.equal(seratoFav.body.items[0].created, seratoFav.body.items[0].item.created);
  assert.notEqual(seratoFav.body.items[0].created, '2024-01-01T00:00:00.000+0000');

  // djay (non-rekordbox) receives clean untouched original titles in pinned order when prefixTitles is false
  const djayList = await req(base + '/v1/users/1/playlistsAndFavoritePlaylists?limit=50&offset=0', {headers: {'user-agent': 'djay/6.0.3'}});
  assert.equal(djayList.body.items[0].playlist.uuid, 'pl_amber:pl-z');
  assert.equal(djayList.body.items[0].playlist.title, 'Zulu Fav');
  assert.equal(djayList.body.items[1].playlist.title, ' 「抓耳hook」Melody rap');
  assert.equal(djayList.body.items[2].playlist.title, ' 无');

  // When a custom sort mode is configured, rekordbox upgrades automatically to full numeric prefixes ("01 · ★ ", "02 · ")
  services.playlistOrder.save('amber', {mode: 'name_desc', pinnedIds: ['pl-z'], moves: [], prefixTitles: false});
  const rbCustom = await req(base + '/v1/users/1/playlists?limit=50&offset=0', {headers: {'user-agent': 'rekordbox/7.2.14'}});
  assert.equal(rbCustom.body.items[0].title, '01 · ★ Zulu Fav');
  assert.match(rbCustom.body.items[1].title, /^02 · /);
  assert.match(rbCustom.body.items[2].title, /^03 · /);
});

test('TIDAL 无损 FLAC 采用边下边传：playbackinfopostpaywall 验完头部即刻返回，无需等待整首下载完成', async (t) => {
  // 构造一个 256KB 的合法 FLAC（前段复用标准 flac fixture 头部与帧同步，尾部追加平滑负载）
  const tailChunk = Buffer.alloc(32 * 1024, 0x5a);
  const payload = Buffer.concat([flac, tailChunk, tailChunk, tailChunk, tailChunk, tailChunk, tailChunk, tailChunk, tailChunk]);
  let upstreamFinished = false;
  let resolveCalls = 0;

  const slowCdn = http.createServer((_req, res) => {
    res.writeHead(200, {'Content-Type': 'audio/flac', 'Content-Length': String(payload.length), 'Accept-Ranges': 'bytes'});
    // 先立刻发出合法 FLAC 头部 + 首帧同步，再分 8 批慢速推送剩余字节（总耗时 ~320ms）
    res.write(flac);
    let idx = 0;
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); return; }
      if (idx < 8) {
        res.write(tailChunk);
        idx += 1;
      } else {
        clearInterval(timer);
        upstreamFinished = true;
        res.end();
      }
    }, 40);
    timer.unref?.();
  });
  await new Promise((r) => slowCdn.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { slowCdn.close(r); slowCdn.closeAllConnections?.(); }));
  const cdnUrl = 'http://127.0.0.1:' + slowCdn.address().port + '/big.flac';

  const {base, audioDir} = await startGw(t, {
    provider: {
      resolvePlayback: () => {
        resolveCalls += 1;
        return {url: cdnUrl, mimeType: 'audio/flac', format: 'flac', bitrate: 999000, size: payload.length};
      },
    },
  });

  const tid = (await req(base + '/v1/search/tracks?query=x')).body.items[0].id;
  const t0 = Date.now();
  const info = await req(base + '/v1/tracks/' + tid + '/playbackinfopostpaywall?audioquality=LOSSLESS', {
    headers: {'User-Agent': 'rekordbox/7.2.14'},
  });
  const infoMs = Date.now() - t0;
  assert.equal(info.status, 200);
  assert.equal(info.body.audioQuality, 'LOSSLESS');
  assert.equal(upstreamFinished, false, 'playbackinfopostpaywall must return before full slow FLAC download finishes (took ' + infoMs + 'ms)');
  const manifest = JSON.parse(Buffer.from(info.body.manifest, 'base64').toString('utf8'));
  assert.equal(manifest.mimeType, 'audio/flac');

  // 立刻发起流式读取与 HEAD、Range 请求，验证与原始字节逐字节一致且只触发一次上游解析
  const streamPath = new URL(manifest.urls[0]).pathname;
  const head = await fetch(base + streamPath, {method: 'HEAD', headers: {'User-Agent': 'rekordbox/7.2.14'}});
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get('content-length')), payload.length);

  const [fullRes, rangeRes] = await Promise.all([
    fetch(base + streamPath, {headers: {'User-Agent': 'rekordbox/7.2.14'}}),
    fetch(base + streamPath, {headers: {'User-Agent': 'rekordbox/7.2.14', Range: 'bytes=0-63'}}),
  ]);
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers.get('content-type'), 'audio/flac');
  assert.equal(Number(fullRes.headers.get('content-length')), payload.length);
  const fullBytes = Buffer.from(await fullRes.arrayBuffer());
  assert.deepEqual(fullBytes, payload);
  assert.equal(rangeRes.status, 206);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), payload.subarray(0, 64));
  assert.equal(resolveCalls, 1);

  // 下载完成后磁盘缓存应已原子落盘，再次读取走本地磁盘且无需再次 resolvePlayback
  await new Promise((r) => setTimeout(r, 30));
  const flacFiles = fs.readdirSync(audioDir).filter((f) => f.endsWith('.flac'));
  assert.equal(flacFiles.length, 1);
  assert.equal(fs.existsSync(path.join(audioDir, flacFiles[0] + '.json')), true);
  const cachedRes = await fetch(base + streamPath, {headers: {'User-Agent': 'rekordbox/7.2.14'}});
  assert.equal(cachedRes.status, 200);
  assert.deepEqual(Buffer.from(await cachedRes.arrayBuffer()), payload);
  assert.equal(resolveCalls, 1);
});

test('TIDAL 边下边传中途上游断流时不会落盘损坏缓存，且中断客户端流', async (t) => {
  const fullLen = flac.length + 128 * 1024;
  const brokenCdn = http.createServer((_req, res) => {
    res.writeHead(200, {'Content-Type': 'audio/flac', 'Content-Length': String(fullLen), 'Accept-Ranges': 'bytes'});
    res.write(flac);
    setTimeout(() => res.destroy(), 60);
  });
  await new Promise((r) => brokenCdn.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { brokenCdn.close(r); brokenCdn.closeAllConnections?.(); }));
  const cdnUrl = 'http://127.0.0.1:' + brokenCdn.address().port + '/cut.flac';

  const {base, audioDir} = await startGw(t, {
    provider: {
      resolvePlayback: () => ({url: cdnUrl, mimeType: 'audio/flac', format: 'flac', bitrate: 999000, size: fullLen}),
    },
  });
  const tid = (await req(base + '/v1/search/tracks?query=x')).body.items[0].id;
  const info = await req(base + '/v1/tracks/' + tid + '/playbackinfopostpaywall?audioquality=LOSSLESS', {
    headers: {'User-Agent': 'rekordbox/7.2.14'},
  });
  assert.equal(info.status, 200);
  const manifest = JSON.parse(Buffer.from(info.body.manifest, 'base64').toString('utf8'));
  const streamPath = new URL(manifest.urls[0]).pathname;
  await assert.rejects(async () => {
    const r = await fetch(base + streamPath, {headers: {'User-Agent': 'rekordbox/7.2.14'}});
    await r.arrayBuffer();
  });
  await new Promise((r) => setTimeout(r, 80));
  const leftover = fs.readdirSync(audioDir).filter((f) => f.endsWith('.flac') || f.endsWith('.part'));
  assert.deepEqual(leftover, []);
});
