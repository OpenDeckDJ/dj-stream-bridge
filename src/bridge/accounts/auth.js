'use strict';

// 通用登录件：核心提供，插件复用。这里不包含任何平台的专有逻辑。
const MAX_BODY = 8192;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)});
  return res.end(body);
}

// 表单提交读取（cookie 导入用）
async function readCookieForm(req, {maxBytes = MAX_BODY, strip = /^cookie:\s*/i} = {}) {
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') throw statusError(415, '需要表单提交');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw statusError(413, '请求体过大');
    chunks.push(chunk);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  const cookie = String(form.get('cookie') || '').trim().replace(strip, '').trim();
  if (!cookie || /[\r\n]/.test(cookie) || cookie.length > 4096) throw statusError(400, 'Cookie 内容无效');
  return cookie;
}

// 同源校验：拒绝跨站表单，允许同源/无 Origin（客户端原生请求）。
function sameOrigin(req, {suffixes = []} = {}) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const {hostname} = new URL(origin);
    return /^localhost$|^127\.0\.0\.1$/.test(hostname) ||
      suffixes.some(suffix => hostname === suffix || hostname.endsWith('.' + suffix));
  } catch { return false; }
}

function statusError(status, message) {
  return Object.assign(new Error(message), {status});
}

// 简单节流：key → 最近一次时间戳
function throttle(windowMs) {
  const last = new Map();
  return (key) => {
    const now = Date.now();
    if ((last.get(key) || 0) + windowMs > now) return false;
    last.set(key, now);
    return true;
  };
}

function cookieForm({action, title, hint, message = ''}) {
  const notice = message ? '<p role="alert" style="color:#c00">' + escapeHtml(message) + '</p>' : '';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escapeHtml(title) + '</title>'
    + '<style>:root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}body{margin:0;padding:24px}'
    + 'main{max-width:32rem;margin:auto}textarea{width:100%;height:8rem;font:14px/1.4 ui-monospace,monospace}'
    + 'button{margin-top:12px;padding:10px 18px;font-size:15px;border-radius:8px;border:0;background:#31c27c;color:#111}'
    + '</style></head><body><main><h1>' + escapeHtml(title) + '</h1>' + notice
    + '<p>' + hint + '</p>'
    + '<form method="post" action="' + escapeHtml(action) + '" autocomplete="off">'
    + '<label for="cookie">Cookie</label><textarea id="cookie" name="cookie" required spellcheck="false"></textarea>'
    + '<button type="submit">保存并继续</button></form>'
    + '<p style="opacity:.7;font-size:13px">不会上传到任何服务器；只用于本机取流。</p></main></body></html>';
}

function cookieResult({ok, message, retry = '/connect'}) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>登录</title>'
    + '<style>:root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}body{margin:0;padding:24px}'
    + 'main{max-width:32rem;margin:auto}</style></head><body><main><h1>'
    + (ok ? '已连接' : '未能连接') + '</h1><p>' + escapeHtml(message) + '</p>'
    + '<p><a href="' + escapeHtml(retry) + '">重新填写</a></p></main></body></html>';
}

module.exports = {escapeHtml, json, readCookieForm, sameOrigin, statusError, throttle, cookieForm, cookieResult};
