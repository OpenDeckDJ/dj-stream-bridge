'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');

const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{1,31}$/;

function normalizeList(raw) {
  const src = Array.isArray(raw) ? raw : Array.isArray(raw?.enabled) ? raw.enabled : [];
  const out = [];
  for (const item of src) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (PLUGIN_NAME.test(id) && !out.includes(id)) out.push(id);
  }
  return out.sort();
}

function createStandalonePluginsStore(file) {
  let cachedStamp = null;
  let cached = [];

  function read() {
    if (!file) return [...cached];
    try {
      const stat = fs.statSync(file);
      const stamp = stat.mtimeMs + ':' + stat.size;
      if (stamp !== cachedStamp) {
        cached = normalizeList(JSON.parse(fs.readFileSync(file, 'utf8')));
        cachedStamp = stamp;
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        cachedStamp = null;
        cached = [];
      }
    }
    return [...cached];
  }

  function write(list) {
    const next = normalizeList(list);
    if (file) {
      const dir = path.dirname(file);
      fs.mkdirSync(dir, {recursive: true, mode: 0o700});
      const tmp = path.join(dir, '.standalone-plugins.' + process.pid + '-' + randomBytes(4).toString('hex') + '.tmp');
      try {
        fs.writeFileSync(tmp, JSON.stringify({enabled: next}, null, 2) + '\n', {mode: 0o644});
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
    cached = next;
    return [...next];
  }

  return {
    list: () => read(),
    has: (id) => read().includes(String(id || '').trim()),
    enable(id) {
      const clean = String(id || '').trim();
      if (!PLUGIN_NAME.test(clean)) throw Object.assign(new Error('插件标识无效'), {status: 422, code: 'BAD_PROVIDER'});
      const cur = read();
      if (cur.includes(clean)) return {changed: false, enabled: cur};
      const enabled = write([...cur, clean]);
      return {changed: true, enabled};
    },
    disable(id) {
      const clean = String(id || '').trim();
      const cur = read();
      if (!cur.includes(clean)) return {changed: false, enabled: cur};
      const enabled = write(cur.filter((item) => item !== clean));
      return {changed: true, enabled};
    },
    set(ids) {
      return write(ids);
    },
  };
}

module.exports = {createStandalonePluginsStore};
