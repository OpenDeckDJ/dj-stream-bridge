'use strict';

const http = require('node:http');
const {randomBytes} = require('node:crypto');

const SLOT_POLL_MS = 200;
const SLOT_TASK_TTL_MS = 3000;
const token = () => randomBytes(32).toString('base64url');
const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const json = (res, status, data) => { res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'}); res.end(JSON.stringify(data)); };

function slotPage(tok, deadline) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>连接账号</title></head><body>`
    + `<main data-token="${escapeHtml(tok)}" data-deadline="${Number(deadline) || 0}"><h1>连接账号</h1><img id="qr" alt="登录二维码" hidden><p id="status" role="status">等待扫码</p></main><script>`
    + `const main=document.querySelector('main'),statusLine=document.getElementById('status'),qr=document.getElementById('qr');`
    + `const labels={waiting:'等待扫码',scanned:'已扫码，请在手机上确认',rotated:'二维码已更新，请扫描新码',authorized:'已确认',cancelled:'已取消',expired:'本次连接已过期'};`
    + `async function poll(){if(Date.now()>=Number(main.dataset.deadline)){statusLine.textContent=labels.expired;return;}`
    + `try{const r=await fetch('/connect/slot/'+encodeURIComponent(main.dataset.token)+'/poll',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},body:'{}'});`
    + `if(!r.ok){statusLine.textContent=labels.expired;return;}const d=await r.json();if(d.qrimg){qr.src=d.qrimg;qr.hidden=false;}`
    + `statusLine.textContent=labels[d.status]||labels.waiting;if(['authorized','cancelled','expired'].includes(d.status))return;}`
    + `catch{statusLine.textContent='正在重新连接本机服务。';}setTimeout(poll,1500);}poll();</script></body></html>`;
}

function createSlotLoginBroker({adoptLogin, confirmLogin, validateLogin} = {}) {
  const tasks = new Map();
  let server = null, opening = null;

  function dropTask(task) {
    if (!task) return;
    clearTimeout(task.reapTimer);
    if (tasks.get(task.token) === task) tasks.delete(task.token);
  }

  function finish(task, status) {
    if (!task || task.done) return;
    task.status = status;
    task.done = true;
    task.qrimg = null;
    if (task.flow) { task.flow.qrimg = null; task.flow.image = null; }
    task.reapTimer = setTimeout(() => dropTask(task), SLOT_TASK_TTL_MS);
    task.reapTimer.unref?.();
  }

  function ensureServer() {
    if (server?.listening) return Promise.resolve(server);
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      const created = http.createServer((req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          if (!/^127\.0\.0\.1:\d+$/.test(req.headers.host || '')) return json(res, 403, {error: '拒绝外部来源'});
          const m = /^\/connect\/slot\/([A-Za-z0-9_-]+)(\/poll)?$/.exec(url.pathname);
          if (!m) return json(res, 404, {error: '未知登录任务'});
          const task = tasks.get(m[1]);
          if (!task) return json(res, 404, {error: '登录任务已结束'});
          if (!m[2]) {
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
              'Content-Security-Policy': "default-src 'none'; img-src data:; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
            });
            return res.end(slotPage(task.token, task.deadline));
          }
          if (req.method !== 'POST') { res.writeHead(405, {Allow: 'POST', 'Cache-Control': 'no-store'}); return res.end(); }
          json(res, 200, {status: task.status, qrimg: task.done ? null : (task.qrimg || null)});
          if (task.done) dropTask(task);
        } catch { if (!res.headersSent) json(res, 502, {error: '登录服务暂时不可用'}); }
      });
      created.once('error', reject);
      created.listen(0, '127.0.0.1', () => { created.unref(); server = created; resolve(created); });
    }).finally(() => { opening = null; });
    return opening;
  }

  const sleepAbort = (ms, signal) => new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; signal?.removeEventListener('abort', onAbort); resolve(); } };
    const timer = setTimeout(done, ms);
    const onAbort = () => { clearTimeout(timer); done(); };
    signal?.addEventListener('abort', onAbort);
  });

  async function watch(task) {
    const aborted = () => task.cancelled || Boolean(task.signal?.aborted);
    const expired = () => Date.now() >= task.deadline;
    while (!task.done) {
      if (aborted() || expired()) return finish(task, aborted() ? 'cancelled' : 'expired');
      let state;
      try { state = await task.auth.checkLogin(task.flow); }
      catch {
        if (aborted() || expired()) return finish(task, aborted() ? 'cancelled' : 'expired');
        task.status = 'waiting';
        await sleepAbort(1500, task.signal);
        continue;
      }
      if (aborted() || expired()) return finish(task, aborted() ? 'cancelled' : 'expired');
      const status = state?.status;
      if (status === 'rotated' && state.qrimg) {
        task.qrimg = task.flow.qrimg = state.qrimg;
        if (state.key) task.flow.key = state.key;
      }
      if (status === 'authorized') {
        if (!state.account) return finish(task, 'expired');
        try {
          if (aborted() || (typeof validateLogin === 'function' && !(await validateLogin(task.provider, state.account)))) return finish(task, 'cancelled');
          const saved = typeof adoptLogin === 'function' ? await adoptLogin(task.provider, state.account) : null;
          if (aborted() || saved?.authenticated === false) return finish(task, 'cancelled');
          const verified = typeof confirmLogin === 'function' ? await confirmLogin(task.provider) : null;
          if (aborted() || (verified && verified.authenticated !== true)) return finish(task, 'cancelled');
        } catch { return finish(task, 'cancelled'); }
        return finish(task, 'authorized');
      }
      if (status === 'cancelled' || status === 'expired') return finish(task, status);
      if (status === 'waiting' || status === 'scanned' || status === 'rotated') task.status = status;
      await sleepAbort(SLOT_POLL_MS, task.signal);
    }
  }

  async function open({provider, auth, deadline, signal, started}) {
    const created = await ensureServer();
    const value = token();
    const img = started && (started.qrimg || started.image) || null;
    const task = {
      token: value, provider, auth, deadline, signal, qrimg: img, status: 'waiting', done: false, cancelled: false,
      flow: {...(started && typeof started === 'object' ? started : {}), key: started?.key, image: img, qrimg: img, deadline, signal, provider},
    };
    tasks.set(value, task);
    signal?.addEventListener('abort', () => { task.cancelled = true; finish(task, 'cancelled'); }, {once: true});
    watch(task).catch(() => finish(task, 'cancelled'));
    return {authenticated: false, loginUrl: 'http://127.0.0.1:' + created.address().port + '/connect/slot/' + value, pollAfterMs: 1500};
  }

  function cancelProvider(name) {
    for (const task of tasks.values()) {
      if (task.provider === name && !task.done) { task.cancelled = true; finish(task, 'cancelled'); }
    }
  }

  function close() {
    for (const task of tasks.values()) { task.cancelled = true; finish(task, 'cancelled'); }
    tasks.clear();
    if (server) { const cur = server; server = null; cur.close(); }
  }

  return {open, close, cancelProvider};
}

module.exports = {createSlotLoginBroker};
