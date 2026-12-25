'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');

const UNAVAILABLE_MODES = new Set(['mark', 'grey', 'hide']);
const DEFAULTS = Object.freeze({
  mode: 'mark',
  autoMatch: false,
});
const MATCH_THRESHOLD = 0.95;
const UNAVAILABLE_TAG = '（无版权）';
const HIT_TTL_MS = 30 * 60 * 1000;
const MISS_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 2000;

function normalizeUnavailablePolicy(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = typeof src.mode === 'string' && UNAVAILABLE_MODES.has(src.mode) ? src.mode : DEFAULTS.mode;
  return {
    mode,
    autoMatch: src.autoMatch === true,
  };
}

function validateUnavailablePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw Object.assign(new Error('无版权曲目设置参数无效'), {status: 422, code: 'BAD_UNAVAILABLE_POLICY'});
  }
  const next = {};
  if (Object.hasOwn(patch, 'mode')) {
    if (typeof patch.mode !== 'string' || !UNAVAILABLE_MODES.has(patch.mode)) {
      throw Object.assign(new Error('不支持的无版权曲目显示方式'), {status: 422, code: 'BAD_UNAVAILABLE_POLICY'});
    }
    next.mode = patch.mode;
  }
  if (Object.hasOwn(patch, 'autoMatch')) {
    if (typeof patch.autoMatch !== 'boolean') {
      throw Object.assign(new Error('自动匹配替换开关必须是布尔值'), {status: 422, code: 'BAD_UNAVAILABLE_POLICY'});
    }
    next.autoMatch = patch.autoMatch;
  }
  if (!Object.keys(next).length) {
    throw Object.assign(new Error('缺少要更新的设置字段'), {status: 422, code: 'BAD_UNAVAILABLE_POLICY'});
  }
  return next;
}

function createUnavailablePolicyStore(file) {
  let cachedStamp = null;
  let cachedValue = {...DEFAULTS};

  function get() {
    if (!file) return {...cachedValue};
    try {
      const stat = fs.statSync(file, {bigint: true});
      const stamp = `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
      if (stamp !== cachedStamp) {
        cachedValue = normalizeUnavailablePolicy(JSON.parse(fs.readFileSync(file, 'utf8')));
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
    const valid = validateUnavailablePatch(patch);
    const merged = normalizeUnavailablePolicy({...get(), ...valid});
    if (file) {
      const dir = path.dirname(file);
      fs.mkdirSync(dir, {recursive: true, mode: 0o700});
      const tmp = path.join(dir, '.unavailable-policy.' + process.pid + '-' + randomBytes(4).toString('hex') + '.tmp');
      try {
        fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', {mode: 0o644});
        fs.renameSync(tmp, file);
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
          try { const owner = fs.statSync(dir); fs.chownSync(file, owner.uid, owner.gid); } catch {}
        }
      } finally { fs.rmSync(tmp, {force: true}); }
      try {
        const stat = fs.statSync(file, {bigint: true});
        cachedStamp = `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
      } catch { cachedStamp = null; }
    }
    cachedValue = merged;
    return {...merged};
  }

  return {
    file: file || null,
    get,
    save,
  };
}

function tagUnavailableTitle(title) {
  const text = typeof title === 'string' ? title : '';
  if (!text) return UNAVAILABLE_TAG;
  if (/(?:（无版权）|\(无版权\))\s*$/.test(text)) return text;
  return text + ' ' + UNAVAILABLE_TAG;
}

function applyUnavailablePolicy(track, policy, matchState, {allowHide = true} = {}) {
  if (!track || typeof track !== 'object') return track;
  if (track.availability !== 'unavailable') return track;
  const cfg = normalizeUnavailablePolicy(policy);
  if (cfg.autoMatch) {
    if (typeof matchState === 'string' && matchState) {
      return {...track, availability: 'full'};
    }
    if (matchState === undefined) {
      return {...track, availability: 'unknown'};
    }
  }
  if (cfg.mode === 'hide' && allowHide) return null;
  if (cfg.mode === 'mark') {
    return {...track, title: tagUnavailableTitle(track.title), availability: 'unavailable'};
  }
  return {...track, availability: 'unavailable'};
}

