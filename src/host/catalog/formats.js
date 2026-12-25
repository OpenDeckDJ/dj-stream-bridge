'use strict';

const {createSeratoIds} = require('./serato-ids');

function fail(code, message) {
  throw Object.assign(new Error(message), {code});
}

function pagination(limit, offset) {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
    fail('INVALID_ARGUMENT', 'Expected a positive limit and a nonnegative offset');
  }
  return {limit, offset};
}

function mapPage(page, project) {
  return {limit: page.limit, offset: page.offset, totalNumberOfItems: page.total, items: page.items.map(project)};
}

function safeInt31(value, fallback = 0) {
  if (value == null || value === '' || value === 0 || value === '0') return fallback;
  const text = String(value);
  if (/^[1-9]\d{0,9}$/.test(text)) {
    const n = Number(text);
    if (n > 0 && n <= 2147483647) return n;
  }
  let h = 2166136261;
  for (const ch of text) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return (h & 0x7fffffff) || 1;
}

function seratoCover(cover) {
  // 使用全小写 hex（n2_）：部分 DJ 软件会把封面句柄转小写或改写 '-'，hex 仅含 [0-9a-f]，免疫改写。
  return cover ? 'n2_' + Buffer.from(cover, 'utf8').toString('hex') : null;
}

function createProviderCatalog(provider) {
  function call(method, ...args) {
    if (!provider[method]) fail('UNSUPPORTED_CAPABILITY', '此平台未提供 ' + method);
    return provider[method](...args);
  }
  return {
    search(route, params) {
      const query = (params.get('query') || params.get('q') || '').trim();
      const page = {limit: Number(params.get('limit') || 25), offset: Number(params.get('offset') || 0)};
      if (route === '/search/tracks') return call('searchTracks', query, page);
      if (route === '/search/playlists') return call('searchPlaylists', query, page);
      fail('INVALID_ARGUMENT', '请选择 search/tracks 或 search/playlists');
    },
    track: (id) => call('getTrack', id),
    playlist: (id) => call('getPlaylist', id),
    playlistTracks: (id, page) => call('getPlaylistTracks', id, page),
    userPlaylists: (uid, page) => call('getUserPlaylists', uid, page),
    userPlaylistsRaw: (uid, page) => call('getUserPlaylists', uid, page),
    projectPlaylist: (row) => row,
    likedTracks: (uid, page) => call('getLikedTracks', uid, page),
    resolveTrackId: (id) => id,
  };
}

