'use strict';

const fs = require('node:fs');
const path = require('node:path');

const RANGE_START = 2000000000;
const MAX_ID = 2147483647;

function createSeratoIds(idMapPath) {
  const dbPath = idMapPath ? idMapPath + '.catalog.sqlite' : ':memory:';
  if (idMapPath) fs.mkdirSync(path.dirname(idMapPath), {recursive: true});
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  if (idMapPath && typeof process.getuid === 'function' && process.getuid() === 0) {
    try {
      const owner = fs.statSync(path.dirname(dbPath));
      fs.chownSync(dbPath, owner.uid, owner.gid);
    } catch {}
  }
  db.exec(`PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS track_ids (
      client INTEGER PRIMARY KEY, provider TEXT NOT NULL, raw TEXT NOT NULL,
      UNIQUE (provider, raw)
    )`);
  const bySource = db.prepare('SELECT client FROM track_ids WHERE provider = ? AND raw = ?');
  const byNumber = db.prepare('SELECT provider, raw FROM track_ids WHERE client = ?');
  const highest = db.prepare('SELECT MAX(client) AS id FROM track_ids WHERE client >= ?');
  const claim = db.prepare('INSERT OR IGNORE INTO track_ids VALUES (?, ?, ?)');

  function clientId(provider, raw) {
    raw = String(raw);
    if (!raw) throw new TypeError('Invalid provider track ID');
    const known = bySource.get(provider, raw);
    if (known) return known.client;
    const previous = highest.get(RANGE_START).id;
    let candidate = previous == null || previous === MAX_ID ? RANGE_START : previous + 1;
    const first = candidate;
    do {
      if (claim.run(candidate, provider, raw).changes) return candidate;
      const concurrent = bySource.get(provider, raw);
      if (concurrent) return concurrent.client;
      candidate = candidate === MAX_ID ? RANGE_START : candidate + 1;
    } while (candidate !== first);
    throw new RangeError('No free Serato track IDs');
  }

  function realId(provider, value) {
    const id = String(value);
    if (!/^-?\d+$/.test(id)) throw Object.assign(new Error('Invalid Serato track ID'), {code: 'INVALID_ARGUMENT'});
    const match = byNumber.get(Number(id));
    if (match) {
      if (match.provider === provider) return match.raw;
      throw Object.assign(new Error('Track belongs to another provider'), {code: 'NOT_FOUND'});
    }
    throw Object.assign(new Error('Unknown Serato track ID'), {code: 'NOT_FOUND'});
  }

  function lookup(value) {
    const id = String(value);
    if (!/^-?\d+$/.test(id)) return null;
    const match = byNumber.get(Number(id));
    return match ? {provider: match.provider, raw: match.raw} : null;
  }

  return {clientId, realId, lookup, close: () => db.close()};
}

module.exports = {createSeratoIds};
