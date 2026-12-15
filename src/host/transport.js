'use strict';

const os = require('node:os');
const path = require('node:path');

function stateRoot() {
  if (process.env.BRIDGE_STATE_DIR) return process.env.BRIDGE_STATE_DIR;
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'dj-music-bridge');
  }
  return path.join(os.homedir(), 'Library', 'Application Support', 'dj-music-bridge');
}

function stateDirFor(client) {
  if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(String(client))) {
    throw new Error('客户端名需为小写字母、数字或短横线（2–32 位）');
  }
  return path.join(stateRoot(), client);
}

function sharedStateDir() {
  return path.join(stateRoot(), 'shared');
}

function createTransport({credentials = () => '', base = process.env.BRIDGE_CATALOG_API || 'http://127.0.0.1:3000', fetchImpl = fetch} = {}) {
  const root = new URL(base);
  if (!['http:', 'https:'].includes(root.protocol) || root.username || root.password || root.search || root.hash) {
    throw new Error('API 地址必须是 HTTP(S) 服务地址');
  }
  const secure = root.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(root.hostname);

  function isTransientNetworkError(err) {
    const msg = String(err?.cause?.code || err?.code || err?.cause?.message || err?.message || '');
    return /ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CLOSED|GOAWAY|socket hang up|closed|reset|other side closed/i.test(msg);
  }

  async function request(route, params, privateRequest, requestOptions = {}) {
    if (!/^\/[\w/-]+$/.test(route) || route.startsWith('//')) throw new Error('无效的 API 路径');
    if (privateRequest && !secure) throw new Error('向远程曲库 API 提交账号信息需要 HTTPS');
    const url = new URL(root.href);
    url.pathname = root.pathname.replace(/\/$/, '') + route;
    const fields = new URLSearchParams(params);
    const callerSignal = requestOptions && requestOptions.signal;
    const retryable = requestOptions.retryable === true;
    let response;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const timeoutSignal = AbortSignal.timeout(15000);
      const options = {
        redirect: 'manual',
        signal: callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal,
      };
      if (privateRequest) {
        options.method = 'POST';
        options.body = fields;
        options.headers = {'x-apicache-bypass': '1'};
      } else {
        url.search = fields.toString();
      }
      try {
        response = await fetchImpl(url, options);
        break;
      } catch (err) {
        if (callerSignal && callerSignal.aborted) {
          throw Object.assign(new Error('请求已取消'), {name: 'AbortError', code: 'ABORT_ERR'});
        }
        if (retryable && attempt === 0 && isTransientNetworkError(err)) continue;
        throw Object.assign(new Error('曲库 API 连接失败'), {status: 502});
      }
    }
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel();
      return {code: response.status, httpStatus: response.status};
    }
    let data;
    try { data = await response.json(); }
    catch {
      if (callerSignal && callerSignal.aborted) {
        throw Object.assign(new Error('请求已取消'), {name: 'AbortError', code: 'ABORT_ERR'});
      }
      throw Object.assign(new Error('曲库 API 返回无效 JSON'), {status: 502});
    }
    if (response.ok) return data;
    if (Number.isInteger(data?.code) && data.code !== 200) return {code: data.code, httpStatus: response.status};
    if (response.status >= 300 && response.status < 400) return {code: response.status, httpStatus: response.status};
    throw Object.assign(new Error('曲库 API 返回 HTTP ' + response.status), {status: 502});
  }

  return {
    credentials,
    getPublic: (route, params, options) => request(route, params, false, {...options, retryable: true}),
    get: (route, params, options) => {
      const cookie = credentials();
      return request(route, cookie ? {...params, cookie} : params, Boolean(cookie), {...options, retryable: true});
    },
    post: (route, params, options) => request(route, params, true, options),
  };
}

module.exports = {createTransport, stateRoot, stateDirFor, sharedStateDir};
