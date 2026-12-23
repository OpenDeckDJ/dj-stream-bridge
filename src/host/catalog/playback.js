'use strict';

const {randomBytes} = require('node:crypto');
const fs = require('node:fs');

const IDLE_MS = 30 * 60 * 1000;

function createPlaybackTable({idleMs = IDLE_MS, now = Date.now} = {}) {
  const items = new Map();

  function arm(record) {
    if (record.timer) clearTimeout(record.timer);
    record.timer = null;
    if (record.activeReaders > 0) return;
    const wait = Math.max(0, idleMs - (now() - record.lastAccessAt));
    record.timer = setTimeout(() => {
      record.timer = null;
      if (!items.has(record.id) || record.activeReaders > 0) return;
      if (now() - record.lastAccessAt >= idleMs) {
        items.delete(record.id);
        try { record.live?.abort?.(); } catch {}
        if (record.audioFile) fs.rmSync(record.audioFile, {force: true});
        return;
      }
      arm(record);
    }, wait);
    if (typeof record.timer.unref === 'function') record.timer.unref();
  }

  function create({client, slot, bindingId, rawTrackId, source, audioFile, live = null, providerName = null, accountRevision = null}) {
    let id;
    do { id = randomBytes(18).toString('base64url'); }
    while (items.has(id));
    const record = {
      id,
      client,
      slot,
      bindingId,
      rawTrackId,
      providerName,
      accountRevision,
      revoked: false,
      source,
      live,
      createdAt: now(),
      lastAccessAt: now(),
      activeReaders: 0,
      timer: null,
    };
    // 在既有播放实例的有效期内，所有 Range 都读这次验过的文件。
    if (audioFile) {
      record.audioFile = audioFile.replace(/\.part$/, '');
      fs.renameSync(audioFile, record.audioFile);
    } else if (live) {
      live.onCommit = (finalFile) => {
        if (!items.has(id) || record.revoked) {
          fs.rmSync(finalFile, {force: true});
          return;
        }
        record.audioFile = finalFile;
        record.live = null;
      };
    }
    items.set(id, record);
    arm(record);
    return record;
  }

  function acquire(id) {
    const record = items.get(id);
    if (!record) return null;
    record.activeReaders += 1;
    record.lastAccessAt = now();
    if (record.timer) clearTimeout(record.timer);
    record.timer = null;
    return record;
  }

  function acquireFor(id, client) {
    const record = items.get(id);
    if (!record) return {status: 'missing', record: null};
    if (record.revoked) return {status: 'revoked', record: null};
    if (record.client !== client) return {status: 'forbidden', record: null};
    record.activeReaders += 1;
    record.lastAccessAt = now();
    if (record.timer) clearTimeout(record.timer);
    record.timer = null;
    return {status: 'ok', record};
  }

  function release(id) {
    const record = items.get(id);
    if (!record) return;
    record.activeReaders = Math.max(0, record.activeReaders - 1);
    record.lastAccessAt = now();
    if (record.activeReaders === 0) arm(record);
  }

  function revokeAccount(providerName, accountRevision, issuedBefore) {
    for (const record of items.values()) {
      if (record.providerName !== providerName) continue;
      if (accountRevision != null && record.accountRevision !== accountRevision) continue;
      if (issuedBefore != null && record.createdAt > issuedBefore) continue;
      record.revoked = true;
      try { record.live?.abort?.(); } catch {}
    }
  }

  function close() {
    for (const record of items.values()) {
      if (record.timer) clearTimeout(record.timer);
      try { record.live?.abort?.(); } catch {}
      if (record.audioFile) fs.rmSync(record.audioFile, {force: true});
    }
    items.clear();
  }

  return {create, acquire, acquireFor, release, revokeAccount, close, size: () => items.size};
}

module.exports = {createPlaybackTable, IDLE_MS};
