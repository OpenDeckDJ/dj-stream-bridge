'use strict';

// 示例插件 1：本地音乐文件夹曲库（纯单文件、零外部依赖）
// 用法：把本文件复制到 plugins/local-folder.js，默认扫描 ~/Music（可通过环境变量 DJ_LOCAL_MUSIC_DIR 指定目录）。
// 支持在「板块编排」里挂到任意 DJ 软件的任意板块（如 My Tracks、Trending、精选、VirtualDJ 自定义文件夹），直接播放本地音频文件。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');

const AUDIO_EXT = new Set(['.mp3', '.flac', '.m4a', '.wav', '.aiff', '.aif', '.ogg']);
const SCAN_TTL_MS = 15_000;
const MAX_FILES = 2000;

function musicRoot() {
  const env = String(process.env.DJ_LOCAL_MUSIC_DIR || '').trim();
  return env ? path.resolve(env) : path.join(os.homedir(), 'Music');
}

function stableId(relPath) {
  return 'loc_' + createHash('sha1').update(relPath).digest('hex').slice(0, 16);
}

function parseFilenameMeta(fileName, folderName) {
  const base = path.basename(fileName, path.extname(fileName)).trim();
  const sep = base.indexOf(' - ');
  if (sep > 0) {
    return {
      artist: base.slice(0, sep).trim() || '本地文件',
      title: base.slice(sep + 3).trim() || base,
      album: folderName || '本地目录',
    };
  }
  return {artist: '本地文件', title: base || fileName, album: folderName || '本地目录'};
}

function mimeForExt(ext) {
  return {
    '.mp3': 'audio/mpeg',
    '.flac': 'audio/flac',
    '.m4a': 'audio/mp4',
    '.wav': 'audio/wav',
    '.aiff': 'audio/aiff',
    '.aif': 'audio/aiff',
    '.ogg': 'audio/ogg',
  }[ext] || 'application/octet-stream';
}

function createScanner() {
  let cache = null;
  let scannedAt = 0;

  function scan() {
    if (cache && Date.now() - scannedAt < SCAN_TTL_MS) return cache;
    const root = musicRoot();
    const tracks = [];
    const byId = new Map();
    const folders = new Map();

    function walk(dir, relPrefix = '') {
      if (tracks.length >= MAX_FILES) return;
      let entries;
      try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return; }
      for (const entry of entries) {
        if (tracks.length >= MAX_FILES) break;
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        const rel = relPrefix ? relPrefix + '/' + entry.name : entry.name;
        if (entry.isDirectory()) {
          walk(full, rel);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!AUDIO_EXT.has(ext)) continue;
        const folderKey = relPrefix || '根目录';
        const meta = parseFilenameMeta(entry.name, path.basename(folderKey));
        const id = stableId(rel);
        const track = {
          provider: 'local-folder',
          id,
          title: meta.title,
          artists: [{id: '0', name: meta.artist}],
          album: {id: '0', title: meta.album, cover: ''},
          durationMs: 0,
          availability: 'full',
          _file: full,
          _ext: ext,
        };
        tracks.push(track);
        byId.set(id, track);
        if (!folders.has(folderKey)) folders.set(folderKey, []);
        folders.get(folderKey).push(track);
      }
    }

    if (fs.existsSync(root)) walk(root);
    cache = {root, tracks, byId, folders};
    scannedAt = Date.now();
    return cache;
  }

  return {scan, clear: () => { cache = null; scannedAt = 0; }};
}

module.exports = {
  name: 'local-folder',
  displayName: '本地文件夹曲库',
  version: '1.0.0',
  authKind: 'none',

  createProvider() {
    const scanner = createScanner();
    const stripInternal = ({_file, _ext, ...pub}) => pub;

    return {
      async searchTracks(query, {limit = 25, offset = 0} = {}) {
        const q = String(query || '').trim().toLowerCase();
        const all = scanner.scan().tracks;
        const matched = q
          ? all.filter((t) => t.title.toLowerCase().includes(q) || t.artists[0].name.toLowerCase().includes(q) || t.album.title.toLowerCase().includes(q))
          : all;
        return {items: matched.slice(offset, offset + limit).map(stripInternal), total: matched.length, limit, offset};
      },

      async getTrack(id) {
        const hit = scanner.scan().byId.get(String(id));
        if (!hit) throw Object.assign(new Error('找不到本地曲目'), {code: 'NOT_FOUND', status: 404});
        return stripInternal(hit);
      },

      async resolvePlayback(id) {
        const hit = scanner.scan().byId.get(String(id));
        if (!hit) throw Object.assign(new Error('找不到本地文件'), {code: 'NOT_FOUND', status: 404});
        return {
          localFile: hit._file,
          format: hit._ext.slice(1),
          mimeType: mimeForExt(hit._ext),
          bitrate: null,
        };
      },

      async listFeeds() {
        return [
          {id: 'all', title: '本地全部曲目', kind: 'tracks', group: '本地', auth: 'none', description: '扫描本地音乐目录下的所有音频文件'},
          {id: 'folders', title: '按子目录分箱', kind: 'collections', group: '本地', auth: 'none', description: '每个子文件夹自动映射为一个只读歌单'},
        ];
      },

      async readFeed(feedId, {limit = 50, offset = 0, childId = null, itemId = null} = {}) {
        const targetChild = childId ?? itemId;
        const data = scanner.scan();
        if (feedId === 'all') {
          return {items: data.tracks.slice(offset, offset + limit).map(stripInternal), total: data.tracks.length, limit, offset};
        }
        if (feedId === 'folders') {
          if (targetChild) {
            const list = data.folders.get(String(targetChild)) || [];
            return {items: list.slice(offset, offset + limit).map(stripInternal), total: list.length, limit, offset};
          }
          const cols = [...data.folders.entries()].map(([folderKey, list]) => ({
            id: folderKey,
            title: folderKey,
            trackCount: list.length,
          }));
          return {items: cols.slice(offset, offset + limit), total: cols.length, limit, offset};
        }
        return {items: [], total: 0, limit, offset};
      },

      invalidateCache() {
        scanner.clear();
      },
    };
  },
};