// ---------- 高精度同曲替代匹配 ----------

const VARIANT_RULES = [
  ['live', /\b(?:live|in concert|concert|unplugged|mtv unplugged|session|bbc radio|tiny desk)\b|现场|演唱会|音乐会|巡演/i],
  ['cover', /\b(?:cover|tribute|originally performed|made famous by|karaoke|in the style of)\b|翻唱|致敬|仿唱|原唱/i],
  ['instrumental', /\b(?:instrumental|karaoke|backing track|minus one|off vocal|no vocal|beats? only|tv size)\b|伴奏|纯音乐|消音|无声版|无人声|器乐版/i],
  ['acoustic', /\b(?:acoustic|stripped)\b|不插电|木吉他版/i],
  ['remix', /\b(?:remix|rmx|rework|re-?edit|bootleg|flip|refix|vip(?:\s+mix)?|club\s+mix|extended(?:\s+mix|\s+version)?|dub\s+mix|dj\s+mix|mix)\b|混音|电音版|dj版|\bdj\b/i],
  ['slowed', /\b(?:slowed|reverb|chopped|screwed)\b|降调|减速|慢速|慢放/i],
  ['sped_up', /\b(?:sped\s*up|speed\s*up|nightcore|pitched\s*up)\b|加速|升调|快放/i],
  ['acapella', /\b(?:a\s*cappella|acapella)\b|阿卡贝拉|清唱/i],
  ['demo', /\b(?:demo|rough\s+mix|early\s+version|voice\s+memo)\b|小样|试唱/i],
  ['mashup', /\b(?:mashup|mash-up|medley|megamix)\b|串烧|拼接/i],
  ['8d', /\b(?:8d|3d|surround|binaural|lofi|lo-fi)\b|环绕/i],
  ['piano', /\b(?:piano(?:\s+version|\s+cover)?|guitar(?:\s+version|\s+cover)?|violin|orchestral|symphonic|music\s+box)\b|钢琴版|吉他版|八音盒|交响/i],
  ['snippet', /\b(?:snippet|preview|ringtone|teaser|short\s+version|intro\s+edit)\b|片段|铃声|试听/i],
];

