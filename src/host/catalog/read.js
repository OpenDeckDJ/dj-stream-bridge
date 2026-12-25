'use strict';

const {sendAudio, serveLocalFile} = require('./media');
const {verifiedPlayback} = require('./audio-file');

function catalogURL(req) {
  const authority = '127.0.0.1:' + req.socket.localPort;
  const hasOrigin = Object.hasOwn(req.headers, 'origin');
  if (req.headers.host !== authority || (hasOrigin && req.headers.origin !== 'http://' + authority) ||
      req.headers['sec-fetch-site'] === 'cross-site') return null;
  return new URL(req.url, 'http://' + authority);
}

// 平台能力自述：客户端/集成方先查这里，再决定展示哪些按钮。
function capabilitiesOf(name, provider) {
  const has = method => typeof provider[method] === 'function';
  return {
    provider: name,
    search: {tracks: has('searchTracks'), playlists: has('searchPlaylists')},
    track: has('getTrack'),
    playlist: has('getPlaylist') && has('getPlaylistTracks'),
    userPlaylists: has('getUserPlaylists'),
    likedTracks: has('getLikedTracks'),
    playback: has('resolvePlayback'),
    feeds: has('listFeeds') && has('readFeed'),
    writes: {
      createPlaylist: has('createPlaylist'),
      updatePlaylist: has('updatePlaylist'),
      deletePlaylist: has('deletePlaylist'),
      addTracks: has('addPlaylistTracks'),
      removeTracks: has('removePlaylistTracks'),
    },
  };
}

function decodeCatalogId(segment) {
  try { return decodeURIComponent(segment); }
  catch (error) {
    if (!(error instanceof URIError)) throw error;
    throw Object.assign(new Error('曲库 ID 含无效的 URL 编码'), {status: 400});
  }
}

function pagination(params, route) {
  const limit = Number(params.get('limit') ?? (route.startsWith('/search') ? 25 : 50));
  const offset = Number(params.get('offset') ?? 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) {
    throw Object.assign(new Error('limit 应为 1 至 200 的整数，offset 应为非负整数'), {status: 400});
  }
  return {limit, offset};
}

async function readCatalog({req, res, json, url, route, catalog, provider, resolvePlayback, audioSettings, account, accountContext}) {
  const params = url.searchParams;
  const {limit, offset} = pagination(params, route);
  if (['/search', '/search/tracks', '/search/playlists'].includes(route)) return json(200, await catalog.search(route, params));
  const list = /^\/playlists\/([^/]+)(\/items)?$/.exec(route);
  if (list) {
    const id = decodeCatalogId(list[1]);
    return json(200, list[2] ? await catalog.playlistTracks(id, {limit, offset}) : await catalog.playlist(id));
  }
  const detail = /^\/tracks\/([^/]+)$/.exec(route);
  if (detail) return json(200, await catalog.track(decodeCatalogId(detail[1])));
  if (route === '/me/playlists' || route === '/me/liked') {
    let session;
    if (accountContext) {
      session = accountContext.account || null;
      if (!accountContext.authenticated || session?.uid == null || session.uid === '') {
        return json(401, {error: '未登录', code: 'login_required'});
      }
    } else if (typeof account !== 'function') {
      return json(404, {error: '未知接口'});
    } else {
      session = await account();
      if (session?.uid == null || session.uid === '') return json(401, {error: '未登录', code: 'login_required'});
    }
    const uid = session.uid;
    const page = route === '/me/playlists'
      ? await catalog.userPlaylists(uid, {limit, offset})
      : await catalog.likedTracks(uid, {limit, offset});
    return json(200, page);
  }
  const track = /^\/tracks\/([^/]+)\/(source|audio)$/.exec(route);
  if (track) {
    const id = decodeCatalogId(track[1]);
    if (!provider.resolvePlayback) return json(501, {error: '此平台未提供音源'});
    const source = await resolvePlayback(catalog.resolveTrackId(id), {
      authenticated: Boolean(accountContext?.authenticated),
    });
    return verifiedPlayback(source, audioSettings, (audio, file) => {
      if (track[2] === 'audio') return file ? serveLocalFile(req, res, file, audio.mimeType) : sendAudio(audio, req, res);
      const {url: privateUrl, ...metadata} = audio;
      return json(200, metadata);
    });
  }
  return json(404, {error: '未知接口'});
}

function decimalInteger(text) {
  if (typeof text !== 'string' || !/^(0|[1-9][0-9]*)$/.test(text) || text.length > 16) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function assertQuery(url, allowed) {
  const seen = new Set();
  for (const key of url.searchParams.keys()) {
    if (seen.has(key) || !allowed.includes(key)) {
      throw Object.assign(new Error('查询参数无效'), {status: 400, code: 'invalid_argument'});
    }
    seen.add(key);
  }
}

function assertNoBody(req) {
  const length = req.headers['content-length'];
  if (length !== undefined && length !== '0') {
    throw Object.assign(new Error('该请求不接受正文'), {status: 400, code: 'invalid_argument'});
  }
  if (req.headers['transfer-encoding'] !== undefined) {
    throw Object.assign(new Error('该请求不接受正文'), {status: 400, code: 'invalid_argument'});
  }
}

function pageWindow(params, defaultLimit) {
  const limitText = params.get('limit');
  const offsetText = params.get('offset');
  const limit = limitText == null ? defaultLimit : decimalInteger(limitText);
  const offset = offsetText == null ? 0 : decimalInteger(offsetText);
  if (limit == null || limit < 1 || limit > 200 || offset == null || offset < 0) {
    throw Object.assign(new Error('limit 应为 1 至 200 的整数，offset 应为非负整数'), {status: 400, code: 'invalid_argument'});
  }
  return {limit, offset};
}

module.exports = {
  pagination, catalogURL, capabilitiesOf, decodeCatalogId, readCatalog,
  assertQuery, assertNoBody, pageWindow,
};
