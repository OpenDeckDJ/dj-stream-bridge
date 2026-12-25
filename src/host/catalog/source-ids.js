'use strict';

const SLOT = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PROVIDER = /^[a-z0-9][a-z0-9-]{1,31}$/;
const PART = /^[A-Za-z0-9_-]+$/;
const MAX_RAW_BYTES = 1024;

function fail(status, code, message) {
  throw Object.assign(new Error(message), {status, code});
}

function invalid() {
  fail(400, 'invalid_argument', '标识格式无效');
}

function assertSlot(slot) {
  if (typeof slot !== 'string' || !SLOT.test(slot)) invalid();
}

function assertProvider(provider) {
  if (typeof provider !== 'string' || !PROVIDER.test(provider)) invalid();
}

function assertRaw(value) {
  if (typeof value !== 'string' || value.length === 0) invalid();
  if (value.indexOf('\0') !== -1) invalid();
  if (value.normalize('NFC') !== value) invalid();
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length === 0 || bytes.length > MAX_RAW_BYTES) invalid();
  if (bytes.toString('utf8') !== value) invalid();
}

function encodePart(value) {
  assertRaw(value);
  return Buffer.from(value, 'utf8').toString('base64url');
}

function decodePart(segment) {
  if (typeof segment !== 'string' || !PART.test(segment) || segment.length > 2048 || segment.length % 4 === 1) invalid();
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.length === 0 || bytes.toString('base64url') !== segment) invalid();
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) invalid();
  assertRaw(text);
  return text;
}

function pieces(value, prefix, count) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) invalid();
  const parts = value.split('.');
  if (parts.length !== count || parts[0] !== prefix) invalid();
  return parts;
}

function bindingId(slot, provider) {
  assertSlot(slot);
  assertProvider(provider);
  return 'b1.' + encodePart(slot) + '.' + encodePart(provider);
}

function uniqueId(slot, provider, rawTrackId) {
  assertSlot(slot);
  assertProvider(provider);
  return 't1.' + encodePart(slot) + '.' + encodePart(provider) + '.' + encodePart(rawTrackId);
}

function folderPath(slot, provider, kind, rawPlaylistId) {
  assertSlot(slot);
  assertProvider(provider);
  const prefix = 'f1.' + encodePart(slot) + '.' + encodePart(provider) + '.';
  if (kind === 'liked' || kind === 'chart') return prefix + kind;
  if (kind === 'playlist' || kind === 'feed') return prefix + kind + '.' + encodePart(rawPlaylistId);
  invalid();
}

function parseBindingId(value) {
  const parts = pieces(value, 'b1', 3);
  const slot = decodePart(parts[1]);
  const provider = decodePart(parts[2]);
  assertSlot(slot);
  assertProvider(provider);
  if (bindingId(slot, provider) !== value) invalid();
  return {slot, provider};
}

function parseUniqueId(value) {
  const parts = pieces(value, 't1', 4);
  const slot = decodePart(parts[1]);
  const provider = decodePart(parts[2]);
  const rawTrackId = decodePart(parts[3]);
  assertSlot(slot);
  assertProvider(provider);
  if (uniqueId(slot, provider, rawTrackId) !== value) invalid();
  return {slot, provider, rawTrackId};
}

function parseFolderPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) invalid();
  const parts = value.split('.');
  if (parts[0] !== 'f1' || (parts.length !== 4 && parts.length !== 5)) invalid();
  const slot = decodePart(parts[1]);
  const provider = decodePart(parts[2]);
  assertSlot(slot);
  assertProvider(provider);
  if (parts.length === 4) {
    if (parts[3] !== 'liked' && parts[3] !== 'chart') invalid();
    const path = folderPath(slot, provider, parts[3]);
    if (path !== value) invalid();
    return {slot, provider, kind: parts[3]};
  }
  if (parts[3] !== 'playlist' && parts[3] !== 'feed') invalid();
  const rawPlaylistId = decodePart(parts[4]);
  if (folderPath(slot, provider, parts[3], rawPlaylistId) !== value) invalid();
  return parts[3] === 'feed'
    ? {slot, provider, kind: 'feed', rawFeedId: rawPlaylistId}
    : {slot, provider, kind: 'playlist', rawPlaylistId};
}

function assertCurrent(parsed, slot, provider) {
  if (!parsed || parsed.slot !== slot || parsed.provider !== provider) {
    fail(404, 'stale_binding', '曲库绑定已变化');
  }
  return parsed;
}

function itemPayload(rawPlaylistId, revision, position, rawTrackId, upstreamItemId) {
  assertRaw(rawPlaylistId);
  assertRaw(rawTrackId);
  if (typeof revision !== 'string' || revision.length === 0 || revision.length > 200) invalid();
  if (!Number.isInteger(position) || position < 0) invalid();
  if (upstreamItemId != null) assertRaw(upstreamItemId);
  return JSON.stringify({
    p: rawPlaylistId,
    r: revision,
    i: position,
    t: rawTrackId,
    u: upstreamItemId || null,
  });
}

function itemId(slot, provider, rawPlaylistId, revision, position, rawTrackId, upstreamItemId) {
  assertSlot(slot);
  assertProvider(provider);
  const payload = itemPayload(rawPlaylistId, revision, position, rawTrackId, upstreamItemId);
  const bytes = Buffer.from(payload, 'utf8');
  if (bytes.length === 0 || bytes.length > 3072) invalid();
  return 'i1.' + encodePart(slot) + '.' + encodePart(provider) + '.' + bytes.toString('base64url');
}

function parseItemId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 8192) invalid();
  const parts = value.split('.');
  if (parts.length !== 4 || parts[0] !== 'i1') invalid();
  const slot = decodePart(parts[1]);
  const provider = decodePart(parts[2]);
  assertSlot(slot);
  assertProvider(provider);
  const segment = parts[3];
  if (!PART.test(segment)) invalid();
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.length === 0 || bytes.toString('base64url') !== segment) invalid();
  let payload;
  try { payload = JSON.parse(bytes.toString('utf8')); }
  catch { invalid(); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) invalid();
  const upstreamItemId = payload.u == null || payload.u === '' ? null : payload.u;
  const expected = itemId(slot, provider, payload.p, payload.r, payload.i, payload.t, upstreamItemId);
  if (expected !== value) invalid();
  return {
    slot,
    provider,
    rawPlaylistId: payload.p,
    revision: payload.r,
    position: payload.i,
    rawTrackId: payload.t,
    upstreamItemId,
  };
}

module.exports = {
  MAX_RAW_BYTES,
  bindingId,
  uniqueId,
  folderPath,
  parseBindingId,
  parseUniqueId,
  parseFolderPath,
  parseItemId,
  itemId,
  assertCurrent,
};
