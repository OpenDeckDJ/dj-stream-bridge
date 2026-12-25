'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {MATCH_THRESHOLD, scoreTrackMatch, extractArtists, buildSearchQuery} = require('./unavailable-policy');

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_RESOLVE = 25;
const UNMATCHED_RETRY_MS = 24 * 3600 * 1000;

function createFeedMatcher({dbPath = null, now = Date.now} = {}) {
  const resolved = dbPath || ':memory:';
  let db = null;
  let stmts = null;

  function ensureDb(createIfMissing = false) {
    if (db) return stmts;
    if (dbPath && !createIfMissing && !fs.existsSync(dbPath)) return null;
    const {DatabaseSync} = require('node:sqlite');
    if (dbPath) fs.mkdirSync(path.dirname(dbPath), {recursive: true, mode: 0o700});
    db = new DatabaseSync(resolved);
    if (dbPath && typeof process.getuid === 'function' && process.getuid() === 0) {
      try {
        const owner = fs.statSync(path.dirname(dbPath));
        fs.chownSync(dbPath, owner.uid, owner.gid);
      } catch {}
    }

    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS feed_matches (
        source_provider TEXT NOT NULL,
        source_raw_id   TEXT NOT NULL,
        target_provider TEXT NOT NULL,
        status          TEXT NOT NULL,
        target_raw_id   TEXT,
        confidence      REAL,
        matched_title   TEXT,
        matched_artist  TEXT,
        matched_album   TEXT,
        matched_cover   TEXT,
        matched_ms      INTEGER,
        updated_at      INTEGER NOT NULL,
        PRIMARY KEY (source_provider, source_raw_id, target_provider)
      )`);

    stmts = {
      qGet: db.prepare(`
        SELECT status, target_raw_id, confidence, matched_title, matched_artist, matched_album, matched_cover, matched_ms, updated_at
        FROM feed_matches
        WHERE source_provider = ? AND source_raw_id = ? AND target_provider = ?
      `),
      qUpsert: db.prepare(`
        INSERT INTO feed_matches (
          source_provider, source_raw_id, target_provider, status,
          target_raw_id, confidence, matched_title, matched_artist, matched_album, matched_cover, matched_ms, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (source_provider, source_raw_id, target_provider) DO UPDATE SET
          status = excluded.status,
          target_raw_id = excluded.target_raw_id,
          confidence = excluded.confidence,
          matched_title = excluded.matched_title,
          matched_artist = excluded.matched_artist,
          matched_album = excluded.matched_album,
          matched_cover = excluded.matched_cover,
          matched_ms = excluded.matched_ms,
          updated_at = excluded.updated_at
      `),
      qClearAll: db.prepare('DELETE FROM feed_matches'),
      qClearSource: db.prepare('DELETE FROM feed_matches WHERE source_provider = ?'),
      qClearPair: db.prepare('DELETE FROM feed_matches WHERE source_provider = ? AND target_provider = ?'),
      qClearOne: db.prepare('DELETE FROM feed_matches WHERE source_provider = ? AND source_raw_id = ? AND target_provider = ?'),
      qStats: db.prepare(`
        SELECT source_provider, target_provider, status, COUNT(*) AS count
        FROM feed_matches
        GROUP BY source_provider, target_provider, status
      `),
    };
    return stmts;
  }

  const inflight = new Map();

  function lookup(sourceProvider, sourceRawId, targetProvider) {
    if (!sourceProvider || !sourceRawId || !targetProvider) return null;
    const s = ensureDb(false);
    if (!s) return null;
    const row = s.qGet.get(String(sourceProvider), String(sourceRawId), String(targetProvider));
    if (!row) return null;
    if (row.status === 'unmatched' && now() - Number(row.updated_at) > UNMATCHED_RETRY_MS) return null;
    return {
      status: row.status,
      targetRawId: row.target_raw_id || null,
      confidence: typeof row.confidence === 'number' ? row.confidence : 0,
      matchedTitle: row.matched_title || '',
      matchedArtist: row.matched_artist || '',
      matchedAlbum: row.matched_album || '',
      matchedCover: row.matched_cover || '',
      matchedMs: Number.isFinite(row.matched_ms) ? row.matched_ms : 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  function persistMatched(sourceProvider, sourceRawId, targetProvider, candidate, confidence) {
    const s = ensureDb(true);
    const artist = extractArtists(candidate).join(', ');
    const album = typeof candidate.album === 'string' ? candidate.album : (candidate.album?.title || '');
    const cover = typeof candidate.album === 'object' && candidate.album?.cover ? candidate.album.cover : (candidate.cover || '');
    const ms = Number.isFinite(candidate.durationMs) ? Math.round(candidate.durationMs) : 0;
    s.qUpsert.run(
      String(sourceProvider), String(sourceRawId), String(targetProvider), 'matched',
      String(candidate.id), confidence, String(candidate.title || ''), artist, album, cover, ms, now(),
    );
  }

  function persistUnmatched(sourceProvider, sourceRawId, targetProvider) {
    const s = ensureDb(true);
    s.qUpsert.run(
      String(sourceProvider), String(sourceRawId), String(targetProvider), 'unmatched',
      null, 0, '', '', '', '', 0, now(),
    );
  }

  function projectMatchedTrack(origTrack, sourceProvider, targetProvider, row, liveCandidate = null) {
    const base = liveCandidate || origTrack;
    const artists = Array.isArray(liveCandidate?.artists) && liveCandidate.artists.length
      ? liveCandidate.artists
      : (Array.isArray(origTrack.artists) && origTrack.artists.length
        ? origTrack.artists
        : (row.matchedArtist ? [{id: '0', name: row.matchedArtist}] : []));
    const origAlbum = origTrack.album && typeof origTrack.album === 'object' ? origTrack.album : {title: typeof origTrack.album === 'string' ? origTrack.album : ''};
    const candAlbum = liveCandidate?.album && typeof liveCandidate.album === 'object' ? liveCandidate.album : null;
    const album = {
      id: candAlbum?.id ?? origAlbum.id ?? '0',
      title: candAlbum?.title || row.matchedAlbum || origAlbum.title || '未知专辑',
      cover: candAlbum?.cover || row.matchedCover || origAlbum.cover || '',
    };
    return {
      ...origTrack,
      id: String(row.targetRawId),
      provider: targetProvider,
      title: origTrack.title || row.matchedTitle || base.title || '',
      artists,
      album,
      durationMs: (Number.isFinite(liveCandidate?.durationMs) && liveCandidate.durationMs > 0)
        ? liveCandidate.durationMs
        : (row.matchedMs > 0 ? row.matchedMs : (origTrack.durationMs || 0)),
      availability: 'full',
      metadataOnly: false,
      _matchedFrom: {
        provider: sourceProvider,
        rawId: String(origTrack.id),
        targetProvider,
        targetRawId: String(row.targetRawId),
        confidence: row.confidence,
      },
    };
  }

  async function resolveTrack(sourceProvider, track, targetProvider, {provider, run, signal, forceRematch = false} = {}) {
    if (!track || track.id == null) return {matched: false, track};
    const sourceRawId = String(track.id);
    if (!forceRematch) {
      const cached = lookup(sourceProvider, sourceRawId, targetProvider);
      if (cached) {
        if (cached.status === 'matched' && cached.targetRawId) {
          return {
            matched: true,
            fromCache: true,
            confidence: cached.confidence,
            track: projectMatchedTrack(track, sourceProvider, targetProvider, cached),
          };
        }
        return {
          matched: false,
          fromCache: true,
          track: {...track, availability: 'unavailable', availabilityReason: 'unavailable', _matchedFrom: {provider: sourceProvider, rawId: sourceRawId, targetProvider, status: 'unmatched'}},
        };
      }
    }

    if (!provider || typeof provider.searchTracks !== 'function') {
      return {matched: false, fromCache: false, track: {...track, availability: 'unavailable'}};
    }

    const jobKey = `${sourceProvider}\0${sourceRawId}\0${targetProvider}`;
    if (inflight.has(jobKey)) return inflight.get(jobKey);

    const exec = typeof run === 'function' ? run : (fn) => fn();
    const job = (async () => {
      const artists = extractArtists(track);
      const query = buildSearchQuery(track) || [track.title || '', artists[0] || ''].filter(Boolean).join(' ').trim();
      if (!query) {
        persistUnmatched(sourceProvider, sourceRawId, targetProvider);
        return {matched: false, fromCache: false, track: {...track, availability: 'unavailable'}};
      }
      let results = [];
      try {
        const res = await exec(() => provider.searchTracks(query, {limit: 20, offset: 0, signal}));
        results = Array.isArray(res?.items) ? res.items : [];
      } catch {
        // 临时网络失败不写入永久 unmatched，允许下次重试。
        return {matched: false, fromCache: false, transientError: true, track: {...track, availability: 'unavailable'}};
      }

      let best = null;
      let bestScore = 0;
      for (const cand of results) {
        if (!cand || cand.id == null) continue;
        if (cand.availability === 'unavailable' || cand.availability === 'preview' || cand.playable === false || cand.trial) continue;
        const score = scoreTrackMatch(track, cand);
        if (score >= MATCH_THRESHOLD && score > bestScore) {
          best = cand;
          bestScore = score;
        }
      }

      if (best) {
        persistMatched(sourceProvider, sourceRawId, targetProvider, best, bestScore);
        const saved = lookup(sourceProvider, sourceRawId, targetProvider);
        return {
          matched: true,
          fromCache: false,
          confidence: bestScore,
          track: projectMatchedTrack(track, sourceProvider, targetProvider, saved, best),
        };
      }

      persistUnmatched(sourceProvider, sourceRawId, targetProvider);
      return {
        matched: false,
        fromCache: false,
        track: {...track, availability: 'unavailable', availabilityReason: 'unavailable', _matchedFrom: {provider: sourceProvider, rawId: sourceRawId, targetProvider, status: 'unmatched'}},
      };
    })();

    inflight.set(jobKey, job);
    try { return await job; }
    finally { inflight.delete(jobKey); }
  }

  async function resolveTrackBatch(sourceProvider, tracks, targetProvider, {
    provider, run, signal, concurrency = DEFAULT_CONCURRENCY, maxResolve = DEFAULT_MAX_RESOLVE, forceRematch = false,
  } = {}) {
    const list = Array.isArray(tracks) ? tracks : [];
    const results = new Array(list.length);
    const pendingIndices = [];

    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (!item || item.id == null) {
        results[i] = item;
        continue;
      }
      if (!forceRematch) {
        const cached = lookup(sourceProvider, String(item.id), targetProvider);
        if (cached) {
          results[i] = cached.status === 'matched' && cached.targetRawId
            ? projectMatchedTrack(item, sourceProvider, targetProvider, cached)
            : {...item, availability: 'unavailable', availabilityReason: 'unavailable', _matchedFrom: {provider: sourceProvider, rawId: String(item.id), targetProvider, status: 'unmatched'}};
          continue;
        }
      }
      if (pendingIndices.length < maxResolve) {
        pendingIndices.push(i);
      } else {
        results[i] = {...item, availability: 'unavailable', availabilityReason: 'unavailable'};
      }
    }

    let cursor = 0;
    const workers = Array.from({length: Math.min(concurrency, pendingIndices.length)}, async () => {
      while (cursor < pendingIndices.length) {
        if (signal?.aborted) return;
        const idx = pendingIndices[cursor++];
        const res = await resolveTrack(sourceProvider, list[idx], targetProvider, {provider, run, signal, forceRematch});
        results[idx] = res.track;
      }
    });
    await Promise.all(workers);

    return results.map((r, i) => r || list[i]);
  }

  function clear({sourceProvider = null, targetProvider = null, sourceRawId = null} = {}) {
    const s = ensureDb(false);
    if (!s) return {deleted: 0};
    if (sourceProvider && sourceRawId && targetProvider) {
      return {deleted: s.qClearOne.run(String(sourceProvider), String(sourceRawId), String(targetProvider)).changes};
    }
    if (sourceProvider && targetProvider) {
      return {deleted: s.qClearPair.run(String(sourceProvider), String(targetProvider)).changes};
    }
    if (sourceProvider) {
      return {deleted: s.qClearSource.run(String(sourceProvider)).changes};
    }
    return {deleted: s.qClearAll.run().changes};
  }

  function stats() {
    const s = ensureDb(false);
    if (!s) return {matched: 0, unmatched: 0, pairs: []};
    const rows = s.qStats.all();
    const byPair = {};
    let matched = 0, unmatched = 0;
    for (const row of rows) {
      const key = `${row.source_provider}->${row.target_provider}`;
      if (!byPair[key]) byPair[key] = {sourceProvider: row.source_provider, targetProvider: row.target_provider, matched: 0, unmatched: 0};
      const n = Number(row.count) || 0;
      if (row.status === 'matched') { byPair[key].matched += n; matched += n; }
      else { byPair[key].unmatched += n; unmatched += n; }
    }
    return {matched, unmatched, pairs: Object.values(byPair)};
  }

  return {
    lookup,
    resolveTrack,
    resolveTrackBatch,
    clear,
    stats,
    close: () => {
      if (!db) return;
      const cur = db;
      db = null;
      stmts = null;
      try { cur.close(); } catch {}
    },
  };
}

module.exports = {createFeedMatcher};