const HARMLESS_EDITION_RE = /^(?:(?:19|20)\d{2}\s*)?(?:remaster(?:ed)?(?:\s+(?:19|20)\d{2})?(?:\s+(?:version|edition|mix))?|explicit(?:\s+(?:version|edit))?|clean(?:\s+(?:version|edit))?|original(?:\s+(?:mix|version))?|album(?:\s+(?:version|edit))?|single(?:\s+(?:version|edit))?|radio(?:\s+(?:edit|mix|version))?|deluxe(?:\s+(?:edition|version))?|bonus\s+track|official(?:\s+(?:audio|version))?|hq|hi-?res|lossless|mono|stereo|mastered|taylor['’]?s\s+version|原版|完整版|正式版|录音室版|专辑版|单曲版)$/i;
const FEAT_SEGMENT_RE = /^(?:feat\.?|ft\.?|featuring|with|prod\.?\s*by)\s+(.+)$/i;
const TRAILING_DASH_HINT_RE = /\b(?:remix|rmx|mix|edit|version|remaster(?:ed)?|live|cover|acoustic|instrumental|explicit|clean|demo|slowed|sped\s*up|nightcore|acapella|vip|bootleg|mashup|feat\.?|ft\.?|dj)\b|翻唱|现场|伴奏|原版|完整版|正式版|版$/i;

function normalizeText(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`´]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function compactText(value) {
  return normalizeText(value).replace(/\s+/g, '');
}

function detectVariants(text) {
  const tags = new Set();
  const s = String(text || '').normalize('NFKC');
  for (const [name, re] of VARIANT_RULES) {
    if (re.test(s)) tags.add(name);
  }
  return tags;
}

function splitArtistAliases(name) {
  const raw = String(name || '').normalize('NFKC').trim();
  if (!raw) return [];
  const aliases = new Set();
  const whole = normalizeText(raw);
  if (whole) aliases.add(whole);
  // 提取括号内别名，例如「周杰伦 (Jay Chou)」或「G.E.M. 邓紫棋」
  const withoutParens = raw.replace(/[(\[（【]([^)\]）】]+)[)\]）】]/g, (_m, inner) => {
    const n = normalizeText(inner);
    if (n) aliases.add(n);
    return ' ';
  });
  const base = normalizeText(withoutParens);
  if (base) aliases.add(base);
  for (const part of withoutParens.split(/\s*(?:\/|、|&|,|，|×|x\b|\bfeat\.?|\bft\.?|\band\b)\s*/i)) {
    const n = normalizeText(part);
    if (n && n.length >= 2) aliases.add(n);
  }
  const cjk = (withoutParens.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) || []).join('');
  const latin = normalizeText(withoutParens.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu, ' '));
  if (cjk.length >= 2 && latin.length >= 2) {
    aliases.add(cjk.toLowerCase());
    if (latin.length >= 3) aliases.add(latin);
  }
  return [...aliases];
}

function parseTitle(rawTitle) {
  const full = String(rawTitle || '').normalize('NFKC').trim();
  const segments = [];
  let stripped = full.replace(/\s*[(\[（【]([^)\]）】]+)[)\]）】]\s*/g, (_m, inner) => {
    const seg = String(inner || '').trim();
    if (seg) segments.push(seg);
    return ' ';
  });
  const dashMatch = /\s+[-–—]\s+([^-–—]+)$/.exec(stripped);
  if (dashMatch && TRAILING_DASH_HINT_RE.test(dashMatch[1])) {
    segments.push(dashMatch[1].trim());
    stripped = stripped.slice(0, dashMatch.index);
  }
  const inlineFeat = /\s+(?:feat\.?|ft\.?|featuring)\s+(.+)$/i.exec(stripped);
  if (inlineFeat) {
    segments.push('feat ' + inlineFeat[1].trim());
    stripped = stripped.slice(0, inlineFeat.index);
  }
  const featuredArtists = [];
  const harmlessEditions = [];
  const qualifiers = [];
  const variants = new Set();
  for (const seg of segments) {
    const feat = FEAT_SEGMENT_RE.exec(seg);
    if (feat) {
      for (const a of splitArtistAliases(feat[1])) featuredArtists.push(a);
      continue;
    }
    const segNorm = normalizeText(seg);
    if (!segNorm) continue;
    if (HARMLESS_EDITION_RE.test(seg.trim())) {
      harmlessEditions.push(segNorm);
      continue;
    }
    for (const v of detectVariants(seg)) variants.add(v);
    qualifiers.push(segNorm);
  }
  for (const v of detectVariants(stripped)) variants.add(v);
  return {
    fullNorm: normalizeText(full),
    baseNorm: normalizeText(stripped),
    baseCompact: compactText(stripped),
    featuredArtists,
    harmlessEditions: [...new Set(harmlessEditions)].sort(),
    qualifiers: [...new Set(qualifiers)].sort(),
    variants,
  };
}

function durationMsOf(track) {
  if (!track || typeof track !== 'object') return 0;
  if (Number.isFinite(Number(track.durationMs)) && Number(track.durationMs) > 0) return Number(track.durationMs);
  if (Number.isFinite(Number(track.duration)) && Number(track.duration) > 0) {
    const d = Number(track.duration);
    return d > 10000 ? d : d * 1000;
  }
  return 0;
}

function artistNamesOf(track) {
  const out = [];
  if (Array.isArray(track?.artists)) {
    for (const a of track.artists) {
      const name = typeof a === 'string' ? a : a?.name;
      if (typeof name === 'string' && name.trim()) out.push(name.trim());
    }
  }
  if (!out.length && typeof track?.artist === 'string' && track.artist.trim()) out.push(track.artist.trim());
  else if (!out.length && typeof track?.artist?.name === 'string' && track.artist.name.trim()) out.push(track.artist.name.trim());
  return out;
}

function albumNormOf(track) {
  const raw = typeof track?.album === 'string' ? track.album : track?.album?.title;
  if (!raw || typeof raw !== 'string') return '';
  const stripped = raw.normalize('NFKC').replace(/\s*[(\[（【][^)\]）】]*(?:deluxe|remaster|explicit|clean|edition|version|expanded|bonus)[^)\]）】]*[)\]）】]\s*/gi, ' ');
  return normalizeText(stripped);
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function artistAliasesList(track, parsedTitle) {
  const names = artistNamesOf(track);
  const groups = names.map((name) => new Set(splitArtistAliases(name))).filter((s) => s.size > 0);
  for (const feat of parsedTitle.featuredArtists) {
    if (feat) groups.push(new Set([feat]));
  }
  return groups;
}

function groupMatchesAny(group, targets, qualifierText) {
  for (const alias of group) {
    for (const t of targets) {
      if (t.has(alias)) return true;
      for (const ta of t) {
        if (alias.length >= 2 && ta.length >= 2 && (alias.replace(/\s+/g, '') === ta.replace(/\s+/g, ''))) return true;
      }
    }
    if (qualifierText && alias.length >= 2 && qualifierText.includes(alias)) return true;
  }
  return false;
}

function scoreArtists(orig, cand, origParsed, candParsed) {
  const origGroups = artistAliasesList(orig, origParsed);
  const candGroups = artistAliasesList(cand, candParsed);
  if (!origGroups.length || !candGroups.length) return 0;

  const origQualText = origParsed.qualifiers.join(' ');
  const candQualText = candParsed.qualifiers.join(' ');

  // 主艺人必须一致
  if (!groupMatchesAny(origGroups[0], candGroups, '') && !groupMatchesAny(candGroups[0], origGroups, '')) {
    return 0;
  }

  let origMatched = 0;
  for (const g of origGroups) if (groupMatchesAny(g, candGroups, candQualText)) origMatched += 1;
  let candMatched = 0;
  for (const g of candGroups) if (groupMatchesAny(g, origGroups, origQualText)) candMatched += 1;

  if (origMatched === origGroups.length && candMatched === candGroups.length) {
    const origExact = new Set(artistNamesOf(orig).map(normalizeText).filter(Boolean));
    const candExact = new Set(artistNamesOf(cand).map(normalizeText).filter(Boolean));
    return sameSet(origExact, candExact) ? 0.35 : 0.34;
  }
  // 允许其中一方仅列出主艺人、另一方补充了 feat/混音艺人，但不能出现完全不相关的第三方覆盖主艺人
  if (origMatched === origGroups.length || (candMatched === candGroups.length && origMatched >= 1)) {
    return 0.34;
  }
  return 0;
}

function scoreTrackMatch(orig, cand) {
  if (!orig || !cand || typeof orig !== 'object' || typeof cand !== 'object') return 0;
  if (orig.id != null && cand.id != null && String(orig.id) === String(cand.id)) return 0;
  if (cand.availability === 'unavailable' || cand.availability === 'preview') return 0;

  const origMs = durationMsOf(orig);
  const candMs = durationMsOf(cand);
  if (origMs < 10000 || candMs < 10000) return 0;
  const diffMs = Math.abs(origMs - candMs);
  const ratio = diffMs / origMs;
  if (diffMs > 8000 || (diffMs > 5000 && ratio > 0.03)) return 0;

  const origParsed = parseTitle(orig.title);
  const candParsed = parseTitle(cand.title);
  if (!origParsed.baseCompact || !candParsed.baseCompact) return 0;
  if (origParsed.baseCompact !== candParsed.baseCompact) return 0;

  // 风格/版本标签（Live/Cover/伴奏/Remix/Slowed/Acoustic 等）必须完全一致
  if (!sameSet(origParsed.variants, candParsed.variants)) return 0;

  // 具体限定词（如某特定 Remix、Extended Mix 等）必须完全一致
  if (!arraysEqual(origParsed.qualifiers, candParsed.qualifiers)) return 0;

  const artistScore = scoreArtists(orig, cand, origParsed, candParsed);
  if (artistScore <= 0) return 0;

  const sameEditions = arraysEqual(origParsed.harmlessEditions, candParsed.harmlessEditions);
  const titleScore = origParsed.fullNorm === candParsed.fullNorm || sameEditions ? 0.45 : 0.42;

  let durationScore = 0.06;
  if (diffMs <= 1000) durationScore = 0.20;
  else if (diffMs <= 2000) durationScore = 0.18;
  else if (diffMs <= 3000) durationScore = 0.15;
  else if (diffMs <= 4500) durationScore = 0.11;

  const origAlbum = albumNormOf(orig);
  const candAlbum = albumNormOf(cand);
  const albumBonus = origAlbum && candAlbum && origAlbum === candAlbum ? 0.02 : 0;

  return Math.min(1, Number((titleScore + artistScore + durationScore + albumBonus).toFixed(4)));
}

function buildSearchQuery(orig) {
  const parsed = parseTitle(orig?.title || '');
  const parts = [];
  if (parsed.baseNorm) parts.push(parsed.baseNorm);
  for (const q of parsed.qualifiers) parts.push(q);
  const primaryArtist = artistNamesOf(orig)[0];
  if (primaryArtist) {
    const cleanArtist = normalizeText(primaryArtist.replace(/\s*[(\[（【][^)\]）】]*[)\]）】]\s*/g, ' '));
    if (cleanArtist) parts.push(cleanArtist);
  }
  return parts.join(' ').trim() || String(orig?.title || '').trim();
}

function createUnavailableMatcher(policyStore) {
  const cache = new Map(); // provider\0rawId -> {altId: string|null, expiresAt: number}
  const inflight = new Map(); // provider\0rawId -> Promise<string|null>

  const keyOf = (providerName, rawId) => String(providerName || '') + '\0' + String(rawId || '');

  function getCachedMatch(providerName, rawId) {
    const k = keyOf(providerName, rawId);
    const hit = cache.get(k);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      cache.delete(k);
      return undefined;
    }
    return hit.altId;
  }

  function setCachedMatch(providerName, rawId, altId) {
    const k = keyOf(providerName, rawId);
    cache.set(k, {altId: altId || null, expiresAt: Date.now() + (altId ? HIT_TTL_MS : MISS_TTL_MS)});
    if (cache.size > MAX_CACHE_ENTRIES) {
      cache.delete(cache.keys().next().value);
    }
  }

  function clear(providerName) {
    if (!providerName) { cache.clear(); return; }
    const prefix = String(providerName) + '\0';
    for (const k of [...cache.keys()]) {
      if (k.startsWith(prefix)) cache.delete(k);
    }
  }

  async function findAndResolve({provider, providerName, rawId, origTrack, opts, run}) {
    const k = keyOf(providerName, rawId);
    const exec = run || ((fn) => fn());
    const load = async () => {
      if (!provider || typeof provider.searchTracks !== 'function' || typeof provider.resolvePlayback !== 'function') {
        setCachedMatch(providerName, rawId, null);
        return null;
      }
      let orig = origTrack || null;
      if ((!orig || !(Number(orig.durationMs) > 0)) && typeof provider.getTrack === 'function') {
        try {
          const fresh = await exec(() => provider.getTrack(rawId));
          if (fresh) orig = fresh;
        } catch {}
      }
      if (!orig) {
        setCachedMatch(providerName, rawId, null);
        return null;
      }
      orig = {...orig, id: String(rawId)};
      const query = buildSearchQuery(orig);
      if (!query) {
        setCachedMatch(providerName, rawId, null);
        return null;
      }
      let page;
      try {
        page = await exec(() => provider.searchTracks(query, {limit: 20, offset: 0}));
      } catch {
        return null;
      }
      const rows = Array.isArray(page?.items) ? page.items : [];
      const ranked = rows
        .map((cand) => ({cand, score: scoreTrackMatch(orig, cand)}))
        .filter((item) => item.score >= MATCH_THRESHOLD)
        .sort((a, b) => b.score - a.score);

      for (const {cand} of ranked) {
        const altId = String(cand.id);
        try {
          const source = await exec(() => provider.resolvePlayback(altId, opts));
          if (!source || !source.url || source.trial != null) continue;
          if (!opts?.allowLow && !source.lossless && Number(source.bitrate) > 0 && Number(source.bitrate) < 320000) {
            continue;
          }
          setCachedMatch(providerName, rawId, altId);
          return {...source, id: String(rawId)};
        } catch {}
      }
      setCachedMatch(providerName, rawId, null);
      return null;
    };

    // 按 (provider, rawId) 去重搜索，避免 DJ 软件并发发起 play/media/hls 重复打搜索接口。
    if (inflight.has(k)) {
      const altId = await inflight.get(k);
      if (!altId) return null;
      try {
        const source = await exec(() => provider.resolvePlayback(altId, opts));
        if (source && source.url && source.trial == null) return {...source, id: String(rawId)};
      } catch {}
      return null;
    }
    let resolvedSource = null;
    const job = load().then((source) => {
      resolvedSource = source;
      return source ? getCachedMatch(providerName, rawId) : null;
    }).finally(() => inflight.delete(k));
    inflight.set(k, job);
    await job;
    return resolvedSource;
  }

  async function resolveWithFallback({provider, providerName, rawId, origTrack, opts, run, skipOriginal = false, resolveOriginal}) {
    const policy = policyStore ? policyStore.get() : {...DEFAULTS};
    const exec = run || ((fn) => fn());
    const cached = getCachedMatch(providerName, rawId);

    if (policy.autoMatch && typeof cached === 'string' && cached) {
      try {
        const source = await exec(() => provider.resolvePlayback(cached, opts));
        if (source && source.url && source.trial == null) return {...source, id: String(rawId)};
      } catch {}
      cache.delete(keyOf(providerName, rawId));
    }

    let originalError = null;
    if (!skipOriginal && typeof resolveOriginal === 'function') {
      try {
        return await resolveOriginal();
      } catch (error) {
        originalError = error;
        if (!policy.autoMatch || (error?.code !== 'PLAYBACK_UNAVAILABLE' && error?.code !== 'playback_unavailable')) {
          throw error;
        }
      }
    }

    if (!policy.autoMatch || cached === null) {
      throw originalError || Object.assign(new Error('曲目不可播放'), {status: 403, code: 'PLAYBACK_UNAVAILABLE'});
    }

    const matched = await findAndResolve({provider, providerName, rawId, origTrack, opts, run: exec});
    if (matched) return matched;
    throw originalError || Object.assign(new Error('曲目不可播放'), {status: 403, code: 'PLAYBACK_UNAVAILABLE'});
  }

  return {
    getCachedMatch,
    setCachedMatch,
    clear,
    resolveWithFallback,
  };
}

function normalizeTitle(title) {
  const parsed = parseTitle(title);
  return parsed.baseCompact || normalizeText(title);
}

module.exports = {
  UNAVAILABLE_MODES,
  DEFAULTS,
  MATCH_THRESHOLD,
  UNAVAILABLE_TAG,
  normalizeUnavailablePolicy,
  validateUnavailablePatch,
  createUnavailablePolicyStore,
  tagUnavailableTitle,
  applyUnavailablePolicy,
  normalizeText,
  normalizeTitle,
  parseTitle,
  artistNamesOf,
  extractArtists: artistNamesOf,
  buildSearchQuery,
  scoreTrackMatch,
  createUnavailableMatcher,
};
