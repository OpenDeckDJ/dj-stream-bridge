'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');

const QUALITY_LEVELS = new Set(['lossless', 'exhigh', 'standard']);
const DEFAULTS = Object.freeze({
  quality: 'lossless',
  allowLowBitrate: false,
  ignoreClientQuality: true,
});

function normalizeAudioSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const quality = typeof src.quality === 'string' && QUALITY_LEVELS.has(src.quality) ? src.quality : DEFAULTS.quality;
  return {
    quality,
    allowLowBitrate: src.allowLowBitrate === true,
    ignoreClientQuality: src.ignoreClientQuality !== false,
  };
}

function validateAudioPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw Object.assign(new Error('音质设置参数无效'), {status: 422, code: 'BAD_AUDIO_SETTINGS'});
  }
  const next = {};
  if (Object.hasOwn(patch, 'quality')) {
    if (typeof patch.quality !== 'string' || !QUALITY_LEVELS.has(patch.quality)) {
      throw Object.assign(new Error('不支持的音质档位'), {status: 422, code: 'BAD_AUDIO_SETTINGS'});
    }
    next.quality = patch.quality;
  }
  if (Object.hasOwn(patch, 'allowLowBitrate')) {
    if (typeof patch.allowLowBitrate !== 'boolean') {
      throw Object.assign(new Error('低码率开关必须是布尔值'), {status: 422, code: 'BAD_AUDIO_SETTINGS'});
    }
    next.allowLowBitrate = patch.allowLowBitrate;
  }
  if (Object.hasOwn(patch, 'ignoreClientQuality')) {
    if (typeof patch.ignoreClientQuality !== 'boolean') {
      throw Object.assign(new Error('忽略客户端音质开关必须是布尔值'), {status: 422, code: 'BAD_AUDIO_SETTINGS'});
    }
    next.ignoreClientQuality = patch.ignoreClientQuality;
  }
  if (!Object.keys(next).length) {
    throw Object.assign(new Error('缺少要更新的音质字段'), {status: 422, code: 'BAD_AUDIO_SETTINGS'});
  }
  return next;
}

function effectiveLevel(settings, clientQuality) {
  const s = normalizeAudioSettings(settings);
  if (s.ignoreClientQuality) return s.quality;
  const req = String(clientQuality || '').toUpperCase();
  if (req === 'LOW') return 'standard';
  if (req === 'HIGH') return 'exhigh';
  if (req === 'LOSSLESS' || req === 'HI_RES') return 'lossless';
  return s.quality;
}

function effectiveAllowLow(settings) {
  const s = normalizeAudioSettings(settings);
  return s.allowLowBitrate || s.quality === 'standard' || process.env.BRIDGE_ALLOW_LOW_BITRATE === '1';
}

function isAacSource(source) {
  const codec = String(source?.codec || '').toLowerCase();
  const format = String(source?.format || '').toLowerCase();
  const mime = String(source?.mimeType || '').toLowerCase();
  return codec === 'aac'
    || format === 'aac'
    || (format === 'm4a' && (!codec || codec === 'aac'))
    || mime === 'audio/aac'
    || (mime === 'audio/mp4' && codec === 'aac');
}

function assertBitrate(source, {minBitrate, allowLow} = {}) {
  const explicitMin = minBitrate ?? process.env.BRIDGE_MIN_BITRATE;
  const aac = explicitMin == null && isAacSource(source);
  // 256 kbps AAC 与 320 kbps MP3 听感同级；VBR 256k AAC 实测均码率常在 245-256 kbps，默认按 240 kbps 容差放行，拦截 192/128 kbps 低码率。
  const min = explicitMin != null ? Number(explicitMin) : (aac ? 240000 : 320000);
  const labelKbps = explicitMin != null ? Math.round(min / 1000) : (aac ? 256 : 320);
  const relaxed = allowLow ?? process.env.BRIDGE_ALLOW_LOW_BITRATE === '1';
  const bitrate = Number(source.bitrate || 0);
  if (relaxed || source.lossless || (bitrate > 0 && bitrate >= min)) return;
  throw Object.assign(new Error('音源只有 ' + Math.round(bitrate / 1000) + ' kbps，低于 ' + labelKbps
    + ' kbps 下限'), {status: 403, code: 'PLAYBACK_LOW_BITRATE'});
}

function createAudioSettingsStore(file) {
  let cachedStamp = null;
  let cachedValue = {...DEFAULTS};

  function get() {
    if (!file) return {...cachedValue};
    try {
      const stat = fs.statSync(file);
      const stamp = stat.mtimeMs + ':' + stat.size;
      if (stamp !== cachedStamp) {
        cachedValue = normalizeAudioSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
        cachedStamp = stamp;
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        cachedStamp = null;
        cachedValue = {...DEFAULTS};
      }
    }
    return {...cachedValue};
  }

  function save(patch) {
    const valid = validateAudioPatch(patch);
    const merged = normalizeAudioSettings({...get(), ...valid});
    if (file) {
      const dir = path.dirname(file);
      fs.mkdirSync(dir, {recursive: true, mode: 0o700});
      const tmp = path.join(dir, '.audio-settings.' + process.pid + '-' + randomBytes(4).toString('hex') + '.tmp');
      try {
        fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', {mode: 0o644});
        fs.renameSync(tmp, file);
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
          try { const owner = fs.statSync(dir); fs.chownSync(file, owner.uid, owner.gid); } catch {}
        }
      } finally { fs.rmSync(tmp, {force: true}); }
      try {
        const stat = fs.statSync(file);
        cachedStamp = stat.mtimeMs + ':' + stat.size;
      } catch { cachedStamp = null; }
    }
    cachedValue = merged;
    return {...merged};
  }

  return {
    file: file || null,
    get,
    save,
    levelFor: (clientQuality) => effectiveLevel(get(), clientQuality),
    allowLow: () => effectiveAllowLow(get()),
  };
}

module.exports = {
  QUALITY_LEVELS,
  DEFAULTS,
  normalizeAudioSettings,
  validateAudioPatch,
  effectiveLevel,
  effectiveAllowLow,
  assertBitrate,
  createAudioSettingsStore,
};