function createCatalog(client, provider, {providerName, chartId, idMapPath} = {}) {
  if (typeof client !== 'string' || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(client)) {
    fail('INVALID_ARGUMENT', 'Unknown catalogue client');
  }
  // djay 用带前缀的字符串 ID；serato 与其他 DJ 软件共用整型 ID 和分页结果。
  const serato = client !== 'djay';
  let idMap;
  const ids = () => (idMap ??= createSeratoIds(idMapPath));

  function checkProvider(record) {
    if (record.provider !== providerName) fail('UPSTREAM_ERROR', 'Unexpected catalogue record provider');
  }

  function scoped(raw) {
    return providerName + ':' + raw;
  }

  function unscoped(value) {
    const key = String(value);
    const prefix = providerName + ':';
    if (key.startsWith(prefix) && key.length > prefix.length) return key.slice(prefix.length);
    fail('NOT_FOUND', 'Unknown provider ID');
  }

  function resolveTrackId(id) {
    return serato ? ids().realId(providerName, id) : unscoped(id);
  }

  function lookupTrackId(id) {
    if (serato) return ids().lookup(id);
    const key = String(id || '');
    const sep = key.indexOf(':');
    if (sep <= 0 || sep >= key.length - 1) return null;
    return {provider: key.slice(0, sep), raw: key.slice(sep + 1)};
  }

  function clientIdFor(targetProvider, raw) {
    const owner = targetProvider || providerName;
    return serato ? ids().clientId(owner, raw) : (owner + ':' + raw);
  }

  function playlistKey(id) {
    if (id === chartId) return chartId;
    if (serato && String(id).startsWith('pl_')) return unscoped(String(id).slice(3));
    return unscoped(id);
  }

  function projectTrackFor(ownerProvider, row) {
    const owner = ownerProvider || providerName;
    const artists = (Array.isArray(row.artists) ? row.artists : []).map((a) => ({id: String(a.id ?? 0), name: a.name}));
    const rawAlbum = row.album && typeof row.album === 'object' ? row.album : {};
    const album = {
      id: serato ? safeInt31(rawAlbum.id, 0) : String(rawAlbum.id || 0),
      title: rawAlbum.title || '未知专辑',
      cover: serato ? (seratoCover(rawAlbum.cover) || 'none') : (rawAlbum.cover || ''),
    };
    const availability = ['full', 'preview', 'unavailable', 'unknown'].includes(row.availability)
      ? row.availability
      : (row.trial ? 'preview' : (row.playable === false ? 'unavailable' : 'unknown'));
    return {
      id: clientIdFor(owner, row.id),
      provider: owner,
      title: row.title,
      duration: Math.round((row.durationMs || 0) / 1000),
      artist: artists[0] || {id: '0', name: serato ? '未知艺人' : '未知'},
      artists, album,
      trackNumber: row.trackNumber || 1,
      volumeNumber: 1,
      availability,
      bpm: typeof row.bpm === 'number' && Number.isFinite(row.bpm) ? row.bpm : null,
      key: Number.isInteger(row.key) && row.key >= 1 && row.key <= 24 ? row.key : null,
      year: Number.isInteger(row.year) && row.year >= 1000 && row.year <= 9999 ? row.year : null,
    };
  }

  function track(row) {
    checkProvider(row);
    const out = projectTrackFor(providerName, row);
    delete out.provider;
    return out;
  }

  function playlistInfo(row, detail = false, uuid) {
    checkProvider(row);
    const creator = row.creator || {};
    const creatorId = creator.id ?? (serato ? 1 : 0);
    const info = {
      uuid: uuid ?? (serato ? 'pl_' : '') + scoped(row.id),
      title: row.title,
      numberOfTracks: row.trackCount ?? 0,
      duration: detail && !serato ? Math.round((row.durationMs || 0) / 1000) : 0,
      description: row.description || '',
      image: serato ? seratoCover(row.cover) : (row.cover || ''),
      creator: {id: serato ? safeInt31(creatorId, 1) : String(creatorId), name: creator.name || providerName},
    };
    if (serato) {
      info.type = 'PLAYLIST';
      info.description = creator.name || providerName;
    }
    for (const key of ['editable', 'deletable', 'owned', 'favorited', 'revision', 'createdAt', 'updatedAt', 'trackUpdatedAt']) {
      if (row[key] !== undefined) info[key] = row[key];
    }
    return info;
  }

  function call(method, ...args) {
    if (typeof provider[method] !== 'function') fail('UNSUPPORTED_CAPABILITY', 'Provider does not support ' + method);
    return provider[method](...args);
  }

  async function search(pathname, params) {
    const query = (params.get('query') || params.get('q') || '').trim();
    const page = pagination(Number(params.get('limit') || 25), Number(params.get('offset') || 0));
    if (!['/search', '/search/tracks', '/search/playlists'].includes(pathname)) fail('NOT_FOUND', 'Unknown search route');
    async function category(name) {
      const isPlaylist = name === 'playlists';
      const method = isPlaylist ? 'searchPlaylists' : 'searchTracks';
      if (!query && typeof provider[method] === 'function') return mapPage({...page, items: [], total: 0}, track);
      return mapPage(await call(method, query, page), isPlaylist ? (row) => playlistInfo(row) : track);
    }
    const types = params.getAll('types').flatMap((v) => v.toLowerCase().split(',')).map((v) => v.trim());
    if (!serato && pathname === '/search' && types.length) {
      const names = ['tracks', 'playlists'].filter((n) => types.includes(n));
      const supported = names.filter((n) => typeof provider[n === 'tracks' ? 'searchTracks' : 'searchPlaylists'] === 'function');
      const unsupportedTypes = names.filter((n) => !supported.includes(n));
      const pages = await Promise.all(supported.map(async (n) => [n, await category(n)]));
      const result = {...Object.fromEntries(pages), query};
      if (unsupportedTypes.length) result.unsupportedTypes = unsupportedTypes;
      return result;
    }
    return {...await category(pathname === '/search/playlists' ? 'playlists' : 'tracks'), query};
  }

  return {
    search,
    async track(id) { return track(await call('getTrack', resolveTrackId(id))); },
    async playlist(id) {
      const row = await call('getPlaylist', playlistKey(id));
      return playlistInfo(row, true, serato && id === chartId ? id : undefined);
    },
    async likedTracks(uid, options = {}) {
      const page = pagination(options.limit == null ? 50 : options.limit, options.offset == null ? 0 : options.offset);
      const query = options.signal ? {...page, signal: options.signal} : page;
      const result = await call('getLikedTracks', uid, query);
      return mapPage(result, (row) => (serato ? {item: track(row), type: 'track', cut: null} : track(row)));
    },
    async playlistTracks(id, options = {}) {
      const page = pagination(options.limit == null ? 50 : options.limit, options.offset == null ? 0 : options.offset);
      const query = options.signal ? {...page, signal: options.signal} : page;
      const result = await call('getPlaylistTracks', playlistKey(id), query);
      return mapPage(result, (row) => (serato ? {item: track(row), type: 'track', cut: null} : {item: track(row), type: 'track'}));
    },
    async userPlaylists(uid, options = {}) {
      const page = pagination(options.limit == null ? 50 : options.limit, options.offset == null ? 0 : options.offset);
      const query = options.signal ? {...page, signal: options.signal} : page;
      const result = await call('getUserPlaylists', uid, query);
      return mapPage(result, (row) => playlistInfo(row));
    },
    async userPlaylistsRaw(uid, options = {}) {
      const page = pagination(options.limit == null ? 50 : options.limit, options.offset == null ? 0 : options.offset);
      const query = options.signal ? {...page, signal: options.signal} : page;
      return call('getUserPlaylists', uid, query);
    },
    projectPlaylist: (row) => playlistInfo(row),
    projectTrackFor,
    clientIdFor,
    lookupTrackId,
    resolveTrackId,
    close() { idMap?.close(); },
  };
}

module.exports = {createCatalog, createProviderCatalog};
