'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {createServices} = require('../../src/bridge/service');
const {flac} = require('./fixtures/audio');
const {
  createEntryHandler, hostAllowed, detectClientFromRequest,
  splitSlotBindings, clientFromExecPath,
} = require('../../src/bridge/gateways/server');

function dummyProvider(tag) {
  return {
    searchTracks: () => ({items: [{id: tag + '-1', title: tag + ' Track', artists: [{name: tag}], durationMs: 120000}], total: 1}),
    getTrack: (id) => ({id, title: tag + ' ' + id, artists: [{name: tag}], durationMs: 120000}),
    getPlaylist: (id) => ({id, title: tag, trackCount: 0}),
    getPlaylistTracks: () => ({items: [], total: 0}),
    resolvePlayback: () => ({url: 'http://127.0.0.1/a', mimeType: 'audio/mpeg', format: 'mp3', bitrate: 320000}),
  };
}

function sendReq(port, {host = 'api.tidal.com', url = '/__version', method = 'GET', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({hostname: '127.0.0.1', port, path: url, method, headers: {Host: host, ...headers}}, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch {}
        resolve({status: res.statusCode, headers: res.headers, text, body: parsed});
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('entry server routes TIDAL/SoundCloud hosts, explicit /p/<provider>/, per-client bindings, and null passthrough', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-entry-'));
  const upstreamHits = [];
  const upstream = http.createServer((req, res) => {
    upstreamHits.push(req.url);
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({proxied: true, url: req.url}));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));

  const upstreamUrl = 'http://127.0.0.1:' + upstream.address().port;
  const services = createServices('serato', {
    stateDir: path.join(dir, 'state'),
    providers: {alpha: dummyProvider('alpha'), beta: dummyProvider('beta')},
  });
  let currentClient = 'rekordbox';
  const handler = createEntryHandler({
    services,
    tidalProvider: 'alpha',
    soundcloudProvider: 'beta',
    tidalBindings: {djay: 'beta', virtualdj: null},
    soundcloudBindings: {serato: 'alpha', virtualdj: null},
    audioDir: path.join(dir, 'audio'),
    resolveClient: () => currentClient,
    tidalUpstream: upstreamUrl,
    soundcloudUpstream: upstreamUrl,
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    await new Promise((r) => { upstream.close(r); upstream.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const port = server.address().port;

  // Host allowlist
  assert.equal(hostAllowed('api.tidal.com'), true);
  assert.equal(hostAllowed('api-partners.soundcloud.com'), true);
  assert.equal(hostAllowed('evil.example.com'), false);
  assert.equal((await sendReq(port, {host: 'evil.example.com'})).status, 421);

  // Per-client bindings: rekordbox -> alpha on TIDAL, beta on SoundCloud
  assert.equal((await sendReq(port, {host: 'api.tidal.com', url: '/__version'})).body.provider, 'alpha');
  assert.equal((await sendReq(port, {host: 'api.soundcloud.com', url: '/__version'})).body.provider, 'beta');

  // djay -> beta on TIDAL
  currentClient = 'djay';
  assert.equal((await sendReq(port, {host: 'api.tidal.com', url: '/__version'})).body.provider, 'beta');

  // virtualdj bound to null -> transparent passthrough on both
  currentClient = 'virtualdj';
  assert.equal((await sendReq(port, {host: 'api.tidal.com', url: '/v1/me'})).body.proxied, true);
  assert.equal((await sendReq(port, {host: 'api.soundcloud.com', url: '/me'})).body.proxied, true);

  // Explicit /p/<provider>/ route pins provider; unknown provider returns 404
  currentClient = 'rekordbox';
  assert.equal((await sendReq(port, {host: 'api-partners.soundcloud.com', url: '/v2/tracks/1/p/unknown/hls.m3u8'})).status, 404);
  assert.equal((await sendReq(port, {host: 'api-partners.soundcloud.com', url: '/media/1/hls?__p=unknown'})).status, 404);
});

test('client detection helpers identify Serato, djay, rekordbox, VirtualDJ and parse slot bindings', () => {
  // Empty UA is Serato only for signed TIDAL/SoundCloud requests, token exchanges, and cover/media paths
  assert.equal(detectClientFromRequest({headers: {host: 'api.tidal.com', 'user-agent': '', authorization: 'Bearer x'}, url: '/v1/me'}), 'serato');
  assert.equal(detectClientFromRequest({headers: {host: 'resources.tidal.com', 'user-agent': ''}, url: '/images/n1_abc/640x640.jpg'}), 'serato');
  assert.equal(detectClientFromRequest({headers: {host: 'secure.soundcloud.com', 'user-agent': ''}, url: '/oauth/token'}), 'serato');
  assert.equal(detectClientFromRequest({headers: {host: 'api.tidal.com', 'user-agent': ''}, url: '/v1/me'}), null);
  assert.equal(detectClientFromRequest({headers: {host: 'login.tidal.com', 'user-agent': 'Mozilla/5.0'}, url: '/authorize?client_id=0HFiQe7aBoPqOzTxVedh8TAX2c84Pmmn'}), 'serato');
  assert.equal(detectClientFromRequest({headers: {host: 'secure.soundcloud.com', 'user-agent': 'Mozilla/5.0'}, url: '/authorize?redirect_uri=seratodjlite://soundcloud'}), 'serato');
  assert.equal(detectClientFromRequest({headers: {'user-agent': 'djay Pro/6.0'}, url: '/v1/me'}), 'djay');
  assert.equal(detectClientFromRequest({headers: {host: 'login.tidal.com', 'user-agent': 'Mozilla/5.0 AppleWebKit/605.1.15'}, url: '/authorize?redirect_uri=djay-mac-2://tidal-oauth-callback&client_id=nnLgaNMrZEK4o7kR'}), 'djay');
  assert.equal(detectClientFromRequest({headers: {host: 'login.tidal.com', 'user-agent': 'Mozilla/5.0'}, url: '/authorize?client_id=nnLgaNMrZEK4o7kR'}), 'djay');
  assert.equal(detectClientFromRequest({headers: {host: 'secure.soundcloud.com', 'user-agent': 'Mozilla/5.0'}, url: '/authorize?client_id=hHcbbIzMmJe9TLOnrY8BAi66H2v3YMsN&redirect_uri=https://auth.mixvibes.com/soundcloud/'}), 'crossdj');
  assert.equal(detectClientFromRequest({headers: {host: 'secure.soundcloud.com', 'user-agent': 'Mozilla/5.0'}, url: '/authorize?state=applicationID%3Dcom.mixvibes.CrossDJiPhone%26applicationFriendlyName%3DCrossDJ'}), 'crossdj');
  assert.equal(detectClientFromRequest({headers: {host: 'api-partners.soundcloud.com', authorization: 'OAuth dj-music-bridge-soundcloud.crossdj'}, url: '/users/me/playlists'}), 'crossdj');
  assert.equal(clientFromExecPath('/Applications/Serato DJ Pro.app/Contents/MacOS/Serato DJ Pro'), 'serato');
  assert.equal(clientFromExecPath('/Applications/CrossDJ.app/Contents/MacOS/CrossDJ'), 'crossdj');
  assert.equal(clientFromExecPath('C:\\Program Files\\Mixvibes\\Cross DJ 4\\Cross DJ 4.exe'), 'crossdj');
  assert.equal(clientFromExecPath('/usr/bin/helper'), null);

  const {discoverEntryModules} = require('../../src/host/entries');
  const reg = discoverEntryModules();
  assert.deepEqual(reg.slotsForClient('crossdj'), ['two']);
  assert.deepEqual(reg.slotsForClient('djay'), ['one', 'two']);
  const crossPlan = reg.networkPlan([{client: 'crossdj', slots: {two: 'netease'}}]);
  assert.deepEqual(crossPlan.interceptDomains, ['api-partners.soundcloud.com', 'api.soundcloud.com', 'secure.soundcloud.com']);

  const split = splitSlotBindings('rekordbox=alpha,djay:soundcloud=beta,virtualdj=null,default:soundcloud=null', {
    defaultTidal: 'alpha', defaultSoundcloud: 'beta',
  });
  assert.equal(split.tidalBindings.rekordbox, 'alpha');
  assert.equal(split.tidalBindings.virtualdj, null);
  assert.equal(split.soundcloudBindings.djay, 'beta');
  assert.equal(split.soundcloudProvider, null);
});

test('deterministic token client binding, self-describing media/cover URLs, and transparent myserato passthrough', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-entry-root-'));

  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/cover.jpg') {
        res.writeHead(200, {'Content-Type': 'image/jpeg'});
        return res.end(Buffer.from('JPEGDATA'));
      }
      if (req.url === '/audio.flac') {
        const buf = flac;
        const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''));
        if (m) {
          const s = Number(m[1]), e = Number(m[2]);
          res.writeHead(206, {'Content-Type': 'audio/flac', 'Content-Range': `bytes ${s}-${e}/${buf.length}`, 'Content-Length': String(e - s + 1)});
          return res.end(buf.subarray(s, e + 1));
        }
        res.writeHead(200, {'Content-Type': 'audio/flac', 'Content-Length': String(buf.length), 'Accept-Ranges': 'bytes'});
        return res.end(buf);
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({proxied: true, host: req.headers.host, url: req.url, body: Buffer.concat(chunks).toString('utf8')}));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = 'http://127.0.0.1:' + upstream.address().port;

  const mkProv = (tag) => ({
    ...dummyProvider(tag),
    searchTracks: () => ({items: [{provider: tag, id: tag + '-1', title: tag + ' Track', artists: [{id: '1', name: tag}], album: {id: '1', title: 'Alb'}, durationMs: 120000}], total: 1}),
    getTrack: (id) => ({provider: tag, id, title: tag + ' ' + id, artists: [{id: '1', name: tag}], album: {id: '1', title: 'Alb'}, durationMs: 120000}),
    getUserPlaylists: () => ({items: [{provider: tag, id: 'pl-' + tag + '-1', title: tag + ' Playlist', trackCount: 5, owned: true, creator: {id: '1', name: 'DJ'}}], total: 1}),
    resolvePlayback: () => ({url: upstreamUrl + '/audio.flac', mimeType: 'audio/flac', format: 'flac', bitrate: 999000}),
  });
  const services = createServices('serato', {
    stateDir: path.join(dir, 'state'),
    providers: {alpha: mkProv('alpha'), beta: mkProv('beta')},
  });
  const liveSnapshot = {
    hasClient: (c) => ['rekordbox', 'djay', 'serato'].includes(c),
    get: (c, slot) => {
      const map = {
        rekordbox: {one: {provider: 'beta'}, two: {provider: 'alpha'}},
        djay: {one: {provider: 'alpha'}, two: {provider: 'beta'}},
        serato: {one: {provider: 'alpha'}, two: {provider: 'alpha'}},
      };
      return map[c] ? (map[c][slot] || null) : null;
    },
  };
  const handler = createEntryHandler({
    services,
    audioDir: path.join(dir, 'audio'),
    // Simulate system proxy (Stash): peer PID unavailable on every request
    resolveClient: () => null,
    bindingStore: {current: () => liveSnapshot},
    tidalUpstream: upstreamUrl,
    soundcloudUpstream: upstreamUrl,
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    await new Promise((r) => { upstream.close(r); upstream.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const port = server.address().port;

  const postReq = (host, url, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: url, method: 'POST',
      headers: {Host: host, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), ...headers},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {}
        resolve({status: res.statusCode, headers: res.headers, text, body: parsed});
      });
    });
    req.on('error', reject);
    req.end(body);
  });

  // 1. myserato.serato.com always transparently proxies upstream (never returns fake local HTML)
  const myserato = await sendReq(port, {host: 'myserato.serato.com', url: '/?app_name=serato_dj_pro', headers: {Accept: 'text/html'}});
  assert.equal(myserato.status, 200);
  assert.equal(myserato.body.proxied, true);
  assert.equal(myserato.body.host, 'myserato.serato.com');

  // 2. TIDAL OAuth code -> token -> API preserves rekordbox identity even behind proxy with empty UA
  const rbAuth = await sendReq(port, {host: 'login.tidal.com', url: '/authorize?redirect_uri=rekordboxdj://tidal', headers: {'user-agent': ''}});
  assert.equal(rbAuth.status, 302);
  assert.match(rbAuth.headers.location, /code=local-auth-code\.rekordbox/);
  const rbTok = await postReq('auth.tidal.com', '/v1/oauth2/token', 'grant_type=authorization_code&code=local-auth-code.rekordbox', {'user-agent': ''});
  assert.equal(rbTok.status, 200);
  assert.equal(rbTok.headers['x-dj-music-bridge'], 'beta');
  const rbApi = await sendReq(port, {host: 'api.tidal.com', url: '/__version', headers: {'user-agent': '', authorization: 'Bearer ' + rbTok.body.access_token}});
  assert.equal(rbApi.body.provider, 'beta');

  // 3. SoundCloud OAuth code -> token -> API preserves djay identity even with empty UA (not misrouted to serato)
  const djScAuth = await sendReq(port, {host: 'secure.soundcloud.com', url: '/authorize?redirect_uri=djay-mac-2://sc&state=s', headers: {'user-agent': 'Mozilla/5.0'}});
  assert.equal(djScAuth.status, 302);
  assert.match(djScAuth.headers.location, /code=dj-music-bridge-soundcloud\.djay/);
  const djScTok = await postReq('secure.soundcloud.com', '/oauth/token', 'grant_type=authorization_code&code=dj-music-bridge-soundcloud.djay', {'user-agent': ''});
  assert.equal(djScTok.status, 200);
  assert.equal(djScTok.body.access_token, 'dj-music-bridge-soundcloud.djay');
  const djScApi = await sendReq(port, {host: 'api.soundcloud.com', url: '/__version', headers: {'user-agent': '', authorization: 'OAuth ' + djScTok.body.access_token}});
  assert.equal(djScApi.body.provider, 'beta');

  // 4. Self-describing bridge covers n2_<hex> (immune to djay lowercasing / hyphen->slash) & legacy n1_<base64url>
  const coverHex = 'n2_' + Buffer.from(upstreamUrl + '/cover.jpg', 'utf8').toString('hex');
  const coverLower = await sendReq(port, {host: 'resources.tidal.com', url: '/images/' + coverHex.toLowerCase() + '/640x640.jpg', headers: {'user-agent': 'AppleCoreMedia/1.0'}});
  assert.equal(coverLower.status, 200);
  assert.equal(coverLower.text, 'JPEGDATA');
  const coverUpper = await sendReq(port, {host: 'resources.tidal.com', url: '/images/' + coverHex.toUpperCase() + '/640x640.jpg', headers: {'user-agent': 'djay Pro/6.0'}});
  assert.equal(coverUpper.status, 200);
  assert.equal(coverUpper.text, 'JPEGDATA');
  const coverToken = 'n1_' + Buffer.from(upstreamUrl + '/cover.jpg').toString('base64url');
  const coverRes = await sendReq(port, {host: 'resources.tidal.com', url: '/images/' + coverToken + '/640x640.jpg', headers: {'user-agent': 'AppleCoreMedia/1.0'}});
  assert.equal(coverRes.status, 200);
  assert.equal(coverRes.text, 'JPEGDATA');

  // 5. Self-describing /stream/p/<provider>/ and /v2/tracks/.../p/<provider>/ work in live mode without UA/auth
  const scStream = await sendReq(port, {host: 'api-partners.soundcloud.com', url: '/v2/tracks/1/p/beta/stream', headers: {'user-agent': 'CoreAudio/1.0', Range: 'bytes=0-3'}});
  assert.equal(scStream.status, 206);
  assert.equal(scStream.text, 'fLaC');
  const rbSearch = await sendReq(port, {host: 'api.tidal.com', url: '/v1/search/tracks?query=x', headers: {'user-agent': '', authorization: 'Bearer ' + rbTok.body.access_token}});
  const tid = rbSearch.body.items[0].id;
  const rbInfo = await sendReq(port, {host: 'api.tidal.com', url: '/v1/tracks/' + tid + '/playbackinfopostpaywall?audioquality=LOSSLESS', headers: {'user-agent': '', authorization: 'Bearer ' + rbTok.body.access_token}});
  const manifest = JSON.parse(Buffer.from(rbInfo.body.manifest, 'base64').toString('utf8'));
  assert.match(manifest.urls[0], /^https:\/\/api\.tidal\.com\/stream\/p\/beta\//);
  const streamPath = new URL(manifest.urls[0]).pathname;
  const tidalStream = await sendReq(port, {host: 'api.tidal.com', url: streamPath, headers: {'user-agent': 'CoreAudio/1.0', Range: 'bytes=0-3'}});
  assert.equal(tidalStream.status, 206);
  assert.equal(tidalStream.text, 'fLaC');

  // 6. SoundCloud (raw shape) and TIDAL (TIDAL shape) sharing one provider & catalogCache never poison each other's uuid/id
  services.accounts.saveProvider('beta', {uid: '888', cookie: 'uid=888; token=ok'});
  const scPl = await sendReq(port, {host: 'api-partners.soundcloud.com', url: '/users/me/playlists?limit=20', headers: {'user-agent': '', authorization: 'OAuth ' + djScTok.body.access_token}});
  assert.equal(scPl.status, 200);
  assert.equal(scPl.body.collection.length, 1);
  const tdPl = await sendReq(port, {host: 'api.tidal.com', url: '/v1/users/1/playlists?limit=20&offset=0', headers: {'user-agent': '', authorization: 'Bearer ' + rbTok.body.access_token}});
  assert.equal(tdPl.status, 200);
  assert.equal(typeof tdPl.body.items[0].uuid, 'string');
  assert.ok(tdPl.body.items[0].uuid.length > 0);
  const tdFavPl = await sendReq(port, {host: 'api.tidal.com', url: '/v1/users/1/favorites/playlists?limit=20&offset=0', headers: {'user-agent': '', authorization: 'Bearer ' + rbTok.body.access_token}});
  assert.equal(tdFavPl.status, 200);
  assert.equal(tdFavPl.body.items.length, 0);
  services.accounts.saveProvider('alpha', {uid: '888', cookie: 'uid=888; token=ok'});
  const srFavPl = await sendReq(port, {host: 'api.tidal.com', url: '/v1/users/1/favorites/playlists?limit=20&offset=0', headers: {'user-agent': 'Serato DJ Pro/5.2'}});
  assert.equal(srFavPl.status, 200);
  assert.equal(typeof srFavPl.body.items[0].item.uuid, 'string');
  assert.ok(srFavPl.body.items[0].item.uuid.length > 0);
});

test('B2B slot account routing: VIP playback delegation, merged multi-account playlists, and dual-slot same-platform isolation', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-b2b-'));

  const calls = {playlists: [], tracks: [], playback: []};
  let services;
  const audio = http.createServer((_req, res) => res.end(flac));
  await new Promise(resolve => audio.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { audio.close(resolve); audio.closeAllConnections(); }));
  const makeB2BProvider = (name) => ({
    name,
    authKind: 'cookie',
    async searchTracks() { return {items: [], total: 0, limit: 20, offset: 0}; },
    async getTrack(id) {
      return {
        provider: name, id: String(id), title: 'Track ' + id,
        artists: [{id: '1', name: 'Artist'}], album: {id: '1', title: 'Alb', cover: ''}, durationMs: 180000,
      };
    },
    async getUserPlaylists(uid) {
      const cookie = services.credentialsFor(name);
      calls.playlists.push({uid, cookie});
      if (uid === '101') {
        return {
          items: [
            {provider: name, id: 'pl-vip-1', title: 'My Techno', trackCount: 2, creator: {id: '101', name: 'VIP'}},
            {provider: name, id: 'pl-shared', title: 'Shared Set', trackCount: 1, creator: {id: '101', name: 'VIP'}},
          ],
          total: 2, limit: 100, offset: 0,
        };
      }
      if (uid === '202') {
        return {
          items: [
            {provider: name, id: 'pl-friend-priv', title: 'Friend Private', trackCount: 1, creator: {id: '202', name: 'Friend'}},
            {provider: name, id: 'pl-shared', title: 'Shared Set', trackCount: 1, creator: {id: '202', name: 'Friend'}},
          ],
          total: 2, limit: 100, offset: 0,
        };
      }
      return {items: [], total: 0, limit: 100, offset: 0};
    },
    async getPlaylistTracks(id) {
      const cookie = services.credentialsFor(name);
      calls.tracks.push({id, cookie});
      if (id === 'pl-friend-priv' && cookie !== 'uin=202; key=friend') {
        throw Object.assign(new Error('private playlist'), {code: 'ACCESS_DENIED'});
      }
      return {
        items: [{provider: name, id: '9001', title: 'B2B Banger', artists: [{id: '1', name: 'DJ'}], album: {id: '1', title: 'Alb', cover: ''}, durationMs: 200000}],
        total: 1, limit: 100, offset: 0,
      };
    },
    async resolvePlayback(id) {
      const cookie = services.credentialsFor(name);
      calls.playback.push({id, cookie});
      return {url: 'http://127.0.0.1:' + audio.address().port + '/vip.flac', format: 'flac', mimeType: 'audio/flac', bitrateKbps: 1411};
    },
  });

  services = createServices('generic', {
    stateDir: path.join(tmp, 'state'),
    sharedDir: path.join(tmp, 'shared'),
    providers: {demo: makeB2BProvider('demo')},
  });
  const vipProf = services.accounts.addProfile('demo', {label: '我的VIP', uid: '101', cookie: 'uin=101; key=vip'}, {activate: true});
  const friendProf = services.accounts.addProfile('demo', {label: '朋友小王', uid: '202', cookie: 'uin=202; key=friend'}, {activate: false});

  // djay slot 1 (TIDAL): Friend library + My VIP playback (VIP 借权)
  // djay slot 2 (SoundCloud): SAME platform (demo), B2B merged [My VIP + Friend] + My VIP playback
  services.slotAccounts.setClient('djay', {
    one: {libraryProfileIds: [friendProf.id], playbackProfileId: vipProf.id, mergeLabel: true},
    two: {libraryProfileIds: [vipProf.id, friendProf.id], playbackProfileId: vipProf.id, mergeLabel: true},
  });

  const handler = createEntryHandler({
    services,
    tidalBindings: {djay: 'demo'},
    soundcloudBindings: {djay: 'demo'},
    audioDir: path.join(tmp, 'audio'),
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    services.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  });
  const port = server.address().port;

  // 1. Slot 1 (TIDAL): gets ONLY friend's playlists using friend's cookie
  const tdPl = await sendReq(port, {host: 'api.tidal.com', url: '/v1/users/1/playlists?limit=50&offset=0', headers: {'user-agent': 'djay Pro/5.2'}});
  assert.equal(tdPl.status, 200);
  assert.deepEqual(tdPl.body.items.map((p) => p.title), ['Friend Private', 'Shared Set']);
  assert.equal(calls.playlists[0].cookie, 'uin=202; key=friend');

  // 2. Slot 1 (TIDAL): open friend's private playlist with friend cookie, then resolve playback using VIP cookie (VIP 借权!)
  const tdItems = await sendReq(port, {host: 'api.tidal.com', url: '/v1/playlists/' + encodeURIComponent(tdPl.body.items[0].uuid) + '/items?limit=10&offset=0', headers: {'user-agent': 'djay Pro/5.2'}});
  assert.equal(tdItems.status, 200);
  const tid = tdItems.body.items[0].item.id;
  const tdInfo = await sendReq(port, {host: 'api.tidal.com', url: '/v1/tracks/' + tid + '/playbackinfopostpaywall?audioquality=LOSSLESS', headers: {'user-agent': 'djay Pro/5.2'}});
  assert.equal(tdInfo.status, 200);
  assert.equal(calls.playback.at(-1).cookie, 'uin=101; key=vip');

  // 3. Slot 2 (SoundCloud, SAME platform 'demo'): B2B merged playlists from BOTH accounts with [label] prefixes & deduped Shared Set!
  const scPl = await sendReq(port, {host: 'api-partners.soundcloud.com', url: '/users/me/playlists?limit=50', headers: {'user-agent': 'djay Pro/5.2'}});
  assert.equal(scPl.status, 200);
  assert.deepEqual(scPl.body.collection.map((p) => p.title), [
    '[我的VIP] My Techno',
    '[我的VIP] Shared Set',
    '[朋友小王] Friend Private',
  ]);

  // 4. Opening Friend's private playlist from merged list automatically uses Friend's cookie!
  const friendPlUrn = scPl.body.collection[2].urn;
  const scTracks = await sendReq(port, {host: 'api-partners.soundcloud.com', url: '/playlists/' + encodeURIComponent(friendPlUrn) + '/tracks?limit=50', headers: {'user-agent': 'djay Pro/5.2'}});
  assert.equal(scTracks.status, 200);
  assert.equal(scTracks.body.collection.length, 1);
  assert.equal(calls.tracks.at(-1).cookie, 'uin=202; key=friend');
});

test('external browser /__login/* QR flow never passes through on TIDAL/SoundCloud (cookie, Referer, slot fallback, handoff)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-entry-login-'));
  const upstreamHits = [];
  const upstream = http.createServer((req, res) => {
    upstreamHits.push(req.headers.host + ' ' + req.url);
    res.writeHead(404, {'Content-Type': 'text/html'});
    res.end('<html>upstream 404</html>');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = 'http://127.0.0.1:' + upstream.address().port;

  const signedIn = {alpha: false, beta: false};
  const mkAuthProvider = (name) => ({
    ...dummyProvider(name),
    createAuth() {
      return {
        hasAccount: () => signedIn[name],
        page: ({next, formAction}) => `<html data-p="${name}" data-next="${next}" data-action="${formAction}">QR</html>`,
        handle(req, res, url) {
          if (url.pathname === '/__login/qr' || url.pathname === '/__login/' + name + '/qr') {
            const payload = JSON.stringify({provider: name, key: 'k-' + name, image: 'data:image/png;base64,QQ=='});
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(payload);
            return true;
          }
          if (url.pathname === '/__login/status') {
            const payload = JSON.stringify({provider: name, status: signedIn[name] ? 'ok' : 'waiting'});
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(payload);
            return true;
          }
          return false;
        },
      };
    },
  });

  const services = createServices('generic', {
    stateDir: path.join(dir, 'state'),
    sharedDir: path.join(dir, 'shared'),
    providers: {alpha: mkAuthProvider('alpha'), beta: mkAuthProvider('beta')},
  });
  const liveSnapshot = {
    hasClient: (c) => c === 'djay',
    get: (c, slot) => (c === 'djay' ? ({one: {provider: 'alpha'}, two: {provider: 'beta'}}[slot] || null) : null),
  };
  const server = http.createServer(createEntryHandler({
    services,
    audioDir: path.join(dir, 'audio'),
    resolveClient: () => null, // external Chrome/Edge on Windows
    bindingStore: {current: () => liveSnapshot},
    tidalUpstream: upstreamUrl,
    soundcloudUpstream: upstreamUrl,
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    await new Promise((r) => { upstream.close(r); upstream.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const port = server.address().port;
  const edgeUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

  // 1. TIDAL /authorize from Windows Edge -> serves alpha QR HTML and sets __dj_bridge_login cookie
  const authTd = await sendReq(port, {
    host: 'login.tidal.com',
    url: '/authorize?redirect_uri=djay-win://tidal-oauth-callback&state=s1',
    headers: {'user-agent': edgeUa, accept: 'text/html'},
  });
  assert.equal(authTd.status, 200);
  assert.match(authTd.text, /data-p="alpha"/);
  const tdCookie = String(authTd.headers['set-cookie'] || '').split(';')[0];
  assert.equal(tdCookie, '__dj_bridge_login=alpha');

  // 2. Subsequent /__login/qr works via cookie, Referer-only, OR bare fallback (zero upstream passthrough)
  const qrByCookie = await sendReq(port, {host: 'login.tidal.com', url: '/__login/qr', headers: {'user-agent': edgeUa, cookie: tdCookie}});
  assert.equal(qrByCookie.status, 200);
  assert.equal(qrByCookie.body.provider, 'alpha');

  const qrByReferer = await sendReq(port, {
    host: 'login.tidal.com', url: '/__login/qr',
    headers: {'user-agent': edgeUa, referer: 'https://login.tidal.com/authorize?redirect_uri=djay-win://tidal-oauth-callback'},
  });
  assert.equal(qrByReferer.status, 200);
  assert.equal(qrByReferer.body.provider, 'alpha');

  const qrBare = await sendReq(port, {host: 'login.tidal.com', url: '/__login/qr', headers: {'user-agent': edgeUa}});
  assert.equal(qrBare.status, 200);
  assert.equal(qrBare.body.provider, 'alpha');

  // 3. SoundCloud /authorize from Windows Edge -> serves beta QR HTML, routes /__login/beta/qr, and returns browser handoffPage once signed in
  const authSc = await sendReq(port, {
    host: 'secure.soundcloud.com',
    url: '/authorize?redirect_uri=djay-win://soundcloud-oauth-callback&state=s2',
    headers: {'user-agent': edgeUa, accept: 'text/html'},
  });
  assert.equal(authSc.status, 200);
  assert.match(authSc.text, /data-p="beta"/);
  const scCookie = String(authSc.headers['set-cookie'] || '').split(';')[0];
  assert.equal(scCookie, '__dj_bridge_login=beta');

  const scQr = await sendReq(port, {host: 'secure.soundcloud.com', url: '/__login/beta/qr?method=wx', headers: {'user-agent': edgeUa, cookie: scCookie}});
  assert.equal(scQr.status, 200);
  assert.equal(scQr.body.provider, 'beta');

  signedIn.beta = true;
  const scDone = await sendReq(port, {
    host: 'secure.soundcloud.com',
    url: '/authorize?redirect_uri=djay-win://soundcloud-oauth-callback&state=s2',
    headers: {'user-agent': edgeUa, accept: 'text/html'},
  });
  assert.equal(scDone.status, 200);
  assert.match(scDone.text, /djay Pro/);
  assert.match(scDone.text, /djay-win:\/\/soundcloud-oauth-callback\?code=dj-music-bridge-soundcloud\.djay&amp;state=s2/);

  // 4. Loopback OAuth with unseen Windows client_id still resolves when slot has a unique provider
  const loopbackAuth = await sendReq(port, {
    host: 'login.tidal.com',
    url: '/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Fcb&client_id=unseen_win_cid',
    headers: {'user-agent': edgeUa, accept: 'text/html'},
  });
  assert.equal(loopbackAuth.status, 200);
  assert.match(loopbackAuth.text, /data-p="alpha"/);

  assert.deepEqual(upstreamHits, []);
});

test('TIDAL and SoundCloud share one raw library snapshot across default slot overrides and prewarm', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-entry-shared-lib-'));
  let upstreamCalls = 0;
  const provider = {
    authKind: 'cookie',
    async getUserPlaylists(_uid, {limit = 100, offset = 0} = {}) {
      upstreamCalls += 1;
      const items = offset === 0 ? [{
        provider: 'alpha', id: 'pl-1', title: 'Shared Set', trackCount: 12,
        cover: 'https://img.example/c.jpg', creator: {id: '100', name: 'DJ'},
        owned: true, favorited: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
      }] : [];
      return {items, total: 1, limit, offset};
    },
  };
  const services = createServices('generic', {
    stateDir: path.join(dir, 'state'),
    sharedDir: path.join(dir, 'shared'),
    providers: {alpha: provider},
  });
  const mainProf = services.accounts.addProfile('alpha', {uid: '100', nick: 'Main', cookie: 'MUSIC_U=main'}, {activate: true});
  const vipProf = services.accounts.addProfile('alpha', {uid: '200', nick: 'VIP', cookie: 'MUSIC_U=vip'}, {activate: false});
  // djay/serato explicitly select the default profile (and djay overrides only playbackProfileId)
  services.slotAccounts.set('djay', 'one', {libraryProfileIds: [mainProf.id], playbackProfileId: vipProf.id, mergeLabel: true});
  services.slotAccounts.set('djay', 'two', {libraryProfileIds: [mainProf.id], playbackProfileId: null, mergeLabel: true});
  services.slotAccounts.set('serato', 'one', {libraryProfileIds: [mainProf.id], playbackProfileId: null, mergeLabel: true});
  services.slotAccounts.set('serato', 'two', {libraryProfileIds: [mainProf.id], playbackProfileId: null, mergeLabel: true});

  const liveSnapshot = {
    hasClient: (c) => ['rekordbox', 'djay', 'serato'].includes(c),
    get: (c, slot) => (['rekordbox', 'djay', 'serato'].includes(c) && (slot === 'one' || slot === 'two') ? {provider: 'alpha'} : null),
  };
  const handler = createEntryHandler({
    services,
    audioDir: path.join(dir, 'audio'),
    bindingStore: {current: () => liveSnapshot},
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const port = server.address().port;

  // 1. Prewarm across 3 clients x 2 slots fetches upstream ONCE
  await handler.prewarmLibraries();
  assert.equal(upstreamCalls, 1);

  // 2. djay TIDAL, djay SoundCloud, serato TIDAL, serato SoundCloud all hit the shared warm snapshot
  const dTidal = await sendReq(port, {host: 'api.tidal.com', url: '/v1/users/1/playlistsAndFavoritePlaylists?limit=50&offset=0', headers: {'user-agent': 'djay/6.0.3'}});
  const dSc = await sendReq(port, {host: 'api-partners.soundcloud.com', url: '/me/playlists?limit=50&offset=0', headers: {'user-agent': 'djay/6.0.3'}});
  const sTidal = await sendReq(port, {host: 'api.tidal.com', url: '/v1/users/1/playlists?limit=50&offset=0', headers: {'user-agent': 'Serato DJ Pro/4.0'}});
  const sSc = await sendReq(port, {host: 'api-partners.soundcloud.com', url: '/me/playlists?limit=50&offset=0', headers: {'user-agent': 'Serato DJ Pro/4.0'}});

  assert.equal(dTidal.status, 200);
  assert.equal(dTidal.body.items[0].playlist.uuid, 'pl_alpha:pl-1');
  assert.equal(dSc.status, 200);
  assert.equal(dSc.body.collection[0].title, 'Shared Set');
  assert.equal(sTidal.status, 200);
  assert.equal(sTidal.body.items[0].uuid, 'pl_alpha:pl-1');
  assert.equal(sSc.status, 200);
  assert.equal(sSc.body.collection[0].title, 'Shared Set');
  assert.equal(upstreamCalls, 1);

  // Playback override on djay:one still keeps its own playback key isolated
  const pol = services.slotAccountPolicy('alpha', {client: 'djay', slot: 'one'});
  assert.equal(pol.policyKey, '');
  assert.equal(pol.playbackProfile.id, vipProf.id);
});

test('SC <-> TIDAL cross-slot writes and external/phone playlist edits sync on first refresh', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-entry-cross-sync-'));
  const prevProbeEnv = process.env.BRIDGE_PLAYLIST_PROBE_MS;
  process.env.BRIDGE_PLAYLIST_PROBE_MS = '15';
  const tracks = {
    t1: {provider: 'alpha', id: 't1', title: 'Track 1', durationMs: 180000, artists: [{id: 'a1', name: 'Art'}], album: {id: 'al1', title: 'Alb', cover: ''}},
    t2: {provider: 'alpha', id: 't2', title: 'Track 2', durationMs: 200000, artists: [{id: 'a1', name: 'Art'}], album: {id: 'al1', title: 'Alb', cover: ''}},
  };
  let playlists = [{
    provider: 'alpha', id: 'pl-1', title: 'Base Set', trackCount: 1, owned: true, favorited: false,
    editable: true, deletable: true, creator: {id: '100', name: 'DJ'}, updatedAt: '2026-12-20T00:00:00.000Z',
  }];
  const plTracks = {'pl-1': ['t1']};
  let seq = 2;
  const provider = {
    authKind: 'cookie',
    getUserPlaylists: (_uid, {limit = 100, offset = 0} = {}) => ({items: playlists.slice(offset, offset + limit), total: playlists.length, limit, offset}),
    getPlaylist: (id) => playlists.find((p) => p.id === id) || null,
    getPlaylistTracks: (id, {limit = 100, offset = 0} = {}) => {
      const ids = plTracks[id] || [];
      return {items: ids.slice(offset, offset + limit).map((tid) => tracks[tid]), total: ids.length, limit, offset};
    },
    getTrack: (id) => tracks[id],
    createPlaylist: (name) => {
      const id = 'pl-' + (seq++);
      const row = {provider: 'alpha', id, title: name, trackCount: 0, owned: true, favorited: false, editable: true, deletable: true, creator: {id: '100', name: 'DJ'}, updatedAt: new Date().toISOString()};
      playlists = [row, ...playlists];
      plTracks[id] = [];
      return row;
    },
    addPlaylistTracks: (id, ids) => {
      plTracks[id] = [...(plTracks[id] || []), ...ids];
      playlists = playlists.map((p) => (p.id === id ? {...p, trackCount: plTracks[id].length, updatedAt: new Date().toISOString()} : p));
      return {added: ids.length, count: plTracks[id].length};
    },
  };
  const sharedDir = path.join(dir, 'shared');
  const services = createServices('generic', {stateDir: path.join(dir, 'state'), sharedDir, providers: {alpha: provider}});
  const peerServices = createServices('generic', {stateDir: path.join(dir, 'state2'), sharedDir, providers: {alpha: provider}});
  services.accounts.saveProvider('alpha', {uid: '100', cookie: 'MUSIC_U=ok'});

  const liveSnapshot = {
    hasClient: (c) => c === 'djay',
    get: (c, slot) => (c === 'djay' && (slot === 'one' || slot === 'two') ? {provider: 'alpha'} : null),
  };
  const server = http.createServer(createEntryHandler({
    services, audioDir: path.join(dir, 'audio'), bindingStore: {current: () => liveSnapshot},
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    if (prevProbeEnv === undefined) delete process.env.BRIDGE_PLAYLIST_PROBE_MS;
    else process.env.BRIDGE_PLAYLIST_PROBE_MS = prevProbeEnv;
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    services.close();
    peerServices.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const port = server.address().port;
  const ua = {'user-agent': 'djay/6.0.3'};

  // Warm both TIDAL and SoundCloud caches (including pl-1 tracks on TIDAL)
  const tdInit = await sendReq(port, {host: 'api.tidal.com', url: '/v1/users/1/playlistsAndFavoritePlaylists?limit=50&offset=0', headers: ua});
  const tdTrBefore = await sendReq(port, {host: 'api.tidal.com', url: '/v1/playlists/pl_alpha:pl-1/items?limit=50&offset=0', headers: ua});
  const scInit = await sendReq(port, {host: 'api-partners.soundcloud.com', url: '/me/playlists?limit=50&offset=0', headers: ua});
  assert.equal(tdInit.body.items.length, 1);
  assert.equal(tdTrBefore.body.items.length, 1);
  const etagBefore = tdTrBefore.headers.etag;
  assert.equal(scInit.body.collection.length, 1);
  // Seed track numeric mapping for t2 so SoundCloud can reference it
  const scT2 = await sendReq(port, {host: 'api-partners.soundcloud.com', url: '/tracks/t2', headers: ua});
  const t2Urn = scT2.body.urn;
  const pl1Urn = scInit.body.collection[0].urn;

  // 1) Create playlist + add track on SoundCloud -> TIDAL immediately sees both without waiting for TTL
  const scCreate = await sendReq(port, {
    method: 'POST', host: 'api-partners.soundcloud.com', url: '/playlists',
    headers: {...ua, 'content-type': 'application/json'}, body: JSON.stringify({playlist: {title: 'From SC'}}),
  });
  assert.equal(scCreate.status, 201);
  const scAdd = await sendReq(port, {
    method: 'POST', host: 'api-partners.soundcloud.com', url: '/playlists/' + encodeURIComponent(pl1Urn) + '/tracks',
    headers: {...ua, 'content-type': 'application/json'}, body: JSON.stringify({track_urns: [t2Urn]}),
  });
  assert.equal(scAdd.status, 200);

  const tdAfterSc = await sendReq(port, {host: 'api.tidal.com', url: '/v1/users/1/playlistsAndFavoritePlaylists?limit=50&offset=0', headers: ua});
  assert.equal(tdAfterSc.body.items.length, 2);
  assert.equal(tdAfterSc.body.items[0].playlist.title, 'From SC');
  const tdTrAfterSc = await sendReq(port, {host: 'api.tidal.com', url: '/v1/playlists/pl_alpha:pl-1/items?limit=50&offset=0', headers: ua});
  assert.equal(tdTrAfterSc.body.items.length, 2);
  assert.notEqual(tdTrAfterSc.headers.etag, etagBefore);

  // Cross-process broadcast triggered on sibling services
  await new Promise((r) => setTimeout(r, 520));
  assert.equal(peerServices.checkExternalSync(), true);

  // 2) Create playlist on TIDAL -> SoundCloud immediately sees it
  const tdCreate = await sendReq(port, {
    method: 'POST', host: 'api.tidal.com', url: '/v1/users/1/playlists',
    headers: {...ua, 'content-type': 'application/json'}, body: JSON.stringify({title: 'From TIDAL'}),
  });
  assert.equal(tdCreate.status, 201);
  const scAfterTd = await sendReq(port, {host: 'api-partners.soundcloud.com', url: '/me/playlists?limit=50&offset=0', headers: ua});
  assert.equal(scAfterTd.body.collection.length, 3);
  assert.equal(scAfterTd.body.collection[0].title, 'From TIDAL');

  // 3) Phone adds a new playlist and renames an existing one -> VERY FIRST refresh returns fresh data immediately
  await new Promise((r) => setTimeout(r, 30));
  playlists = [
    {provider: 'alpha', id: 'pl-phone', title: 'Phone New Set', trackCount: 1, owned: true, favorited: false, creator: {id: '100', name: 'DJ'}, updatedAt: '2026-12-22T05:00:00.000Z'},
    ...playlists.map((p) => (p.id === 'pl-1' ? {...p, title: 'Renamed On Phone'} : p)),
  ];
  const firstRefresh = await sendReq(port, {host: 'api.tidal.com', url: '/v1/users/1/playlistsAndFavoritePlaylists?limit=50&offset=0', headers: ua});
  assert.equal(firstRefresh.body.items.length, 4);
  assert.equal(firstRefresh.body.items[0].playlist.title, 'Phone New Set');
  assert.ok(firstRefresh.body.items.some((x) => x.playlist.title === 'Renamed On Phone'));
});

test('rekordbox Kuvo code2token 返回完整字段，client_unique_key 与多平台绑定下准确识别 rekordbox', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-entry-rb-oauth-'));
  const services = createServices('generic', {
    stateDir: path.join(dir, 'state'),
    providers: {alpha: dummyProvider('alpha'), beta: dummyProvider('beta')},
  });
  services.accounts.saveProvider('alpha', {uid: '10', cookie: 'session=ok'});
  services.accounts.saveProvider('beta', {uid: '20', cookie: 'session=ok'});
  const liveSnapshot = {
    hasClient: (c) => c === 'rekordbox' || c === 'serato',
    get: (c, slot) => {
      if (c === 'rekordbox' && slot === 'one') return {provider: 'alpha'};
      if (c === 'serato' && slot === 'one') return {provider: 'beta'};
      return null;
    },
  };
  const server = http.createServer(createEntryHandler({
    services,
    audioDir: path.join(dir, 'audio'),
    bindingStore: {current: () => liveSnapshot},
    resolveClient: () => null,
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    services.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const port = server.address().port;

  // 1) detectClientFromRequest recognizes client_unique_key even from a generic system browser UA
  assert.equal(detectClientFromRequest({url: '/authorize?client_unique_key=rb-win-1&state=abc', headers: {'user-agent': 'Mozilla/5.0'}}), 'rekordbox');

  // 2) OAuth authorize from system browser with client_unique_key + loopback redirect resolves rekordbox -> alpha (302 redirect, not passthrough)
  const auth = await sendReq(port, {
    host: 'login.tidal.com',
    url: '/authorize?client_unique_key=rb-win-1&redirect_uri=http%3A%2F%2F127.0.0.1%3A49152%2Fcallback&state=st42',
    headers: {'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'},
  });
  assert.equal(auth.status, 302);
  assert.match(auth.headers.location, /code=local-auth-code\.rekordbox/);
  assert.match(auth.headers.location, /state=st42/);

  // 3) Kuvo POST /code2token returns both parse_oauth_response fields and standard OAuth fields
  const kuvo = await sendReq(port, {
    method: 'POST',
    host: 'cloud.kuvo.com',
    url: '/api/client/v1/ex_access_token/tidal/code2token',
    headers: {'user-agent': 'rekordbox/7.2.14', 'content-type': 'application/json'},
    body: JSON.stringify({code: 'dj-music-bridge-tidal'}),
  });
  assert.equal(kuvo.status, 200);
  assert.equal(kuvo.body.result, true);
  assert.equal(kuvo.body.verified, true);
  assert.ok(typeof kuvo.body.ex_access_token === 'string' && kuvo.body.ex_access_token.includes('.'));
  assert.ok(typeof kuvo.body.expire_datetime === 'string' && kuvo.body.expire_datetime.length > 0);
  assert.equal(kuvo.body.access_token, kuvo.body.ex_access_token);
  assert.equal(kuvo.body.token_type, 'Bearer');
  assert.ok(typeof kuvo.body.refresh_token === 'string' && kuvo.body.refresh_token.length > 0);
});
