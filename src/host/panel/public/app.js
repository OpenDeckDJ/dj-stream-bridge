'use strict';

const tabs = [['home', '首页'], ['sections', '板块编排'], ['playlists', '歌单排序'], ['accounts', '音乐账号'], ['settings', '设置与帮助']];
const steps = ['选择软件', '选择曲库', '完成连接', '试播歌曲'];
const connectionNotice = '串流桥会临时修改以下域名在本机的 hosts 记录，并监听 443 端口。系统可能会要求管理员授权。停止网关或退出串流桥后，hosts 会恢复原状。';
const backgroundTip = '可以关闭这个页面。使用曲库时，请让串流桥在后台运行。';
const PLAYLIST_MODES = [
  ['original', '保持平台原顺序（收到什么排什么）'],
  ['name_asc', '按歌单名称 A → Z（拼音升序）'],
  ['name_desc', '按歌单名称 Z → A（拼音降序）'],
  ['created_desc', '按创建日期（最新在前）'],
  ['created_asc', '按创建日期（最早在前）'],
  ['updated_desc', '按最近更新（最新在前）'],
  ['tracks_desc', '按曲目数量（最多在前）'],
];
const MANUAL_CLIENT_OPTIONS = [
  ['virtualdj', 'VirtualDJ'],
  ['rekordbox', 'Rekordbox'],
  ['serato', 'Serato DJ'],
  ['djay', 'djay Pro'],
  ['crossdj', 'Cross DJ'],
];
const PL_COLLATOR = new Intl.Collator('zh-Hans-CN', {numeric: true, sensitivity: 'base'});
const state = {
  tab: 'home', step: 0, focus: null, editingClient: null, csrf: '', platform: '', log: '', qrCleanup: null,
  autoDeclined: false, startError: '', refreshNeeded: false, dirty: false, busy: false,
  exited: false, eventSource: null, upgradeNotice: null, manualPaths: {},
  helper: {supported: false, available: false, installed: false, running: false, ready: false, needsUpdate: false},
  netext: {supported: false, available: false, preferred: false, inApplications: false, configured: false, enabled: false, running: false, ready: false, needsApproval: false},
  pl: {provider: null, providers: [], rule: {mode: 'original', pinnedIds: [], moves: []}, rawItems: [], items: [], query: '', limit: 80, signedIn: false, error: null, loaded: false},
  sec: {loaded: false, revision: 0, routes: {}, providers: [], feeds: {}, targets: [], matchStats: {matched: 0, unmatched: 0, pairs: []}, targetClient: '*', targetSlot: '', openSection: null, drafts: {}, previews: {}},
};
const view = document.querySelector('#view');
const nav = document.querySelector('#tabs');
const feedback = document.querySelector('#feedback');
const activity = document.querySelector('#activity');

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (typeof value === 'boolean') { if (value) node.setAttribute(key, ''); }
    else if (value != null) node.setAttribute(key, String(value));
  }
  for (const child of children || []) node.append(child == null ? '' : child);
  return node;
}

async function api(path, options) {
  const headers = {accept: 'application/json'};
  const method = options && options.method || 'GET';
  if (method !== 'GET') {
    headers['content-type'] = 'application/json';
    headers['x-panel-csrf'] = state.csrf;
  }
  const response = await fetch(path, {
    method,
    headers,
    body: options && options.body != null ? JSON.stringify(options.body) : undefined,
  });
  const payload = await response.json();
  if (!payload.ok) throw Object.assign(new Error(payload.error.message || '操作失败'), {code: payload.error.code});
  return payload.data;
}

let welcomeShownAt = 0;

function openWelcomeSplash(subText = '正在连接本机曲库与 DJ 软件…') {
  const dialog = document.querySelector('#welcome');
  if (!dialog) return;
  if (!dialog._cancelBound) {
    dialog._cancelBound = true;
    dialog.addEventListener('cancel', (event) => event.preventDefault());
  }
  const sub = dialog.querySelector('.welcome-sub');
  if (sub) {
    sub.textContent = subText;
    sub.hidden = false;
  }
  const noticeBox = document.querySelector('#proxy-notice');
  if (noticeBox) noticeBox.hidden = true;
  dialog.classList.remove('welcome-exit');
  if (!dialog.open) {
    welcomeShownAt = performance.now();
    dialog.showModal();
  }
}

async function waitProxyNotice(boot = null) {
  const dialog = document.querySelector('#welcome');
  const sub = dialog?.querySelector('.welcome-sub');
  const noticeBox = document.querySelector('#proxy-notice');
  if (!dialog || !noticeBox) return;
  if (boot?.netextPreferred) {
    const msgEl = document.querySelector('#proxy-message');
    if (msgEl) {
      msgEl.replaceChildren(
        '已启用 macOS 进程透明接管模式，可与各类代理及 VPN 软件同时运行。',
        el('strong', {class: 'proxy-order-tip'}, ['请务必先启动串流桥，再启动 DJ 软件。']),
      );
    }
  }
  if (sub) sub.hidden = true;
  noticeBox.hidden = false;
  const button = document.querySelector('#welcome-accept');
  const skip = document.querySelector('#welcome-skip');
  const deadline = performance.now() + 3000;
  await new Promise((resolve) => {
    function tick() {
      const remaining = deadline - performance.now();
      if (remaining > 0) {
        button.textContent = '确定（' + Math.ceil(remaining / 1000) + ' 秒）';
        setTimeout(tick, Math.min(1000, Math.ceil(remaining)));
        return;
      }
      button.textContent = '确定';
      button.disabled = false;
      document.querySelector('#welcome-choice').hidden = false;
      button.focus();
    }
    tick();
    button.onclick = async () => {
      if (button.disabled) return;
      button.disabled = true;
      if (skip.checked) {
        try { await api('/panel/v1/proxy-notice/dismiss', {method: 'POST'}); }
        catch {
          document.querySelector('#welcome-error').textContent = '保存失败。请重试，或取消勾选「下次不再提示」后继续。';
          button.disabled = false;
          return;
        }
      }
      noticeBox.hidden = true;
      if (sub) {
        sub.textContent = '正在扫描 DJ 软件并连接本机曲库…';
        sub.hidden = false;
      }
      resolve();
    };
  });
}

async function closeWelcomeSplash({minDurationMs = 1800, immediate = false} = {}) {
  const dialog = document.querySelector('#welcome');
  if (!dialog || !dialog.open) return;
  if (!immediate) {
    const wait = minDurationMs - (performance.now() - welcomeShownAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    dialog.classList.add('welcome-exit');
    await new Promise((resolve) => setTimeout(resolve, 260));
  }
  dialog.classList.remove('welcome-exit');
  if (dialog.open) dialog.close();
}

async function exportLogsToDesktop(event) {
  const button = event.currentTarget;
  const status = document.querySelector('#export-status');
  button.disabled = true;
  status.className = 'pending';
  status.textContent = '正在导出日志…';
  try {
    const {fileName, fileCount} = await api('/panel/v1/diagnostics/desktop', {method: 'POST', body: {}});
    status.className = 'pass';
    status.textContent = '已将诊断日志包 ' + fileName + (fileCount ? '（含 ' + fileCount + ' 份脱敏文件）' : '') + ' 保存到桌面。';
  } catch (error) {
    status.className = 'bad';
    status.textContent = '日志导出失败。' + (error instanceof TypeError || error instanceof SyntaxError
      ? '请刷新页面后重试。' : error.message);
  } finally {
    button.disabled = false;
  }
}

function formatTime(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleTimeString('zh-CN', {hour12: false}); }
  catch { return ''; }
}

function icon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#' + id);
  svg.append(use);
  return svg;
}

const muted = (text) => el('p', {class: 'muted'}, [text]);
const title = (text) => el('h2', {tabindex: '-1'}, [text]);
const pill = (tone, text) => el('span', {class: 'pill ' + tone}, [text]);
const actions = (...children) => el('div', {class: 'actions'}, children);
const button = (label, onclick, cls = '', symbol) => el('button', {type: 'button', class: cls, onclick},
  [symbol ? icon(symbol) : null, label]);
const more = (label, children, open = false) => el('details', {open}, [el('summary', {}, [label]), ...children]);
const post = (path, body = {}) => api('/panel/v1/' + path, {method: 'POST', body});
const activeSlots = (client) => client.slots.filter((slot) => slot.providerId);
const allVHostBindings = () => (Array.isArray(state.data?.virtualHostBindings) ? state.data.virtualHostBindings : []);
const clientVHostBindings = (client) => (client ? allVHostBindings().filter((b) => b.client === client.client) : []);
const standaloneVHostBindings = () => allVHostBindings().filter((b) => !b.client);
const hasAnyConfigured = () => state.clients.some((c) => activeSlots(c).length || clientVHostBindings(c).length)
  || standaloneVHostBindings().length > 0;
const currentClient = () => state.clients.find((c) => c.client === state.focus);
const providerOption = (id) => state.data?.providerOptions?.find((p) => p.id === id);
const providerName = (id) => providerOption(id)?.displayName || id;
const isNoAuth = (id) => providerOption(id)?.authKind === 'none';
const accountFor = (id) => state.accounts.find((account) => account.providerId === id);
const profileName = (profile) => profile.label || profile.nick || '默认账号';
const clientName = (id) => (!id
  ? '独立虚拟主机模式'
  : (state.clients?.find((c) => c.client === id)?.displayName
    || MANUAL_CLIENT_OPTIONS.find(([key]) => key === id)?.[1]
    || id));
const isNative = (client) => Boolean(client && client.client === 'virtualdj');
const gatewayOn = () => state.gateway.running && state.gateway.managedByPanel && (state.gateway.hostsManaged || state.gateway.netextMode);
const netextReady = () => Boolean(state.netext?.supported && state.netext?.preferred && state.netext?.ready);
function pluginVersionLabel(p) {
  if (p?.version && p?.releaseDate) return 'v' + p.version + ' · ' + p.releaseDate;
  if (p?.version) return 'v' + p.version;
  if (p?.releaseDate) return p.releaseDate;
  return '';
}
function syncCatalogButton(cls = 'btn-tool') {
  return action('同步流媒体曲库至DJ软件', async () => {
    await post('catalog/sync');
    notice('good', '已刷新曲库缓存。在 DJ 软件里重新点一下歌单或刷新即可看到最新歌单。');
  }, cls, 'rescan', '正在同步流媒体曲库缓存至 DJ 软件…');
}

function notice(tone, text) {
  feedback.hidden = !text;
  feedback.className = 'notice ' + tone;
  const close = button('', () => { feedback.hidden = true; }, 'quiet', 'close');
  close.setAttribute('aria-label', '关闭提示');
  feedback.replaceChildren(icon(tone === 'good' ? 'check' : 'info'), el('span', {}, [text]), close);
  if (text && feedback.getBoundingClientRect().top < 0) feedback.scrollIntoView({block: 'nearest'});
}

function stopQr() {
  state.qrCleanup?.();
  state.qrCleanup = null;
}

function showExited(heading = 'DJ 串流桥已关闭', detail = '后台服务已停止，系统网络设置已恢复。现在可以关闭这个页面；下次使用时重新打开 DJ Streaming Bridge 即可。') {
  if (state.exited) return;
  state.exited = true;
  stopQr();
  const helperModal = document.querySelector('#helper-update-modal');
  if (helperModal?.open) helperModal.close();
  closeNetExtGuideModal();
  try { state.eventSource?.close(); } catch {}
  state.eventSource = null;
  feedback.hidden = true;
  activity.hidden = true;
  nav.inert = view.inert = state.busy = false;
  nav.replaceChildren();
  const exportBtn = document.querySelector('#export-logs');
  if (exportBtn) exportBtn.disabled = true;
  document.title = 'DJ 串流桥 · 已关闭';
  view.replaceChildren(el('section', {class: 'card'}, [
    title(heading),
    muted(detail),
  ]));
}

function upgradeBanner() {
  const info = state.upgradeNotice;
  if (!info || !info.required) return null;
  const reasons = Array.isArray(info.reasons) && info.reasons.length
    ? el('ul', {class: 'upgrade-reasons'}, info.reasons.map((r) => el('li', {}, [r])))
    : null;
  const redeploy = action('重置并重新部署', async () => {
    if (!window.confirm('将移除旧版本根证书并重新生成安装新版证书，随后自动恢复曲库连接。\n\n您的音乐账号、曲库插件和软件设置都会保留。过程中系统可能会弹出管理员授权提示，确定继续吗？')) return;
    const result = await post('maintenance/redeploy');
    state.upgradeNotice = result.upgradeNotice || {required: false};
    state.refreshNeeded = false;
    state.startError = '';
    await sync({scan: true});
    paint(true);
    notice('good', '已完成重置并重新部署！如果 DJ 软件当前正在运行，请重启一次 DJ 软件以应用新证书。');
  }, 'primary', 'rescan', '正在重置旧证书并重新部署，请留意系统授权提示…');
  return el('section', {class: 'card upgrade-banner', role: 'alert'}, [
    el('div', {class: 'card-head'}, [
      el('div', {}, [
        el('h3', {}, [icon('info'), info.title || '检测到旧版本部署配置，请先重置并重新部署']),
        muted(info.message || '新版本升级了系统证书与连接配置。请先点击下方按钮重置并重新部署，音乐账号与插件会保留。'),
      ]),
    ]),
    reasons,
    actions(redeploy),
  ]);
}

async function run(message, task) {
  if (state.busy) return;
  state.busy = true;
  activity.textContent = message;
  activity.hidden = false;
  nav.inert = view.inert = true;
  view.setAttribute('aria-busy', 'true');
  feedback.hidden = true;
  try {
    await task();
  } catch (error) {
    const text = error instanceof TypeError && /network|fetch|load failed/i.test(error.message)
      ? '连不上串流桥。请确认串流桥正在运行，再从菜单里选择「打开控制面板」。' : error.message;
    if (!view.childElementCount) {
      view.append(el('section', {class: 'card'}, [title('面板加载失败'), muted(text),
        actions(button('重新加载', () => location.reload(), 'primary', 'rescan'))]));
    } else {
      notice('bad', text);
      if (error.code === 'REVISION_MISMATCH') {
        feedback.insertBefore(button('重新加载设置', scanAgain, '', 'rescan'), feedback.lastChild);
      }
    }
  } finally {
    activity.hidden = true;
    nav.inert = view.inert = state.busy = false;
    view.removeAttribute('aria-busy');
    if (state.focusTitle) {
      view.querySelector('h2')?.focus({preventScroll: true});
      state.focusTitle = false;
    }
  }
}

function action(label, task, cls = '', symbol, message = '正在处理…') {
  return button(label, () => run(message, task), cls, symbol);
}

function helperNeedsMandatoryUpdate(helper = state.helper) {
  return Boolean(helper && helper.supported && helper.installed && helper.available && helper.needsUpdate);
}

let helperModalBusy = false;

function syncHelperUpdateModal() {
  const dialog = document.querySelector('#helper-update-modal');
  if (!dialog) return;
  if (state.exited) {
    if (dialog.open) dialog.close();
    return;
  }
  const welcome = document.querySelector('#welcome');
  if (welcome?.open) return;
  if (!helperNeedsMandatoryUpdate()) {
    if (dialog.open && !helperModalBusy) dialog.close();
    return;
  }
  if (!dialog._bound) {
    dialog._bound = true;
    dialog.addEventListener('cancel', (event) => event.preventDefault());
  }
  const helper = state.helper || {};
  const versionsEl = document.querySelector('#helper-update-versions');
  if (versionsEl) {
    const oldVer = helper.version ? 'v' + helper.version : '旧版本';
    const newVer = helper.bundledVersion ? 'v' + helper.bundledVersion : '最新版本';
    versionsEl.textContent = '当前系统免密助手：' + oldVer + ' → 需要更新至：' + newVer;
    versionsEl.hidden = false;
  }
  const okBtn = document.querySelector('#helper-update-ok');
  const retryBtn = document.querySelector('#helper-update-retry-check');
  const uninstallBtn = document.querySelector('#helper-update-uninstall');
  const errorEl = document.querySelector('#helper-update-error');
  const setModalBusy = (busy, okLabel) => {
    helperModalBusy = busy;
    if (okBtn) {
      okBtn.disabled = busy;
      okBtn.textContent = okLabel || '立即更新免密助手（输入 1 次密码）';
    }
    if (retryBtn) retryBtn.disabled = busy;
    if (uninstallBtn) uninstallBtn.disabled = busy;
  };
  if (okBtn && !okBtn._bound) {
    okBtn._bound = true;
    okBtn.addEventListener('click', async () => {
      if (helperModalBusy) return;
      if (errorEl) errorEl.textContent = '';
      setModalBusy(true, '正在更新免密助手，请留意系统密码框…');
      try {
        const result = await post('helper/install');
        if (result.helper) state.helper = result.helper;
        if (result.status === 'pass' && !helperNeedsMandatoryUpdate(result.helper)) {
          setModalBusy(false);
          if (retryBtn) retryBtn.hidden = true;
          if (dialog.open) dialog.close();
          await run('免密助手已更新，正在恢复曲库连接…', async () => {
            await sync({scan: true, start: true, retry: true});
            paint(true);
            notice('good', result.message || 'macOS 免密助手已更新并生效，后续开关网关与退出不再反复弹密码。');
          });
          return;
        }
        setModalBusy(false, '重试更新免密助手');
        if (retryBtn) retryBtn.hidden = false;
        if (errorEl) {
          errorEl.textContent = result.message
            || '新版免密助手已写入系统，但 macOS 尚未允许其后台运行。请前往「系统设置 → 通用 → 登录项与扩展」放行后点击「我已放行，重新检测」。';
        }
      } catch (error) {
        setModalBusy(false);
        if (errorEl) errorEl.textContent = error.message || '更新未完成，请重试。';
      }
    });
  }
  if (retryBtn && !retryBtn._bound) {
    retryBtn._bound = true;
    retryBtn.addEventListener('click', async () => {
      if (helperModalBusy) return;
      if (errorEl) errorEl.textContent = '';
      setModalBusy(true, '正在检测免密助手状态…');
      try {
        const nextHelper = await api('/panel/v1/helper');
        state.helper = nextHelper;
        if (nextHelper.ready && !helperNeedsMandatoryUpdate(nextHelper)) {
          setModalBusy(false);
          retryBtn.hidden = true;
          if (dialog.open) dialog.close();
          await run('免密助手已就绪，正在恢复曲库连接…', async () => {
            await sync({scan: true, start: true, retry: true});
            paint(true);
            notice('good', 'macOS 免密助手已更新并生效，后续开关网关与退出不再反复弹密码。');
          });
          return;
        }
        setModalBusy(false, '立即更新免密助手（输入 1 次密码）');
        if (errorEl) {
          errorEl.textContent = nextHelper.needsUpdate
            ? '仍检测到旧版免密助手，请点击「立即更新免密助手」完成替换。'
            : '尚未检测到免密助手运行，请确认已在「系统设置 → 通用 → 登录项与扩展」中允许，或点击「立即更新免密助手」重试。';
        }
      } catch (error) {
        setModalBusy(false);
        if (errorEl) errorEl.textContent = error.message || '检测失败，请重试。';
      }
    });
  }
  if (uninstallBtn && !uninstallBtn._bound) {
    uninstallBtn._bound = true;
    uninstallBtn.addEventListener('click', async () => {
      if (helperModalBusy) return;
      if (!window.confirm('确定停用并卸载 macOS 免密助手吗？\n\n卸载后将移除旧版后台助手，后续开关 443 网关与退出还原将改为每次弹窗输入管理员密码。')) return;
      if (errorEl) errorEl.textContent = '';
      setModalBusy(true, '正在卸载旧版免密助手…');
      try {
        const result = await post('helper/uninstall');
        if (result.helper) state.helper = result.helper;
        setModalBusy(false);
        if (retryBtn) retryBtn.hidden = true;
        if (dialog.open) dialog.close();
        await run('已卸载免密助手，正在刷新状态…', async () => {
          await sync({scan: true, start: true, retry: true});
          paint(true);
          notice('good', result.message || '已卸载 macOS 免密助手，将改回系统密码授权。');
        });
      } catch (error) {
        setModalBusy(false);
        if (errorEl) errorEl.textContent = error.message || '卸载未完成，请重试。';
      }
    });
  }
  if (!dialog.open) {
    if (errorEl) errorEl.textContent = '';
    if (retryBtn) retryBtn.hidden = true;
    setModalBusy(false);
    dialog.showModal();
    okBtn?.focus();
  }
}

async function autoStart(retry = false) {
  if (state.autoDeclined || !state.scan.wizard.networkPlan.needsHosts) return;
  if (helperNeedsMandatoryUpdate()) return;
  const start = (body) => post('gateway/start', {automatic: true, retry, ...body});
  activity.textContent = '正在检查曲库连接…';
  try {
    let result = await start();
    if (result.confirmationDomains) {
      const tipText = netextReady()
        ? '将以 macOS 进程透明接管模式连接以下曲库域名（不修改系统 hosts，不占用 443 端口，可与 Clash / Sing-box / Xray / VPN / TUN 同时运行）。'
        : connectionNotice;
      const allow = window.confirm('允许串流桥以后自动连接曲库吗？\n\n'
        + tipText + '\n\n' + result.confirmationDomains.join('、'));
      if (!allow) {
        state.autoDeclined = true;
        state.startError = '';
        return;
      }
      activity.textContent = netextReady()
        ? '正在通过进程透明接管连接曲库…'
        : state.helper?.ready ? '正在通过免密助手连接曲库…' : '正在连接曲库，请留意系统授权提示…';
      result = await start({consent: result.confirmationDomains});
    }
    state.startError = result.setup || '';
  } catch (error) {
    state.startError = error.message;
  }
}

async function sync({scan = false, start = false, retry = false} = {}) {
  const fetchHelper = () => api('/panel/v1/helper')
    .catch(() => ({supported: false, available: false, installed: false, running: false, ready: false, needsUpdate: false}));
  const fetchNetExt = () => api('/panel/v1/netext')
    .catch(() => ({supported: false, available: false, preferred: false, running: false, ready: false, needsApproval: false}));
  if (scan) {
    const [scanRes, helperPre, netextPre] = await Promise.all([post('discovery/scan'), fetchHelper(), fetchNetExt()]);
    state.scan = scanRes;
    state.manualPaths = scanRes.manualPaths || {};
    state.helper = helperPre || state.helper;
    state.netext = netextPre || state.netext;
    if (state.scan.upgradeNotice) state.upgradeNotice = state.scan.upgradeNotice;
  } else if (start) {
    const [helperPre, netextPre] = await Promise.all([fetchHelper(), fetchNetExt()]);
    state.helper = helperPre || state.helper;
    state.netext = netextPre || state.netext;
  }
  if (start) await autoStart(retry);
  const [data, accounts, gateway, plan, helper, netext] = await Promise.all([
    api('/panel/v1/bindings'), api('/panel/v1/accounts'), api('/panel/v1/gateway'), api('/panel/v1/integration/plan'),
    fetchHelper(), fetchNetExt(),
  ]);
  state.data = data;
  state.accounts = accounts.accounts;
  state.lastVerify = accounts.lastVerify;
  for (const result of state.lastVerify?.results || []) {
    if (result.status !== 'unknown') continue;
    const profile = accountFor(result.provider)?.profiles.find((p) => p.id === result.profileId);
    if (profile?.signedIn && (!profile.verifiedAt || profile.verifiedAt < state.lastVerify.at)) profile.status = 'unknown';
  }
  state.gateway = gateway;
  state.plan = plan;
  state.helper = helper || state.helper;
  state.netext = netext || state.netext;
  if (!gateway.running) state.refreshNeeded = false;
  if (gatewayOn()) state.startError = '';
  state.providers = data.providerOptions.filter((p) => p.installed && !p.virtualHostOnly);
  state.clients = data.clients.map((c) => {
    const found = state.scan.clients.find((item) => item.clientId === c.client);
    return {...c, ...found, detected: Boolean(found), displayName: found?.displayName || c.displayName || c.client};
  }).filter((c) => c.detected || activeSlots(c).length || clientVHostBindings(c).length);
  state.clients.sort((a, b) => Number(b.running || false) - Number(a.running || false)
    || Number(b.detected) - Number(a.detected)
    || (activeSlots(b).length + clientVHostBindings(b).length) - (activeSlots(a).length + clientVHostBindings(a).length));
  if (!currentClient()) state.focus = state.clients[0]?.client;
  if (scan) state.checkedAt = new Date();
}

function canLeave() {
  return !state.dirty || window.confirm('放弃未保存的修改吗？');
}

function go(tab, step = 0) {
  if (!canLeave()) return;
  feedback.hidden = true;
  state.tab = tab;
  state.step = step;
  state.dirty = false;
  state.editingClient = null;
  if (tab === 'sections') {
    paint(true);
    if (!state.sec.loaded) loadSections().catch(() => {});
    return;
  }
  if (tab === 'playlists') {
    paint(true);
    if (!state.pl.loaded) loadPlaylistsOrder({provider: state.pl.provider}).catch(() => {});
    return;
  }
  paint(true);
}

function paint(move = false) {
  stopQr();
  const wizard = state.tab === 'wizard';
  const editing = state.tab === 'edit';
  document.body.classList.toggle('guiding', wizard);
  nav.replaceChildren(...(wizard
    ? [button(hasAnyConfigured() ? '返回首页' : '稍后设置', () => go('home'), 'quiet')]
    : tabs.map(([id, label]) => {
      const item = button(label, () => go(id), '', id);
      if (id === (editing ? 'home' : state.tab)) item.setAttribute('aria-current', 'page');
      return item;
    })));
  if (wizard) renderWizard();
  else if (editing) view.replaceChildren(el('section', {class: 'card wizard-card'}, chooseLibraries(currentClient())));
  else if (state.tab === 'home') renderHome();
  else if (state.tab === 'sections') renderSections();
  else if (state.tab === 'playlists') renderPlaylists();
  else if (state.tab === 'accounts') renderAccounts();
  else renderSettings();
  syncHelperUpdateModal();
  if (move) {
    window.scrollTo(0, 0);
    if (state.busy) state.focusTitle = true;
    else view.querySelector('h2')?.focus({preventScroll: true});
  }
}

function appMark(client) {
  const initials = {djay: 'dj', rekordbox: 'rb', serato: 'S', virtualdj: 'V', traktor: 'T', crossdj: 'C'};
  return el('span', {class: 'mark ' + client.client, 'aria-hidden': 'true'}, [initials[client.client] || icon('disc')]);
}

function clientMeta(client) {
  const bits = [];
  if (client.version) bits.push('v' + client.version);
  if (client.installCount > 1) bits.push('共 ' + client.installCount + ' 个版本');
  if (client.running) bits.push('运行中');
  return bits.join(' · ') || '已安装';
}

function scanAgain() {
  return run('正在查找 DJ 软件…', async () => {
    if (!canLeave()) return;
    state.dirty = false;
    await sync({scan: true});
    if (state.tab === 'wizard' && !currentClient()?.detected) state.step = 0;
    paint();
  });
}

function manualClientPathBox({defaultClient = null, compact = false} = {}) {
  const manual = state.manualPaths || {};
  const detectedIds = new Set((state.scan?.clients || []).map((c) => c.clientId));
  const manualOptions = MANUAL_CLIENT_OPTIONS.filter(([id]) => !(state.platform === 'win32' && id === 'crossdj'));
  const initialClient = (defaultClient && manualOptions.some(([id]) => id === defaultClient) ? defaultClient : null)
    || manualOptions.find(([id]) => !detectedIds.has(id))?.[0]
    || 'virtualdj';

  const select = el('select', {'aria-label': '选择 DJ 软件'}, manualOptions.map(([id, label]) =>
    el('option', {value: id}, [label])));
  select.value = initialClient;

  const placeholder = state.platform === 'win32'
    ? '粘贴安装目录或主程序路径，如 D:\\VirtualDJ\\virtualdj.exe'
    : '粘贴应用路径，如 /Applications/VirtualDJ.app';
  const input = el('input', {
    type: 'text',
    class: 'manual-path-input',
    placeholder,
    value: manual[initialClient] || '',
    'aria-label': 'DJ 软件安装路径或主程序路径',
  });
  select.onchange = () => { input.value = (state.manualPaths || {})[select.value] || ''; };

  async function savePath(targetPath) {
    const cleanPath = String(targetPath || '').trim();
    if (!cleanPath) {
      notice('bad', '请先选择文件或粘贴 DJ 软件的安装路径。');
      return;
    }
    const result = await post('clients/manual-paths', {clientId: select.value, path: cleanPath});
    state.manualPaths = result.paths || {};
    await sync({scan: true});
    state.focus = result.clientId;
    paint();
    notice('good', '已保存 ' + clientName(result.clientId) + ' 的路径并完成扫描。');
  }

  const pickBtn = action('浏览选择', async () => {
    const picked = await post('clients/pick-path', {clientId: select.value});
    if (picked.cancelled || !picked.path) return;
    input.value = picked.path;
    await savePath(picked.path);
  }, '', 'search', '请在弹出的系统窗口中选择 DJ 软件主程序…');

  const saveBtn = action('保存并扫描', () => savePath(input.value), 'primary', 'check', '正在校验路径并重新扫描…');
  input.onkeydown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveBtn.click();
    }
  };

  const savedRows = Object.entries(manual)
    .filter(([, file]) => typeof file === 'string' && file.trim())
    .map(([id, file]) => el('div', {class: 'manual-path-saved'}, [
      el('div', {class: 'manual-path-meta'}, [
        el('strong', {}, [clientName(id)]),
        el('code', {class: 'manual-path-code'}, [file]),
      ]),
      action('移除', async () => {
        const res = await api('/panel/v1/clients/manual-paths/' + id, {method: 'DELETE'});
        state.manualPaths = res.paths || {};
        await sync({scan: true});
        paint();
        notice('good', '已移除 ' + clientName(id) + ' 的手动路径设置。');
      }, 'quiet', 'close', '正在移除手动路径并重新扫描…'),
    ]));

  return el('div', {class: 'manual-path-box'}, [
    compact ? null : el('strong', {}, ['手动指定 DJ 软件路径']),
    muted(state.platform === 'win32'
      ? '支持直接选择 .exe 主程序文件，或粘贴安装目录（例如 D:\\VirtualDJ）。'
      : '支持直接选择 .app 应用，或粘贴完整应用路径（例如 /Applications/VirtualDJ.app）。'),
    el('div', {class: 'manual-path-row'}, [select, input]),
    actions(pickBtn, saveBtn),
    savedRows.length ? el('div', {class: 'manual-path-list'}, savedRows) : null,
  ]);
}

function missingApps() {
  return el('div', {class: 'empty'}, [
    icon('search'), el('h3', {}, [state.scan.scanFailed ? '软件扫描失败' : '没有找到 DJ 软件']),
    muted(state.platform === 'win32'
      ? '如果你把 DJ 软件装在自定义盘符或绿色目录，可以在下方手动选择主程序文件或粘贴安装路径；也可以先打开一次 DJ 软件再点「重新扫描」。'
      : '请把 DJ 软件放进「应用程序」文件夹，或在下方手动选择应用位置，也可以打开一次 DJ 软件后再点「重新扫描」。'),
    actions(button('重新扫描', scanAgain, 'primary', 'rescan')),
    manualClientPathBox(),
    more('仅使用自定义代理插件（无需 DJ 软件）', [
      muted('如果你只需要通过自定义虚拟主机插件接管特定域名，可以直接在下方拖入 .js 插件，确认后将进入独立代理模式。'),
      pluginManager(),
    ]),
  ]);
}

function vhostRouteRows(list) {
  return list.map((item) => {
    const domains = Array.isArray(item.domains) && item.domains.length ? item.domains.join('、') : '未声明域名';
    const note = item.status === 'missing' ? '缺少插件' : domains;
    return el('div', {class: 'route'}, [
      el('span', {class: 'source'}, ['虚拟主机']), icon('arrow'),
      el('strong', {}, [item.displayName || providerName(item.providerId)]),
      el('small', {class: item.status === 'missing' ? 'warn' : 'muted'}, [note]),
    ]);
  });
}

function standaloneTask(list) {
  if (state.scan.catalogRunning === false) return {
    kind: 'rescan', label: '服务未启动', heading: '本机服务未启动',
    text: '请重启串流桥。如果同时开了多个串流桥，请先全部退出。仍有问题时，点右上角的「导出日志到桌面」。', cta: '重新检查',
  };
  const missing = list.filter((item) => item.status === 'missing');
  if (missing.length) return {
    kind: 'missing', label: '缺少插件',
    heading: '找不到 ' + missing.map((item) => item.displayName || providerName(item.providerId)).join('、') + ' 的插件文件',
    text: '请重新拖入插件，或在「设置与帮助 → 曲库插件」中停用该绑定。', cta: '重新添加插件',
  };
  if (!state.gateway.supported || !state.gateway.needsGateway) return {
    kind: 'unsupported', label: '未声明域名', heading: '插件尚未声明需要接管的虚拟主机域名',
    text: '请在插件中导出 virtualHosts 域名映射，或前往「设置与帮助」查看插件状态。', cta: '查看设置',
  };
  if (!state.plan.certTrusted) return {
    kind: 'cert', label: '需要授权', heading: '安装并信任本机根证书',
    text: '让系统信任本机 443 网关的 HTTPS 连接，才能由自定义插件接管目标域名。系统可能会要求管理员授权，以后可随时移除证书。',
    cta: '安装并验证证书',
  };
  if (state.gateway.external) return {
    kind: 'rescan', label: '端口被占用', heading: '另一个程序正在使用端口 ' + state.gateway.port,
    text: '请先关闭占用端口的程序，再重新检查连接。', cta: '重新检查',
  };
  if (!gatewayOn() || state.refreshNeeded || state.gateway.needsRefresh) {
    const refresh = state.refreshNeeded || state.gateway.needsRefresh;
    return {
      kind: state.startError ? 'retry' : 'start',
      label: state.startError ? '连接失败' : refresh ? '需要刷新' : '等待启动',
      heading: state.startError ? '网关启动失败' : refresh ? '域名列表已变更，请刷新连接' : '启动自定义插件网关',
      text: state.startError || '串流桥会临时修改目标域名在本机的 hosts 记录，并监听 443 端口。停止网关或退出串流桥后，hosts 会恢复原状。',
      cta: state.startError ? '重新连接' : refresh ? '刷新连接' : '启动网关',
    };
  }
  return {
    kind: 'ready', label: '生效中',
    heading: '自定义虚拟主机插件已生效',
    text: '目标域名的本机流量已接入自定义插件处理，保持串流桥在后台运行即可持续生效。',
  };
}

function renderStandaloneCard(list, {wizard = false} = {}) {
  const task = standaloneTask(list);
  const ready = task.kind === 'ready';
  let ctaNode = null;
  if (task.kind === 'cert') {
    ctaNode = action(task.cta, installCertificate, 'primary', 'check', '正在验证证书，请留意系统授权提示…');
  } else if (task.kind === 'start') {
    const startBtn = action(task.cta, startManually, 'primary', 'play',
      netextReady() ? '正在通过进程透明接管启动网关…'
        : state.helper?.ready ? '正在通过免密助手启动网关…' : '正在启动网关，请留意系统授权提示…');
    ctaNode = !netextReady() && state.helper?.supported && state.helper?.available && !state.helper?.ready
      ? actions(action('安装免密助手（以后免密）', installMacHelper, 'quiet', 'settings', '正在安装 macOS 免密助手，请留意系统授权提示…'), startBtn)
      : actions(startBtn);
  } else if (task.kind === 'retry') {
    ctaNode = actions(retryButton());
  } else if (task.kind === 'rescan') {
    ctaNode = actions(button(task.cta, scanAgain, 'primary', 'rescan'));
  } else if (task.kind === 'unsupported') {
    ctaNode = actions(button(task.cta, () => go('settings'), 'primary', 'settings'));
  }
  const domains = [...new Set(list.flatMap((item) => item.domains || []))];
  return el('section', {class: 'card focus-card', 'aria-label': '自定义插件独立网关'}, [
    el('div', {class: 'card-head'}, [
      el('div', {class: 'app-name'}, [
        el('span', {class: 'mark', 'aria-hidden': 'true'}, [icon('settings')]),
        el('div', {}, [
          el('h3', {}, ['自定义插件网关（独立模式）']),
          muted('无需 DJ 软件即可通过 443 网关运行自定义虚拟主机插件'),
        ]),
      ]),
      pill(ready ? 'pass' : 'warn', task.label),
    ]),
    el('div', {class: 'routes'}, vhostRouteRows(list)),
    el('div', {class: 'next ' + (ready ? 'ready' : '')}, [
      el('h3', {}, [icon(ready ? 'play' : 'info'), task.heading]),
      ready
        ? el('div', {class: 'quick-guide'}, [
          el('strong', {}, [domains.length ? '当前接管域名：' + domains.join('、') : '443 网关运行中']),
          muted(backgroundTip),
        ])
        : muted(task.text),
      task.kind === 'missing' ? pluginManager() : null,
      ctaNode,
    ]),
    more('添加或更新插件', [pluginManager()]),
    el('div', {class: 'card-foot'}, [
      button('扫描 DJ 软件', scanAgain, 'quiet', 'rescan'),
      wizard && ready
        ? button('进入首页', () => go('home'), 'primary', 'check')
        : button('管理插件与网关', () => go('settings'), 'quiet', 'settings'),
    ]),
  ]);
}


function nextTask(client) {
  const slots = activeSlots(client);
  const vhosts = clientVHostBindings(client);
  const hasVHost = vhosts.length > 0;
  const needsGw = !isNative(client) || hasVHost;
  if (!client.detected) return {
    kind: 'rescan', label: '未检测到软件', heading: '找不到 ' + client.displayName,
    text: '曲库设置已保留。请确认软件还在原来的位置，再点「重新扫描」。', cta: '重新扫描',
  };
  if (state.scan.catalogRunning === false) return {
    kind: 'rescan', label: '服务未启动', heading: '曲库服务未启动',
    text: '请重启串流桥。如果同时开了多个串流桥，请先全部退出。仍有问题时，点右上角的「导出日志到桌面」。', cta: '重新检查',
  };
  if (!slots.length && !hasVHost) return {
    kind: 'library', label: '未连接曲库', heading: '为 ' + client.displayName + ' 选择曲库',
    text: isNative(client) && ['installed', 'protected'].includes(state.plan.pluginState)
      ? '已找到 DJMusicBridge 插件。选好曲库并登录后，就可以在 VirtualDJ 里搜歌了。'
      : '先选一个常用的音乐平台，或拖入自定义插件。以后可以随时更换或追加。', cta: '选择曲库',
  };
  const missing = [...slots.filter((s) => s.status === 'missing'), ...vhosts.filter((v) => v.status === 'missing')];
  if (missing.length) return {
    kind: 'missing', label: '缺少插件',
    heading: '找不到 ' + missing.map((s) => providerName(s.providerId)).join('、') + ' 的插件',
    text: '原有设置已保留。请重新添加插件，或在设置中停用绑定。', cta: '添加插件',
  };
  if (slots.some((s) => s.status === 'inactive') || vhosts.some((v) => v.status === 'inactive')) return {
    kind: 'reload', label: '插件未加载', heading: '已找到插件文件',
    text: '重新加载后，就可以继续使用原来的设置。', cta: '重新加载',
  };
  for (const slot of slots) {
    const name = providerName(slot.providerId);
    if (slot.status === 'login') return {
      kind: 'login', label: '需要登录', heading: '登录' + name, slot,
      text: '登录后，其他 DJ 软件也可以用这个账号访问曲库。', cta: '登录' + name,
    };
    if (slot.status === 'profile') return {
      kind: 'profile', label: '需要更换账号', heading: name + '的指定账号已失效', slot,
      text: '请换一个已登录的账号，或选择「跟随当前账号」。', cta: '更换账号',
    };
  }
  if (isNative(client) && slots.length > 0 && !['installed', 'protected'].includes(state.plan.pluginState)) {
    return {
      kind: 'plugin', label: '需要安装插件', heading: '安装 VirtualDJ 插件',
      text: '安装后，请' + (client.running ? '重启' : '打开') + ' VirtualDJ，在左侧的「网络曲库」里选择 DJMusicBridge。',
      cta: '安装 VirtualDJ 插件',
    };
  }
  if (needsGw) {
    if (!state.gateway.supported || !state.gateway.needsGateway) {
      return {
        kind: 'unsupported', label: '入口不可用', heading: '当前版本不支持这个曲库入口',
        text: '设置已保存。请到「设置与帮助 → 自检与日志」里点「开始自检」。', cta: '查看设置',
      };
    }
    if (!state.plan.certTrusted) {
      return {
        kind: 'cert', label: '需要授权', heading: slots.length ? '允许 ' + client.displayName + ' 连接本机曲库' : '安装并信任本机根证书',
        text: '使用这个入口需要在本机安装并信任串流桥的根证书。系统可能会要求管理员授权。以后可以在「设置与帮助 → 异常重置与卸载」中移除证书。',
        cta: '安装并验证证书',
      };
    }
    if (state.gateway.external) {
      return {
        kind: 'rescan', label: '端口被占用', heading: '另一个程序正在使用端口 ' + state.gateway.port,
        text: '请先关闭占用端口的程序，再重新检查连接。', cta: '重新检查',
      };
    }
    if (!gatewayOn() || state.refreshNeeded || state.gateway.needsRefresh) {
      const refresh = state.refreshNeeded || state.gateway.needsRefresh;
      return {
        kind: state.startError ? 'retry' : 'start',
        label: state.startError ? '连接失败' : refresh ? '需要刷新' : '等待连接',
        heading: state.startError ? '网关连接失败' : refresh ? '配置已更改，请刷新连接' : (slots.length ? '连接在线曲库' : '启动自定义插件网关'),
        text: state.startError || '串流桥会临时修改本机的 hosts 文件，并监听 443 端口。停止网关或退出串流桥后，hosts 会恢复原状。',
        cta: state.startError ? '重新连接' : refresh ? '刷新连接' : (slots.length ? '连接曲库' : '启动网关'),
      };
    }
  }
  const protectedPlugin = isNative(client) && slots.length > 0 && state.plan.pluginState === 'protected';
  const pending = slots.find((slot) => slotProfiles(slot).some((p) => p.status === 'unknown'));
  if (!slots.length && hasVHost) {
    return {
      kind: 'ready', label: '生效中', protectedPlugin: false, pending: null,
      heading: '自定义虚拟主机插件已生效',
      text: '自定义插件已接入本机 443 网关，保持串流桥在后台运行即可持续生效。',
    };
  }
  return {
    kind: 'ready', label: pending ? '账号待验证' : protectedPlugin ? '请检查插件' : '生效中',
    protectedPlugin, pending,
    heading: (client.running ? '回到 ' : '打开 ') + client.displayName + ' 搜歌',
    text: protectedPlugin ? '已保留原来的同名插件。请确认 VirtualDJ 的「网络曲库」里有 DJMusicBridge。' : backgroundTip,
  };
}

function slotProfiles(slot) {
  const account = accountFor(slot.providerId);
  if (!account) return [];
  const {libraryProfileIds, playbackProfileId} = slot.accountConfig;
  return account.profiles.filter((p) => p.id === playbackProfileId ||
    (libraryProfileIds.length ? libraryProfileIds.includes(p.id) : p.active));
}

function slotSummary(slot) {
  if (slot.status === 'missing') return '缺少插件';
  if (slot.status === 'inactive') return '未加载';
  if (slot.status === 'login') return '未登录';
  if (slot.status === 'profile') return '指定账号已失效';
  if (isNoAuth(slot.providerId)) return '免登录';
  const account = accountFor(slot.providerId);
  if (!account) return '已就绪';
  const {libraryProfileIds, playbackProfileId} = slot.accountConfig;
  const profiles = account.profiles;
  const names = libraryProfileIds.length
    ? profiles.filter((p) => libraryProfileIds.includes(p.id)) : profiles.filter((p) => p.active);
  const play = profiles.find((p) => p.id === playbackProfileId);
  const labels = [names.map(profileName).join('、') || '已登录'];
  if (play) labels.push('播放账号 ' + profileName(play));
  if (play?.status === 'unknown' || names.some((p) => p.status === 'unknown')) labels.push('待验证');
  return labels.join(' / ');
}

function connections(client) {
  const rows = activeSlots(client).map((slot) =>
    el('div', {class: 'route'}, [
      el('span', {class: 'source'}, [slot.label]), icon('arrow'),
      el('strong', {}, [providerName(slot.providerId)]),
      el('small', {class: slot.status === 'ready' ? 'muted' : 'warn'}, [slotSummary(slot)]),
    ]));
  rows.push(...vhostRouteRows(clientVHostBindings(client)));
  return el('div', {class: 'routes'}, rows);
}

function instructions(client) {
  const slots = activeSlots(client);
  const vhosts = clientVHostBindings(client);
  if (!slots.length && vhosts.length) {
    const domains = [...new Set(vhosts.flatMap((v) => v.domains || []))];
    return el('ol', {class: 'instructions'}, [
      el('li', {}, [el('strong', {}, ['保持串流桥在后台运行']), muted('当前通过本机 443 网关接管：' + (domains.join('、') || '自定义虚拟主机') + '。')]),
      el('li', {}, [el('strong', {}, ['如需管理或停用']), muted('前往「设置与帮助 → 曲库插件」可随时更新、停用或新增自定义插件。')]),
    ]);
  }
  const native = isNative(client);
  const names = slots.map((s) => '「' + s.label + '」').join('或');
  const lines = native ? [
    ['在左侧展开「网络曲库」', '选择 DJMusicBridge。如果刚装好插件，请先重启 VirtualDJ。'],
    ['在歌曲列表右上角搜歌', '即使显示「0 Songs」，也可以在放大镜旁输入歌名或歌手名。' + (slots.length > 1 ? '搜索结果会包含两个曲库的歌曲。' : '')],
    ['把歌曲拖到左盘或右盘', '等歌曲加载完，按播放键试听。'],
  ] : [
    ['在 ' + client.displayName + ' 里选择' + names, '点「登录」打开曲库。如果已经登录，可以直接搜歌。'],
    ['搜索歌曲', '输入歌名或歌手名，再从结果里选一首歌。'],
    ['把歌曲拖到卡座上', '等歌曲加载完，按播放键试听。'],
  ];
  return el('ol', {class: 'instructions'}, lines.map(([name, detail]) =>
    el('li', {}, [el('strong', {}, [name]), muted(detail)])));
}

function quickGuide(client) {
  const slots = activeSlots(client);
  const vhosts = clientVHostBindings(client);
  if (!slots.length && vhosts.length) {
    const domains = [...new Set(vhosts.flatMap((v) => v.domains || []))];
    return [
      el('strong', {}, ['自定义虚拟主机：' + (domains.join('、') || '已接入 443 网关')]),
      muted(backgroundTip),
    ];
  }
  if (isNative(client)) return [
    el('strong', {}, ['网络曲库 → DJMusicBridge']),
    muted('即使显示「0 Songs」，也可以在歌曲列表右上角输入歌名或歌手名。'),
  ];
  const rbRestart = client.client === 'rekordbox' && client.running
    ? ' 如果 Rekordbox 是在绑定曲库或刷新连接前就已经打开的，请先重启一次 Rekordbox 再点登录。'
    : '';
  return [
    el('strong', {}, [slots.map((s) => s.label).join(' 或 ') + ' → 登录']),
    muted('第一次使用时，请在 DJ 软件里点「登录」。如果已经登录，可以直接搜歌。' + rbRestart),
  ];
}

function disconnectButton(client) {
  return action('断开曲库', async () => {
    if (!window.confirm('断开 ' + client.displayName + ' 的全部曲库吗？音乐账号和其他软件的设置都会保留。')) return;
    const slots = Object.fromEntries(client.slots.map((s) => [s.slot, null]));
    await saveSlots(client, slots, slots);
    go('home');
    const reminder = state.refreshNeeded ? '请到「设置与帮助 → 本机连接」点' + (state.gateway.needsGateway ? '「刷新连接」。' : '「停止网关并还原 hosts」。') : '';
    notice(reminder ? 'warn' : 'good', '已断开 ' + client.displayName + ' 的曲库连接。音乐账号已保留。' + reminder);
  }, 'danger');
}

function homeAction(task) {
  if (task.kind === 'reload') return reloadButton(currentClient());
  if (task.kind === 'rescan') return button(task.cta, scanAgain, 'primary', 'rescan');
  if (task.kind === 'retry') return retryButton();
  if (task.kind === 'start') return action(task.cta, startManually, 'primary', 'play', '正在连接曲库…');
  if (task.kind === 'unsupported') return button(task.cta, () => go('settings'), 'primary', 'settings');
  if (task.kind === 'profile') return button(task.cta, () => {
    state.editingClient = currentClient().client;
    state.dirty = false;
    paint();
  }, 'primary', 'edit');
  if (task.kind === 'library') return button(task.cta, () => go('wizard', 1), 'primary', 'arrow');
  return button(task.kind === 'cert' ? '查看授权说明' : task.kind === 'plugin' ? '继续设置' : task.cta,
    () => go('wizard', 2), 'primary', 'arrow');
}

function buildSlotEditRow(draft, {native, onChange}) {
  const {slot} = draft;
  const options = el('div', {class: 'slot-options'});
  const select = el('select', {'aria-label': slot.label + ' 使用的曲库', onchange: () => {
    draft.providerId = select.value || null;
    draft.config = draft.providerId === slot.providerId ? structuredClone(slot.accountConfig)
      : {libraryProfileIds: [], playbackProfileId: null, mergeLabel: true};
    showOptions();
    onChange();
  }}, [
    el('option', {value: ''}, [native ? '暂不使用' : '保留原服务']),
    slot.status === 'missing' ? el('option', {value: slot.providerId, disabled: true}, [providerName(slot.providerId) + '（缺少插件）']) : null,
    ...state.providers.map((provider) => el('option', {value: provider.id}, [provider.displayName])),
  ]);
  select.value = draft.providerId || '';
  function showOptions(keepOpen = false) {
    const account = accountFor(draft.providerId);
    const {libraryProfileIds, playbackProfileId} = draft.config;
    options.replaceChildren();
    if (!draft.providerId) return;
    if (isNoAuth(draft.providerId)) {
      options.append(el('small', {class: 'pass'}, ['免登录插件，无需配置账号']));
      return;
    }
    const current = account?.profiles.find((p) => p.active);
    const custom = libraryProfileIds.length || playbackProfileId;
    const status = !account?.signedIn ? '未登录' : custom ? '已指定账号' : current ? '当前账号：' + profileName(current) : '已登录';
    if (account?.signedIn || custom) {
      options.append(el('small', {class: 'muted'}, [status]));
      const details = accountOptions(slot, account, draft.config, () => {
        showOptions(true);
        onChange();
      });
      if (keepOpen) details.open = true;
      options.append(details);
    } else options.append(el('small', {class: 'warn'}, ['保存后请登录音乐平台']));
  }
  showOptions();
  return el('div', {class: 'slot'}, [
    el('div', {class: 'split'}, [
      el('div', {}, [el('strong', {}, [slot.label]), muted(native ? slot.slot === 'one' ? '常用曲库' : '添加后可同时搜索两个曲库' : slot.detail)]),
      select,
    ]), options,
  ]);
}

function renderInlineEditor(client) {
  const native = isNative(client);
  const drafts = client.slots.map((slot) => ({
    slot, providerId: slot.providerId, config: structuredClone(slot.accountConfig),
  }));
  const hint = el('small', {class: 'muted', role: 'status'});
  const cancel = button('取消', () => {
    state.dirty = false;
    state.editingClient = null;
    paint();
  }, 'quiet');
  const done = action('完成', async () => {
    if (state.dirty) {
      const slots = {}, accounts = {};
      for (const {slot, providerId, config} of drafts) {
        slots[slot.slot] = providerId;
        accounts[slot.slot] = providerId ? config : null;
      }
      await saveSlots(client, slots, accounts);
      state.editingClient = null;
      paint();
      notice('good', '已更新 ' + client.displayName + ' 的曲库。');
      return;
    }
    state.editingClient = null;
    paint();
  }, 'primary', 'check', '正在保存曲库设置…');

  function update() {
    state.dirty = drafts.some(({slot, providerId, config}) =>
      providerId !== slot.providerId || JSON.stringify(config) !== JSON.stringify(slot.accountConfig));
    const selected = drafts.filter((d) => d.providerId);
    const missing = selected.some((d) => !state.providers.some((p) => p.id === d.providerId));
    const invalid = selected.some(({providerId, config}) => {
      const ids = [...config.libraryProfileIds, config.playbackProfileId].filter(Boolean);
      return ids.some((id) => !accountFor(providerId)?.profiles.some((p) => p.id === id && p.signedIn));
    });
    done.disabled = missing || invalid;
    hint.textContent = missing ? '缺少插件，请添加插件或更换曲库。'
      : invalid ? '指定的账号已失效，请重新选择。'
        : state.dirty ? '调整完点击「完成」即可保存并生效。' : '';
  }

  const slotRows = drafts.map((draft) => buildSlotEditRow(draft, {native, onChange: update}));
  update();
  return {
    headActions: actions(cancel, done),
    body: el('div', {class: 'inline-editor'}, [
      muted(native
        ? '直接切换槽位使用的音乐平台，点「完成」后生效。'
        : '每个入口都可单独选择音乐平台和指定账号，调整完点「完成」恢复视图。'),
      el('div', {class: 'slots'}, slotRows),
      hint,
      more('添加曲库插件', [pluginManager()], client.slots.some((s) => s.status === 'missing')),
    ]),
  };
}

function renderHome() {
  const client = currentClient();
  const standalone = standaloneVHostBindings();
  const header = el('div', {class: 'page-head'}, [
    title(client ? '我的 DJ 软件' : standalone.length ? '自定义插件网关' : '我的 DJ 软件'),
    (client || standalone.length) ? actions(el('small', {class: 'muted'}, ['上次检查 ' + formatTime(state.checkedAt)]),
      state.providers.length ? syncCatalogButton('btn-tool') : null,
      button('刷新状态', scanAgain, 'btn-tool', 'rescan')) : null,
  ]);
  const banner = upgradeBanner();
  const modeBar = renderTrafficModeBar();
  if (!client) {
    if (standalone.length) {
      view.replaceChildren(...[banner, header, modeBar, renderStandaloneCard(standalone)].filter(Boolean));
      return;
    }
    view.replaceChildren(...[banner, header, modeBar, el('section', {class: 'card'}, [missingApps()])].filter(Boolean));
    return;
  }
  const choices = el('div', {class: 'clients', role: 'group', 'aria-label': '选择要查看的 DJ 软件'}, state.clients.map((item) => {
    const task = nextTask(item);
    const selected = client === item;
    return el('button', {
      type: 'button', class: 'client-option', 'aria-pressed': String(selected), onclick: () => {
        if (selected || !canLeave()) return;
        state.dirty = false;
        state.editingClient = null;
        state.focus = item.client;
        feedback.hidden = true;
        paint();
        view.querySelector('.client-option[aria-pressed=true]').focus({preventScroll: true});
      },
    }, [
      appMark(item),
      el('span', {class: 'client-name'}, [
        el('strong', {}, [item.displayName]),
        el('small', {class: task.kind === 'ready' && !task.protectedPlugin && !task.pending ? 'pass' : task.kind === 'library' ? 'muted' : 'warn'}, [task.label]),
      ]),
      item.running ? el('span', {class: 'live-dot', title: '软件运行中', 'aria-label': '软件运行中'}) : null,
    ]);
  }));
  const task = nextTask(client);
  const slots = activeSlots(client);
  const vhosts = clientVHostBindings(client);
  const linked = slots.length > 0 || vhosts.length > 0;
  const ready = task.kind === 'ready';
  const editingHere = state.editingClient === client.client;
  const inline = editingHere ? renderInlineEditor(client) : null;
  const footButtons = [
    state.accounts.length ? button('管理音乐账号', () => go('accounts'), 'quiet', 'accounts') : null,
    vhosts.length ? button('管理自定义插件', () => go('settings'), 'quiet', 'settings') : null,
    slots.length ? disconnectButton(client) : null,
  ].filter(Boolean);
  const detail = el('section', {class: 'card focus-card', 'aria-label': client.displayName}, [
    el('div', {class: 'card-head'}, [
      el('div', {class: 'app-name'}, [
        appMark(client), el('div', {}, [
          el('h3', {}, [client.displayName]), muted(client.detected ? clientMeta(client) : '已保存设置'),
        ]),
      ]),
      editingHere ? inline.headActions
        : (slots.length || state.providers.length ? button('编辑曲库', () => {
          state.editingClient = client.client;
          state.dirty = false;
          paint();
        }, 'quiet', 'edit') : null),
    ]),
    editingHere ? inline.body : (linked ? connections(client) : null),
    editingHere ? null : el('div', {class: 'next ' + (ready ? 'ready' : '')}, [
      el('h3', {}, [icon(ready ? 'play' : 'info'), ready ? task.heading : task.heading]),
      ready ? el('div', {class: 'quick-guide'}, quickGuide(client)) : muted(task.text),
      task.protectedPlugin ? muted(task.text) : null,
      task.pending ? actions(verifyButton(task.pending.providerId)) : null,
      ready ? more(slots.length ? '查看试播步骤' : '查看运行说明', [instructions(client), muted(backgroundTip)])
        : actions(homeAction(task)),
      !client.detected ? more('软件安装在新位置？手动指定路径', [manualClientPathBox({defaultClient: client.client, compact: true})], true) : null,
    ]),
    linked && !editingHere && footButtons.length ? el('div', {class: 'card-foot'}, footButtons) : null,
  ]);
  view.replaceChildren(...[banner, header, modeBar, el('div', {class: 'dashboard'}, [choices, detail]),
    standalone.length ? renderStandaloneCard(standalone) : null].filter(Boolean));
}

function progress(index) {
  return el('ol', {class: 'steps', 'aria-label': '连接曲库的步骤'}, steps.map((label, n) => el('li', {
    class: n < index ? 'done' : n === index ? 'active' : '',
    'aria-current': n === index ? 'step' : null,
  }, [el('span', {}, [n < index ? icon('check') : String(n + 1)]), label])));
}

function wizardTitle(heading, text) {
  return el('div', {class: 'wizard-title'}, [title(heading), muted(text)]);
}

function footer(left, right) {
  return el('div', {class: 'card-foot'}, [left, right]);
}

function chooseClient() {
  const available = state.clients.filter((c) => c.detected);
  if (!available.length) {
    const standalone = standaloneVHostBindings();
    if (standalone.length) return [renderStandaloneCard(standalone, {wizard: true})];
    return [missingApps()];
  }
  const next = button('下一步', () => go('wizard', 1), 'primary', 'arrow');
  const options = available.map((client) => {
    const checked = client.client === state.focus;
    return el('label', {class: 'choice'}, [
      el('input', {type: 'radio', name: 'client', value: client.client, checked,
        onchange: () => { state.focus = client.client; next.disabled = false; }}),
      appMark(client),
      el('span', {class: 'client-name'}, [
        el('strong', {}, [client.displayName]), el('small', {class: 'muted'}, [clientMeta(client)]),
      ]),
    ]);
  });
  next.disabled = !available.some((client) => client.client === state.focus);
  return [
    wizardTitle('你用哪款 DJ 软件？', '先选一款。以后可以在首页为其他软件单独设置曲库。'),
    el('div', {class: 'choices', role: 'radiogroup', 'aria-label': 'DJ 软件'}, options),
    more('没找到你想用的 DJ 软件？手动指定安装路径', [manualClientPathBox({compact: true})]),
    footer(button('重新扫描', scanAgain, 'quiet', 'rescan'), next),
  ];
}

function renderWizard() {
  const client = currentClient();
  if (!client) state.step = 0;
  const task = client && nextTask(client);
  const index = state.step === 2 && task.kind === 'ready' ? 3 : state.step;
  let content;
  if (state.scan.catalogRunning === false && client?.detected) {
    content = [wizardTitle(task.heading, task.text), actions(button(task.cta, scanAgain, 'primary', 'rescan'))];
  } else if (index === 0) content = chooseClient();
  else if (index === 1) content = chooseLibraries(client);
  else if (index === 2) content = connect(client, task);
  else content = [
    wizardTitle(task.heading, task.text),
    connections(client), task.pending ? actions(verifyButton(task.pending.providerId)) : null, instructions(client),
    footer(button('设置其他软件', () => go('wizard'), 'quiet', 'plus'),
      button('完成', () => go('home'), 'primary', 'check')),
  ];
  view.replaceChildren(progress(index), el('section', {class: 'card wizard-card'}, content));
}


async function saveSlots(client, slots, slotAccounts) {
  const previousDomains = gatewayOn() ? (state.gateway.activeDomains || state.gateway.domains) : [];
  await api('/panel/v1/clients/' + client.client + '/slots', {
    method: 'PUT', body: {slots, slotAccounts, expectedRevision: state.data.revision},
  });
  state.dirty = false;
  await sync({scan: true, start: !isNative(client) && Object.values(slots).some(Boolean)});
  if (typeof state.gateway.needsRefresh === 'boolean') {
    state.refreshNeeded = state.gateway.needsRefresh;
  } else if (previousDomains?.length && gatewayOn() && previousDomains.join() !== state.gateway.domains.join()) {
    state.refreshNeeded = true;
  }
}

function reloadButton(client) {
  return action('重新加载曲库', async () => {
    await saveSlots(client, Object.fromEntries(activeSlots(client).map((s) => [s.slot, s.providerId])));
    paint(true);
  }, 'primary', 'rescan', '正在重新加载曲库…');
}

function accountOptions(slot, account, config, change) {
  const profiles = account?.profiles || [];
  const reset = button('跟随当前账号', () => {
    config.libraryProfileIds = [];
    config.playbackProfileId = null;
    config.mergeLabel = true;
    change();
  });
  const source = el('div', {class: 'profile-picks'}, profiles.map((p) => {
    const picked = config.libraryProfileIds.includes(p.id);
    return el('label', {}, [
      el('input', {type: 'checkbox', checked: picked, disabled: !p.signedIn && !picked, onchange: (event) => {
        if (event.target.checked) config.libraryProfileIds.push(p.id);
        else config.libraryProfileIds = config.libraryProfileIds.filter((id) => id !== p.id);
        change();
      }}), profileName(p) + (p.signedIn ? '' : '（已失效）'),
    ]);
  }));
  const play = el('select', {'aria-label': slot.label + ' 播放账号', onchange: (event) => {
    config.playbackProfileId = event.target.value || null;
    change();
  }}, [
    el('option', {value: ''}, ['跟随曲库账号']),
    ...profiles.map((p) => el('option', {value: p.id, disabled: !p.signedIn}, [profileName(p) + (p.signedIn ? '' : '（已失效）')])),
  ]);
  play.value = config.playbackProfileId || '';
  const ids = [...config.libraryProfileIds, config.playbackProfileId].filter(Boolean);
  const invalid = ids.some((id) => !profiles.some((p) => p.id === id && p.signedIn));
  return more('指定账号与合并歌单', [
    el('div', {class: 'advanced'}, [
      invalid ? el('p', {class: 'warn'}, ['原来的账号已失效或已删除。请换一个账号，或点「跟随当前账号」。']) : null,
      el('strong', {}, ['歌单来源']),
      muted('默认显示当前账号的歌单。勾选多个账号后，歌单会合并显示。'), source,
      config.libraryProfileIds.length > 1 ? el('label', {class: 'check'}, [
        el('input', {type: 'checkbox', checked: config.mergeLabel, onchange: (event) => {
          config.mergeLabel = event.target.checked;
          change();
        }}), '在歌单名称前显示账号名',
      ]) : null,
      el('label', {class: 'split'}, ['播放账号', play]),
      muted('实际拉取音频流与解锁 VIP / 无损音质的账号；选「跟随曲库账号」则用当前登录账号，多人同台时可单独指定 VIP 账号播歌。'),
      ids.length ? actions(reset) : null,
    ]),
  ], invalid);
}

function firstLibrary(client, drafts, update, editBoth) {
  let selected = state.providers.length === 1 ? state.providers[0].id : null;
  let entry = drafts[0];
  function assign() {
    for (const draft of drafts) draft.providerId = draft === entry ? selected : null;
    update();
  }
  const cards = state.providers.map(({id, displayName}) => {
    const noAuth = isNoAuth(id);
    const account = accountFor(id);
    const current = account?.profiles.find((p) => p.active);
    const status = noAuth
      ? '免登录'
      : account?.signedIn ? (current ? profileName(current) + ' / ' : '') +
        (current?.status === 'unknown' ? '待验证' : '已登录') : '未登录';
    return el('label', {class: 'choice'}, [
      el('input', {type: 'radio', name: 'library', value: id, checked: id === selected,
        onchange: () => { selected = id; assign(); }}),
      el('span', {class: 'music-mark'}, [icon('music')]),
      el('span', {class: 'client-name'}, [
        el('strong', {}, [displayName]), el('small', {class: (noAuth || (account?.signedIn && current?.status !== 'unknown')) ? 'pass' : 'muted'}, [status]),
      ]),
    ]);
  });
  const entryChoice = isNative(client) ? null : el('div', {class: 'entry-choice'}, [
    el('strong', {}, ['在 ' + client.displayName + ' 里用哪个入口打开曲库？']),
    el('div', {class: 'actions'}, drafts.map((draft) => el('label', {}, [
      el('input', {type: 'radio', name: 'entry', checked: draft === entry, onchange: () => { entry = draft; assign(); }}),
      draft.slot.label,
    ]))),
    muted('另一个入口会保留原来的服务。'),
  ]);
  assign();
  state.dirty = false;
  return [
    el('div', {class: 'choices', role: 'radiogroup', 'aria-label': '音乐平台'}, cards),
    entryChoice,
    actions(button('连接两个曲库或指定账号', editBoth, 'quiet', 'plus')),
  ];
}

function chooseLibraries(client) {
  const native = isNative(client);
  const linked = activeSlots(client).length > 0;
  const editing = state.tab === 'edit';
  const back = editing ? button('返回首页', () => go('home'), 'quiet', 'back')
    : button('上一步', () => go('wizard'), 'quiet', 'back');
  if (!state.providers.length) {
    const vhosts = clientVHostBindings(client);
    const anyVHosts = vhosts.length ? vhosts : allVHostBindings();
    if (anyVHosts.length) {
      return [
        wizardTitle('自定义插件已就绪', '已加载并绑定以下虚拟主机插件，无需额外曲库插件即可直接安装证书并启动 443 网关。'),
        el('div', {class: 'routes'}, vhostRouteRows(anyVHosts)),
        more('继续添加曲库或自定义插件', [pluginManager()]),
        footer(back, button('继续连接网关', () => go('wizard', 2), 'primary', 'arrow')),
      ];
    }
    return [
      wizardTitle('添加曲库或自定义插件', '把音乐平台曲库插件或自定义虚拟主机 .js 插件拖到下方，确认加载后即可为 ' + client.displayName + ' 继续配置。'),
      pluginManager(), actions(back),
    ];
  }
  const drafts = client.slots.map((slot) => ({
    slot, providerId: slot.providerId, config: structuredClone(slot.accountConfig),
  }));
  const save = action('保存并继续', async () => {
    if (!linked || state.dirty) {
      const slots = {}, accounts = {};
      for (const {slot, providerId, config} of drafts) {
        slots[slot.slot] = providerId;
        accounts[slot.slot] = providerId ? config : null;
      }
      await saveSlots(client, slots, accounts);
    }
    if (editing && nextTask(currentClient()).kind === 'ready') {
      go('home');
      notice('good', '已更新 ' + client.displayName + ' 的曲库。');
    } else go('wizard', 2);
  }, 'primary', 'arrow', '正在保存曲库设置…');
  const hint = el('small', {class: 'muted', role: 'status'});
  function update() {
    state.dirty = drafts.some(({slot, providerId, config}) =>
      providerId !== slot.providerId || JSON.stringify(config) !== JSON.stringify(slot.accountConfig));
    const selected = drafts.filter((d) => d.providerId);
    const missing = selected.some((d) => !state.providers.some((p) => p.id === d.providerId));
    const invalid = selected.some(({providerId, config}) => {
      const ids = [...config.libraryProfileIds, config.playbackProfileId].filter(Boolean);
      return ids.some((id) => !accountFor(providerId)?.profiles.some((p) => p.id === id && p.signedIn));
    });
    save.disabled = !selected.length || missing || invalid || (editing && !state.dirty);
    save.replaceChildren(icon(editing ? 'check' : 'arrow'), editing ? '保存修改' : state.dirty || !linked ? '保存并继续' : '继续');
    hint.textContent = missing ? '缺少插件，请添加插件或更换曲库。'
      : invalid ? '指定的账号已失效，请重新选择。'
        : !selected.length ? '请选择一个曲库。' : '';
  }
  function editRow(draft) {
    return buildSlotEditRow(draft, {native, onChange: update});
  }
  const editor = el('div', {class: 'editor'});
  function editBoth() {
    editor.replaceChildren(el('div', {class: 'slots'}, drafts.map(editRow)));
    update();
  }
  if (linked) editBoth();
  else editor.append(...firstLibrary(client, drafts, update, editBoth).filter(Boolean));
  return [
    wizardTitle(editing ? '更改 ' + client.displayName + ' 的曲库' : '为 ' + client.displayName + ' 选择曲库', native
      ? '设置完成后，在 VirtualDJ 的「网络曲库 → DJMusicBridge」里搜歌。'
      : linked ? '每个入口都可以单独选择音乐平台和账号。' : '先选音乐平台，再选曲库入口。'),
    editor,
    more('添加曲库插件', [pluginManager()], client.slots.some((s) => s.status === 'missing')),
    footer(back, actions(hint, save)),
  ];
}

const PLUGIN_HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const PLUGIN_RESERVED_HOST_RE = /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/i;

function extractStaticVHostsClient(source) {
  if (typeof source !== 'string' || !source.includes('virtualHosts')) return [];
  const hosts = new Set();
  const re = /\bvirtualHosts\s*[:=]\s*\{/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    let i = match.index + match[0].length, depth = 1, quote = null, lineComment = false, blockComment = false, escaped = false, expectKey = true;
    while (i < source.length && depth > 0) {
      const ch = source[i], next = source[i + 1];
      if (lineComment) { if (ch === '\n') lineComment = false; i += 1; continue; }
      if (blockComment) { if (ch === '*' && next === '/') { blockComment = false; i += 2; continue; } i += 1; continue; }
      if (quote) {
        if (escaped) { escaped = false; i += 1; continue; }
        if (ch === '\\') { escaped = true; i += 1; continue; }
        if (ch === quote) quote = null;
        i += 1; continue;
      }
      if (ch === '/' && next === '/') { lineComment = true; i += 2; continue; }
      if (ch === '/' && next === '*') { blockComment = true; i += 2; continue; }
      if (depth === 1 && expectKey) {
        if (/\s/.test(ch)) { i += 1; continue; }
        if (ch === '\'' || ch === '"') {
          let j = i + 1, key = '';
          while (j < source.length && source[j] !== ch) {
            if (source[j] === '\\') { j += 2; continue; }
            key += source[j++];
          }
          if (source[j] === ch) {
            let k = j + 1;
            while (k < source.length && /\s/.test(source[k])) k += 1;
            if (source[k] === ':') {
              const cand = key.trim().toLowerCase();
              if (PLUGIN_HOST_RE.test(cand) && !PLUGIN_RESERVED_HOST_RE.test(cand)) hosts.add(cand);
              expectKey = false;
              i = k + 1;
              continue;
            }
          }
        }
      }
      if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; i += 1; continue; }
      if (ch === '{' || ch === '(' || ch === '[') { depth += 1; i += 1; continue; }
      if (ch === '}' || ch === ')' || ch === ']') { depth -= 1; if (depth === 1 && ch === '}') expectKey = false; i += 1; continue; }
      if (depth === 1 && ch === ',') { expectKey = true; i += 1; continue; }
      i += 1;
    }
  }
  return [...hosts].sort();
}

function inspectPluginSourceStatic(fileName, content) {
  const nameMatch = /\bname\s*:\s*['"]([a-z0-9][a-z0-9-]{1,31})['"]/.exec(content)
    || /\bexports\.name\s*=\s*['"]([a-z0-9][a-z0-9-]{1,31})['"]/.exec(content);
  const dispMatch = /\bdisplayName\s*:\s*['"]([^'"]{1,48})['"]/.exec(content);
  const verMatch = /\bversion\s*:\s*['"](v?[0-9A-Za-z._-]{1,24})['"]/.exec(content);
  const dateMatch = /\breleaseDate\s*:\s*['"](\d{4}-\d{2}-\d{2})['"]/.exec(content);
  return {
    fileName,
    id: nameMatch?.[1] || fileName.replace(/\.js$/i, ''),
    displayName: dispMatch?.[1]?.trim() || nameMatch?.[1] || fileName,
    version: verMatch?.[1]?.replace(/^v/i, '') || null,
    releaseDate: dateMatch?.[1] || null,
    virtualHostDomains: extractStaticVHostsClient(content),
  };
}

function confirmPluginLoad(previews) {
  const dialog = document.querySelector('#plugin-confirm');
  if (!dialog || typeof dialog.showModal !== 'function') {
    const lines = previews.map((p) => {
      const vh = p.virtualHostDomains.length ? '（声明虚拟主机：' + p.virtualHostDomains.join('、') + '）' : '';
      return '• ' + p.displayName + ' [' + p.fileName + ']' + vh;
    }).join('\n');
    const ok = window.confirm('安全提示：请不要随意加载未知来源的插件！\n\n确认后将加载以下插件并自动写入绑定（bindings.json）使其生效：\n' + lines);
    return Promise.resolve({confirmed: ok, autoBind: true});
  }
  const listEl = document.querySelector('#plugin-confirm-list');
  const autoBindInput = document.querySelector('#plugin-confirm-autobind');
  const okBtn = document.querySelector('#plugin-confirm-ok');
  const cancelBtn = document.querySelector('#plugin-confirm-cancel');
  autoBindInput.checked = true;
  listEl.replaceChildren(...previews.map((p) => {
    const ver = pluginVersionLabel(p);
    return el('div', {class: 'plugin-preview-item'}, [
      el('div', {class: 'row'}, [
        el('strong', {}, [p.displayName]),
        ver ? pill('pass', ver) : null,
        p.virtualHostDomains.length ? pill('warn', '含虚拟主机') : null,
      ]),
      el('small', {class: 'muted'}, ['文件：' + p.fileName + ' · 标识：' + p.id]),
      p.virtualHostDomains.length
        ? el('div', {class: 'vhost-domains'}, ['声明虚拟主机：' + p.virtualHostDomains.join('、')])
        : null,
    ]);
  }));
  return new Promise((resolve) => {
    let settled = false;
    const finish = (confirmed) => {
      if (settled) return;
      settled = true;
      dialog.oncancel = null;
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      if (dialog.open) dialog.close();
      resolve({confirmed, autoBind: Boolean(autoBindInput.checked)});
    };
    dialog.oncancel = (event) => { event.preventDefault(); finish(false); };
    cancelBtn.onclick = () => finish(false);
    okBtn.onclick = () => finish(true);
    dialog.showModal();
    okBtn.focus();
  });
}

function pluginManager() {
  if (!state.data.pluginsDir) return muted('找不到插件目录，请检查串流桥是否安装完整。');
  const input = el('input', {type: 'file', accept: '.js,text/javascript,application/javascript', multiple: true, hidden: true});
  async function upload(fileList) {
    const files = [...fileList];
    if (!files.length || !canLeave()) return;
    const payloads = [];
    const previews = [];
    try {
      for (const file of files) {
        if (!/\.js$/i.test(file.name)) throw new Error('请选择 .js 格式的曲库插件。');
        if (file.size > 512 * 1024) throw new Error(file.name + ' 超过 512 KB，请检查是否选对了文件。');
        const content = await file.text();
        payloads.push({fileName: file.name, content});
        previews.push(inspectPluginSourceStatic(file.name, content));
      }
    } catch (error) {
      notice('bad', error.message || '读取插件文件失败。');
      return;
    }
    const decision = await confirmPluginLoad(previews);
    if (!decision.confirmed) return;
    await run('正在检查并绑定插件…', async () => {
      const result = await post('plugins/install', {
        files: payloads,
        autoBind: decision.autoBind,
        focusClient: state.focus || null,
      });
      const needRestart = result.installed.some((p) => p.needsGatewayRestart);
      const needRefresh = result.installed.some((p) => p.needsGatewayRefresh);
      const hasVHost = result.installed.some((p) => Array.isArray(p.virtualHostDomains) && p.virtualHostDomains.length > 0);
      const summary = result.installed.map((p) => {
        const ver = pluginVersionLabel(p);
        const tag = ver ? '（' + ver + '）' : '';
        const base = p.displayName + tag + (p.unchanged ? '插件已安装' : p.replaced ? '插件已更新' : '插件已添加');
        const boundNote = Array.isArray(p.autoBound) && p.autoBound.length
          ? '，已自动写入绑定（' + p.autoBound.map((b) => clientName(b.client)).filter((v, i, a) => a.indexOf(v) === i).join('、') + '）'
          : '';
        const vhNote = Array.isArray(p.virtualHostDomains) && p.virtualHostDomains.length
          ? '，虚拟主机：' + p.virtualHostDomains.join('、')
          : '';
        return base + boundNote + vhNote;
      }).join('；');
      state.dirty = false;
      const nativeSetup = !hasVHost && ['wizard', 'edit'].includes(state.tab) && isNative(currentClient());
      await sync({scan: true, start: !nativeSetup || needRefresh});
      if (needRefresh && state.gateway?.needsRefresh) state.refreshNeeded = true;
      paint();
      const tail = needRestart
        ? '。请重启网关或串流桥，让新插件生效。'
        : (state.gateway?.needsRefresh ? '。已新增虚拟主机域名，请点「刷新连接」以应用新的 hosts 与证书。' : '。');
      notice(needRestart || state.gateway?.needsRefresh ? 'warn' : 'good', summary + tail);
    });
  }
  input.onchange = async () => {
    try { await upload(input.files); }
    finally { input.value = ''; }
  };
  const zone = button('选择插件文件，或将文件拖到这里', () => input.click(), 'drop-zone', 'upload');
  zone.ondragover = (event) => {
    event.preventDefault();
    zone.classList.add('drag-over');
    event.dataTransfer.dropEffect = 'copy';
  };
  zone.ondragleave = () => zone.classList.remove('drag-over');
  zone.ondrop = (event) => {
    event.preventDefault();
    zone.classList.remove('drag-over');
    upload(event.dataTransfer.files);
  };
  return el('div', {class: 'plugin-box'}, [
    el('div', {class: 'plugin-warn'}, [
      el('strong', {}, ['安全提示：请不要随意加载未知来源的插件']),
      el('p', {}, ['官方仅发布指定曲库插件；第三方或自定义插件可声明并接管任意虚拟主机域名，确认加载后将自动写入绑定（bindings.json）并生效，请仅加载可信文件并自行承担使用风险。']),
    ]),
    zone, input,
    actions(
      action('打开插件目录', async () => {
        await post('plugins/open-dir');
        notice('good', '放入插件后，点「刷新插件列表」。');
      }),
      action('刷新插件列表', async () => {
        if (!canLeave()) return;
        await sync();
        state.dirty = false;
        paint();
        const total = state.data?.installedPlugins?.length || 0;
        notice('good', total
          ? '找到 ' + total + ' 个已安装插件（其中 ' + state.providers.length + ' 个曲库插件）。'
          : '暂未检测到已安装的插件。');
      }, 'quiet', 'rescan'),
    ),
  ]);
}


async function startManually() {
  const helperTip = (netextReady() || state.gateway?.netextMode)
    ? '已启用 macOS 进程透明接管：不修改系统 hosts、不占用 443 端口，可与 Clash / Sing-box / Xray / VPN / TUN 同时运行。'
    : state.helper?.ready
      ? '已启用 macOS 免密助手，本次连接将自动通过助手完成，无需再次输入系统密码。'
      : connectionNotice;
  if (!window.confirm((state.gateway.running ? '刷新曲库连接吗？' : '连接在线曲库吗？')
      + '\n\n' + helperTip + '\n\n' + state.gateway.domains.join('、'))) return;
  const result = await post('gateway/start');
  if (result.status === 'skipped') throw new Error(result.message || '请先选择需要连接的曲库。');
  state.refreshNeeded = false;
  state.startError = '';
  await sync({scan: true});
  paint(true);
}

let netextGuidePollTimer = null;
let netextGuideBusy = false;
let netextGuideMsg = null;

function stopNetExtGuidePoll() {
  if (netextGuidePollTimer) {
    clearInterval(netextGuidePollTimer);
    netextGuidePollTimer = null;
  }
}

function closeNetExtGuideModal() {
  stopNetExtGuidePoll();
  netextGuideBusy = false;
  const dialog = document.querySelector('#netext-guide-modal');
  if (dialog?.open) dialog.close();
}

function setNetExtGuideFeedback(tone, text) {
  netextGuideMsg = text ? {tone, text} : null;
  const statusEl = document.querySelector('#netext-guide-status');
  if (!statusEl) return;
  if (!netextGuideMsg) {
    statusEl.hidden = true;
    statusEl.textContent = '';
    statusEl.className = 'netext-guide-status';
    return;
  }
  statusEl.hidden = false;
  statusEl.textContent = netextGuideMsg.text;
  statusEl.className = 'netext-guide-status is-' + netextGuideMsg.tone;
}

function renderNetExtGuideContent() {
  const dialog = document.querySelector('#netext-guide-modal');
  const stepsEl = document.querySelector('#netext-guide-steps');
  const actionsEl = document.querySelector('#netext-guide-actions');
  if (!dialog || !stepsEl || !actionsEl) return;

  const ne = state.netext || {};
  const gw = state.gateway || {};
  const step1Done = Boolean(ne.available && ne.inApplications);
  const step2Done = Boolean(step1Done && (ne.extensionApproved || ne.steps?.extensionApproved));
  const step3Done = Boolean(step2Done && ne.preferred && (ne.configured || ne.running) && !ne.needsApproval);

  const activeIdx = !step1Done ? 1 : !step2Done ? 2 : !step3Done ? 3 : 4;

  const stepNode = (idx, heading, statusPill, bodyNodes) => {
    const isDone = idx < activeIdx;
    const isActive = idx === activeIdx;
    return el('li', {class: 'netext-step' + (isDone ? ' is-done' : isActive ? ' is-active' : '')}, [
      el('span', {class: 'netext-step-num', 'aria-hidden': 'true'}, [isDone ? icon('check') : String(idx)]),
      el('div', {class: 'netext-step-body'}, [
        el('div', {class: 'netext-step-head'}, [
          el('strong', {}, [heading]),
          statusPill,
        ]),
        ...bodyNodes.filter(Boolean),
      ]),
    ]);
  };

  const crumbs = ['系统设置', '通用', '登录项与扩展', '网络扩展', '开启 DJ Streaming Bridge'];
  const crumbTrail = el('div', {class: 'netext-crumbs'}, crumbs.flatMap((label, idx) =>
    idx === 0 ? [el('span', {class: 'netext-crumb'}, [label])]
      : [el('span', {class: 'muted'}, ['→']), el('span', {class: 'netext-crumb'}, [label])]));

  const step1 = stepNode(
    1,
    '确认应用安装于「应用程序」目录',
    step1Done ? pill('pass', '已就绪') : pill('warn', !ne.available ? '未内嵌签名扩展' : '需移入 /Applications'),
    [
      step1Done
        ? muted('已从 ' + (ne.bundlePath || '/Applications/DJ Streaming Bridge.app') + ' 启动，内嵌签名网络扩展组件就绪。')
        : !ne.available
          ? muted('当前运行包未内嵌 Apple 开发者签名的系统网络扩展，已自动使用标准 443 网关模式；如需体验透明接管，请运行已签名的 DJ Streaming Bridge.app。')
          : muted('macOS 仅允许激活位于「应用程序」(/Applications) 文件夹内的系统网络扩展，请先将应用拖入 /Applications 后重新打开。'),
    ],
  );

  const openSettingsInline = (step1Done && !step2Done) ? button('打开系统设置', async () => {
    try {
      await post('netext/open-settings');
      setNetExtGuideFeedback('warn', '已打开系统设置，请在「通用 → 登录项与扩展 → 网络扩展」中打开 DJ Streaming Bridge 开关，此窗口会自动检测。');
    } catch (err) {
      setNetExtGuideFeedback('bad', err.message || '无法自动打开系统设置，请手动前往系统设置开启。');
    }
  }, 'btn-tool', 'settings') : null;

  const step2 = stepNode(
    2,
    '在 macOS 系统设置中允许网络扩展',
    step2Done ? pill('pass', '已放行') : activeIdx === 2 ? pill('warn', ne.needsApproval ? '等待开启开关' : '待提交申请') : pill('', '待上一步'),
    [
      step2Done
        ? muted('系统网络扩展已在 macOS 中激活放行，后续升级或重启无需重复操作。')
        : activeIdx === 2
          ? el('div', {style: 'display:grid;gap:8px;'}, [
            muted(ne.needsApproval
              ? '请按以下路径打开 DJ Streaming Bridge 的网络扩展开关（开启后本窗口会自动感知并进入第 3 步）：'
              : '点击下方「开始启用引导」向系统提交激活请求，随后按以下路径打开开关即可：'),
            crumbTrail,
            openSettingsInline ? actions(openSettingsInline) : null,
          ])
          : muted('应用移入 /Applications 后即可激活系统网络扩展。'),
    ],
  );

  const step3 = stepNode(
    3,
    '允许添加代理配置并无缝切换流量',
    step3Done
      ? pill('pass', gw.netextMode && gw.running ? '透明接管运行中' : '已启用')
      : activeIdx === 3 ? pill('warn', '待确认代理配置') : pill('', '待放行扩展'),
    [
      step3Done
        ? muted(gw.netextMode && gw.running
          ? '已通过本机高端口（' + (gw.port || '-') + '）按进程精准接管曲库连接，/etc/hosts 已保持纯净，可与各类代理及 TUN 同时运行。'
          : '进程透明接管已启用；绑定 DJ 软件曲库后将自动通过透明扩展连接，不再改动 /etc/hosts。')
        : muted('当 macOS 弹出「"DJ Streaming Bridge" 想要添加代理配置」时点击「允许」，串流桥会自动清理旧 hosts 并热切换到透明接管模式。'),
    ],
  );

  stepsEl.replaceChildren(step1, step2, step3);
  setNetExtGuideFeedback(netextGuideMsg?.tone || null, netextGuideMsg?.text || '');

  const closeBtn = button(step3Done ? '关闭' : '暂不切换', () => closeNetExtGuideModal(), 'quiet');
  closeBtn.disabled = netextGuideBusy;

  const rightBtns = [];
  const runModalEnable = async (busyText) => {
    if (netextGuideBusy) return;
    netextGuideBusy = true;
    setNetExtGuideFeedback('warn', busyText);
    renderNetExtGuideContent();
    try {
      const result = await post('netext/enable');
      await sync({scan: true});
      paint();
      netextGuideBusy = false;
      if (result.needsApproval) {
        setNetExtGuideFeedback('warn', result.message || '请在「系统设置 → 通用 → 登录项与扩展 → 网络扩展」中打开 DJ Streaming Bridge 开关，开启后本窗口会自动检测。');
        ensureNetExtGuidePolling();
        renderNetExtGuideContent();
        return;
      }
      if (result.startError) {
        setNetExtGuideFeedback('warn', '透明接管已开启，但网关重连提示：' + result.startError);
        renderNetExtGuideContent();
        return;
      }
      setNetExtGuideFeedback('good', result.migrated
        ? '已无缝切换至 macOS 进程透明接管模式，系统 /etc/hosts 已恢复纯净！'
        : (result.message || '已成功启用 macOS 进程透明接管模式！'));
      renderNetExtGuideContent();
      notice('good', result.migrated
        ? '已切换至 macOS 进程透明接管模式，可与代理及 VPN 软件同时运行。'
        : '已启用 macOS 进程透明接管模式。');
    } catch (err) {
      netextGuideBusy = false;
      await sync().catch(() => {});
      paint();
      setNetExtGuideFeedback('bad', err.message || '启用未完成，请确认在系统弹窗中点击了「允许」后重试。');
      renderNetExtGuideContent();
    }
  };

  if (!step1Done) {
    const recheck = button('重新检测状态', async () => {
      if (netextGuideBusy) return;
      netextGuideBusy = true;
      renderNetExtGuideContent();
      await sync({scan: true}).catch(() => {});
      netextGuideBusy = false;
      paint();
      renderNetExtGuideContent();
    }, 'primary', 'rescan');
    recheck.disabled = netextGuideBusy;
    rightBtns.push(recheck);
  } else if (!step2Done) {
    if (ne.needsApproval) {
      const openBtn = button('打开系统设置', async () => {
        await post('netext/open-settings').catch(() => {});
      }, '', 'settings');
      const contBtn = button(netextGuideBusy ? '正在校验授权…' : '我已开启，继续启用',
        () => runModalEnable('正在确认扩展状态并配置透明代理，请留意系统「允许添加代理配置」弹窗…'), 'primary', 'check');
      openBtn.disabled = netextGuideBusy;
      contBtn.disabled = netextGuideBusy;
      rightBtns.push(openBtn, contBtn);
    } else {
      const startBtn = button(netextGuideBusy ? '正在请求系统扩展…' : '开始启用引导',
        () => runModalEnable('正在向 macOS 请求激活系统网络扩展，请留意系统提示…'), 'primary', 'shield');
      startBtn.disabled = netextGuideBusy;
      rightBtns.push(startBtn);
    }
  } else if (!step3Done) {
    const finishBtn = button(netextGuideBusy ? '正在启用并切换…' : '完成启用并热切换',
      () => runModalEnable('请在弹出的系统提示中点击「允许」添加代理配置，正在切换流量模式…'), 'primary', 'check');
    finishBtn.disabled = netextGuideBusy;
    rightBtns.push(finishBtn);
  } else {
    const backStd = button('切回标准 443 模式', async () => {
      closeNetExtGuideModal();
      await switchTrafficMode('standard');
    }, 'quiet');
    const doneBtn = button('完成', () => closeNetExtGuideModal(), 'primary', 'check');
    rightBtns.push(backStd, doneBtn);
  }

  actionsEl.replaceChildren(closeBtn, el('div', {class: 'netext-guide-actions-right'}, rightBtns));
}

function ensureNetExtGuidePolling() {
  stopNetExtGuidePoll();
  const dialog = document.querySelector('#netext-guide-modal');
  if (!dialog?.open) return;
  netextGuidePollTimer = setInterval(async () => {
    if (!dialog.open || state.exited) {
      stopNetExtGuidePoll();
      return;
    }
    if (netextGuideBusy) return;
    const prevApproved = Boolean(state.netext?.extensionApproved);
    const prevInApps = Boolean(state.netext?.inApplications);
    const prevNeeds = Boolean(state.netext?.needsApproval);
    try {
      const fresh = await api('/panel/v1/netext');
      state.netext = fresh || state.netext;
      const nowApproved = Boolean(state.netext?.extensionApproved);
      const nowInApps = Boolean(state.netext?.inApplications);
      const nowNeeds = Boolean(state.netext?.needsApproval);
      if (nowApproved !== prevApproved || nowInApps !== prevInApps || nowNeeds !== prevNeeds) {
        if (nowApproved && !prevApproved) {
          setNetExtGuideFeedback('good', '已检测到系统设置放行成功！请点击右下角「完成启用并热切换」完成最后一步代理配置确认。');
        }
        paint();
        renderNetExtGuideContent();
      }
      if (nowApproved && state.netext?.preferred && state.netext?.configured) {
        stopNetExtGuidePoll();
      }
    } catch {}
  }, 1600);
}

function openNetExtGuideModal() {
  const dialog = document.querySelector('#netext-guide-modal');
  if (!dialog || typeof dialog.showModal !== 'function') {
    return run('正在启用 macOS 进程透明接管…', () => enableMacNetExt({direct: false}));
  }
  if (!dialog._bound) {
    dialog._bound = true;
    dialog.addEventListener('close', () => {
      stopNetExtGuidePoll();
      netextGuideBusy = false;
    });
  }
  netextGuideMsg = null;
  if (state.netext?.lastError) {
    netextGuideMsg = {tone: 'warn', text: state.netext.lastError};
  } else if (state.netext?.needsApproval) {
    netextGuideMsg = {tone: 'warn', text: '请在「系统设置 → 通用 → 登录项与扩展 → 网络扩展」中开启 DJ Streaming Bridge，本窗口会自动感知放行状态。'};
  }
  renderNetExtGuideContent();
  if (!dialog.open) dialog.showModal();
  ensureNetExtGuidePolling();
}

async function enableMacNetExt({direct = false} = {}) {
  const ne = state.netext || {};
  const readyForDirect = Boolean(direct && ne.available && ne.inApplications && ne.extensionApproved && ne.configured && !ne.needsApproval);
  if (!readyForDirect && (!ne.available || !ne.inApplications || ne.needsApproval || !ne.extensionApproved || !ne.configured)) {
    openNetExtGuideModal();
    return;
  }
  const result = await post('netext/enable');
  await sync({scan: true});
  paint(true);
  if (result.needsApproval) {
    openNetExtGuideModal();
    return;
  }
  if (result.startError) {
    notice('warn', '透明接管已启用，但启动网关时遇到提示：' + result.startError);
    return;
  }
  notice('good', result.migrated
    ? '已无缝切换至 macOS 进程透明接管模式，系统 hosts 已保持纯净！'
    : (result.message || '已启用 macOS 进程透明接管模式。'));
}

async function disableMacNetExt({reconnect = true, skipConfirm = false} = {}) {
  if (!skipConfirm && !window.confirm('切换回标准 443 / hosts 网关模式吗？\n\n切回后将停用系统透明扩展隧道，并改为通过 443 端口与临时 hosts 托管连接曲库。')) return;
  const shouldReconnect = Boolean(reconnect && (state.gateway?.running || hasAnyConfigured()));
  const result = await post('netext/disable', {reconnect: shouldReconnect});
  await sync({scan: true});
  paint(true);
  if (result.startError) {
    notice('warn', '已切回标准 443 网关模式，但重连 443 网关时遇到提示：' + result.startError);
    return;
  }
  notice('good', result.migrated
    ? '已切换回标准 443 网关模式并自动恢复连接。'
    : (result.message || '已停用进程透明接管，切回标准 443 网关模式。'));
}

async function switchTrafficMode(targetMode) {
  const ne = state.netext || {};
  const isNetExtSelected = Boolean(ne.preferred && !ne.needsApproval);
  if (targetMode === 'netext') {
    if (isNetExtSelected && (state.gateway?.netextMode || !state.gateway?.needsGateway)) {
      openNetExtGuideModal();
      return;
    }
    if (ne.available && ne.inApplications && ne.extensionApproved && ne.configured && !ne.needsApproval) {
      await run('正在切换至进程透明接管模式…', () => enableMacNetExt({direct: true}));
      return;
    }
    openNetExtGuideModal();
    return;
  }
  if (targetMode === 'standard') {
    if (!ne.preferred && !state.gateway?.netextMode) return;
    await run('正在切换回标准 443 网关模式…', () => disableMacNetExt({reconnect: true}));
  }
}

async function openMacNetExtSettings() {
  await post('netext/open-settings');
  notice('good', '已打开系统设置。请在「登录项与扩展 → 网络扩展」中开启 DJ Streaming Bridge，随后点「继续完成引导」。');
}

function renderTrafficModeBar({compact = false} = {}) {
  if (state.platform !== 'darwin' || !state.netext?.supported) return null;
  const ne = state.netext || {};
  const gw = state.gateway || {};
  const hasGatewayClient = Boolean(gw.needsGateway || state.clients?.some((c) => !isNative(c)) || standaloneVHostBindings().length);
  if (!hasGatewayClient && !ne.available && !ne.preferred) return null;
  if (!ne.available && !ne.preferred && !ne.configured) return null;

  const isNetExtSelected = Boolean(ne.preferred && !ne.needsApproval);
  const isNetExtLive = Boolean(isNetExtSelected && (gw.netextMode || !gw.needsGateway));
  const extProxy = state.scan?.externalProxy;
  const proxyDetected = Boolean(extProxy?.listening && !isNetExtSelected);

  let barCls = 'mode-bar';
  let titleText = '流量接管模式：标准 443 网关';
  let statusPill = pill(gatewayOn() ? 'pass' : '', gatewayOn() ? (state.helper?.ready ? '免密助手托管' : 'hosts 托管中') : '默认模式');
  let subText = '可一键切换为「进程透明接管」，无需改 /etc/hosts，与 Clash、Sing-box、Surge、VPN、TUN 零冲突共存。';

  if (ne.needsApproval) {
    barCls += ' mode-bar-recommend';
    titleText = '进程透明接管等待完成系统放行';
    statusPill = pill('warn', '待完成引导');
    subText = '还差一步系统设置授权即可开启代理与 VPN 零冲突透明接管模式。';
  } else if (isNetExtLive) {
    barCls += ' mode-bar-active';
    titleText = '流量接管模式：进程透明接管';
    statusPill = pill('pass', gw.netextMode && gw.running ? '代理与 VPN 零冲突运行中' : '已启用（免改 hosts）');
    subText = '按进程精准分流已绑定 DJ 软件的曲库连接，不改 /etc/hosts、不占 443 端口。';
  } else if (proxyDetected) {
    barCls += ' mode-bar-recommend';
    titleText = '检测到本机代理软件正在运行' + (extProxy.port ? '（端口 ' + extProxy.port + '）' : '');
    statusPill = pill('warn', '推荐切换透明接管');
    subText = '开启「进程透明接管」后无需关闭 Clash、Sing-box 或 VPN 即可零冲突直连曲库。';
  }

  const stdBtn = el('button', {
    type: 'button',
    role: 'radio',
    class: 'mode-switch-btn',
    'aria-checked': String(!isNetExtSelected),
    onclick: () => switchTrafficMode('standard'),
  }, ['标准 443 网关']);

  const neBtn = el('button', {
    type: 'button',
    role: 'radio',
    class: 'mode-switch-btn mode-netext',
    'aria-checked': String(isNetExtSelected),
    onclick: () => switchTrafficMode('netext'),
  }, ['进程透明接管', el('span', {class: 'mode-badge'}, ['代理共存'])]);

  const switcher = el('div', {class: 'mode-switch', role: 'radiogroup', 'aria-label': '流量接管模式切换'}, [stdBtn, neBtn]);
  const guideBtn = ne.needsApproval
    ? button('继续完成引导', () => openNetExtGuideModal(), 'btn-tool', 'shield')
    : (!compact ? button('引导说明', () => openNetExtGuideModal(), 'quiet', 'info') : null);

  return el('section', {class: barCls, 'aria-label': '流量接管模式'}, [
    el('div', {class: 'mode-bar-info'}, [
      el('div', {class: 'mode-bar-title'}, [
        icon('shield'),
        el('strong', {}, [titleText]),
        statusPill,
      ]),
      el('p', {class: 'mode-bar-sub'}, [subText]),
    ]),
    el('div', {class: 'mode-bar-controls'}, [switcher, guideBtn].filter(Boolean)),
  ]);
}

function renderTrafficModeCards() {
  if (state.platform !== 'darwin' || !state.netext?.supported) return null;
  const ne = state.netext || {};
  const gw = state.gateway || {};
  const isNetExtSelected = Boolean(ne.preferred && !ne.needsApproval);

  const stdCard = el('div', {class: 'mode-card' + (!isNetExtSelected ? ' is-selected' : '')}, [
    el('div', {}, [
      el('div', {class: 'split'}, [
        el('strong', {}, ['标准 443 网关模式']),
        pill(!isNetExtSelected ? 'pass' : '', !isNetExtSelected ? '当前模式' : '通用兼容'),
      ]),
      el('ul', {class: 'mode-card-list'}, [
        el('li', {}, ['临时托管目标曲库域名的 /etc/hosts 并监听 443 端口']),
        el('li', {}, ['可配合 macOS 免密助手免除日常开机密码输入']),
        el('li', {}, ['开启全局代理、Fake-IP 或 TUN 模式时需先关闭代理']),
      ]),
    ]),
    actions(!isNetExtSelected
      ? button('正在使用此模式', () => {}, 'btn-tool')
      : button('切换为标准 443 模式', () => switchTrafficMode('standard'), 'btn-tool')),
  ]);
  if (!isNetExtSelected) stdCard.querySelector('button').disabled = true;

  const neStatusPill = !ne.available
    ? pill('warn', '需开发者签名包')
    : ne.needsApproval
      ? pill('warn', '待系统设置放行')
      : isNetExtSelected
        ? pill('pass', gw.netextMode && gw.running ? '当前运行中' : '当前模式')
        : pill('warn', '推荐开启');

  const neCtaLabel = !ne.available || !ne.inApplications
    ? '查看启用条件与引导'
    : ne.needsApproval
      ? '继续完成授权引导'
      : isNetExtSelected
        ? '查看授权状态与说明'
        : (ne.extensionApproved && ne.configured ? '一键切换至进程透明接管' : '开启引导并切换（推荐）');

  const neCard = el('div', {class: 'mode-card' + (isNetExtSelected ? ' is-selected is-netext-live' : '')}, [
    el('div', {}, [
      el('div', {class: 'split'}, [
        el('strong', {}, ['进程透明接管模式（Network Extension）']),
        neStatusPill,
      ]),
      el('ul', {class: 'mode-card-list'}, [
        el('li', {}, ['内核级按进程精准识别已绑定 DJ 软件，完全不改 /etc/hosts']),
        el('li', {}, ['走本机随机高端口，本机 443 被其他服务占用也零冲突']),
        el('li', {}, ['与 Clash、Mihomo、Sing-box、Xray、Surge、VPN、TUN 零冲突共存']),
      ]),
    ]),
    actions(
      button(neCtaLabel, () => (isNetExtSelected ? openNetExtGuideModal() : switchTrafficMode('netext')),
        isNetExtSelected ? 'btn-tool' : 'primary', 'shield'),
    ),
  ]);

  return el('div', {class: 'service-item'}, [
    el('div', {class: 'split'}, [
      el('strong', {}, ['流量接管模式切换']),
      renderTrafficModeBar({compact: true}) ? pill(isNetExtSelected ? 'pass' : '', isNetExtSelected ? '进程透明接管' : '标准 443 网关') : null,
    ]),
    muted('可在两种模式间随时热切换；开启代理或 VPN 软件打碟时，推荐使用「进程透明接管模式」。'),
    el('div', {class: 'mode-cards'}, [stdCard, neCard]),
  ]);
}

async function installMacHelper() {
  const updating = Boolean(state.helper?.installed);
  const promptText = (updating ? '更新 macOS 免密助手吗？' : '安装 macOS 免密助手吗？')
    + '\n\n只需输入 1 次系统管理员密码。安装后：\n'
    + '• 仅接管本机 hosts 切换与 443 网关启停，日常打开、换曲库和退出不再反复弹密码；\n'
    + '• 不接管根证书授权（仍由系统弹窗确认，确保安全且不会卡住）；\n'
    + '• 随时可在此卸载，或若被系统禁用会自动回退为原密码授权。';
  if (!window.confirm(promptText)) return;
  const result = await post('helper/install');
  await sync({scan: true});
  paint(true);
  notice(result.status === 'pass' ? 'good' : 'warn', result.message || 'macOS 免密助手已更新。');
}

async function uninstallMacHelper() {
  if (!window.confirm('卸载 macOS 免密助手吗？\n\n卸载后将移除系统后台守护进程；后续开关 443 网关与退出还原会自动回退为原有的管理员密码弹窗。')) return;
  const result = await post('helper/uninstall');
  await sync({scan: true});
  paint(true);
  notice('good', result.message || '已卸载 macOS 免密助手。');
}

async function installCertificate() {
  const result = await post('integration/install-cert');
  if (!result.systemTrusted) throw new Error(result.authorizationError || result.message || '系统尚未信任此证书。请确认已授权，再试一次。');
  await sync({scan: true, start: true, retry: true});
  paint(true);
}

function retryButton() {
  return action('重新连接', async () => {
    await sync({scan: true, start: true, retry: true});
    paint(true);
  }, 'primary', 'rescan');
}

function connect(client, task) {
  const back = button('更改曲库', () => go('wizard', 1), 'quiet', 'back');
  const content = [wizardTitle(task.heading, task.text)];
  if (task.kind === 'login') {
    const account = accountFor(task.slot.providerId);
    if (account) content.push(accountCard(account, true));
    else content.push(muted('暂时无法登录这个平台，请检查曲库插件或更换曲库。'));
    return [...content, actions(back)];
  }
  if (task.kind === 'missing') return [...content, pluginManager(), actions(back)];
  content.push(connections(client));
  let next;
  if (task.kind === 'reload') {
    next = reloadButton(client);
  } else if (task.kind === 'plugin') {
    next = action(task.cta, async () => {
      const result = await post('integration/install-vdj-plugin');
      if (result.status === 'fail') throw new Error(result.message || '插件安装失败。请退出 VirtualDJ 后重试。');
      await sync({scan: true});
      paint(true);
    }, 'primary', 'download', '正在安装 VirtualDJ 插件…');
  } else if (task.kind === 'cert') {
    next = action(task.cta, installCertificate, 'primary', 'check', '正在验证证书，请留意系统授权提示…');
  } else if (task.kind === 'retry') {
    next = retryButton();
  } else if (task.kind === 'start') {
    const startBtn = action(task.cta, startManually, 'primary', 'play',
      netextReady() ? '正在通过进程透明接管连接曲库…'
        : state.helper?.ready ? '正在通过免密助手连接曲库…' : '正在连接曲库，请留意系统授权提示…');
    if (!netextReady() && state.helper?.supported && state.helper?.available && !state.helper?.ready) {
      next = actions(action('安装免密助手（以后免密）', installMacHelper, 'quiet', 'settings', '正在安装 macOS 免密助手，请留意系统授权提示…'), startBtn);
    } else {
      next = startBtn;
    }
  } else if (task.kind === 'rescan') {
    next = button(task.cta, scanAgain, 'primary', 'rescan');
  } else if (task.kind === 'unsupported') {
    next = button(task.cta, () => go('settings'), 'primary', 'settings');
  } else {
    return [...content, actions(button(task.cta, () => go('wizard', 1), 'primary', 'edit'))];
  }
  if (!isNative(client)) {
    const wizModeBar = renderTrafficModeBar({compact: true});
    if (wizModeBar) content.push(wizModeBar);
  }
  return [...content, footer(back, next)];
}


function profileStatus(profile) {
  if (!profile.signedIn) return pill('bad', profile.status === 'invalidated' ? '已退出' : '登录已失效');
  if (profile.status === 'unknown') return pill('warn', '待验证');
  return pill('pass', profile.status === 'refreshed' ? '已自动刷新' : '已登录');
}

async function accountChanged(message, start = true) {
  const nativeSetup = state.tab === 'wizard' && isNative(currentClient());
  await sync({start: start && !nativeSetup});
  paint(state.tab === 'wizard');
  notice('good', message);
}

function verifyButton(providerId) {
  return action(providerId ? '检查登录状态' : '检查全部账号', async () => {
    const result = await post(providerId ? 'accounts/' + providerId + '/verify' : 'accounts/verify');
    const counts = {valid: 0, refreshed: 0, expired: 0, unknown: 0};
    for (const item of result.results) {
      if (item.status === 'none') continue;
      if (item.status === 'valid') counts.valid++;
      else if (item.status === 'refreshed') counts.refreshed++;
      else if (item.status === 'expired') counts.expired++;
      else counts.unknown++;
    }
    const summary = [['valid', '正常'], ['refreshed', '已自动刷新'], ['expired', '需要重新登录'], ['unknown', '暂时无法验证']]
      .filter(([key]) => counts[key]).map(([key, text]) => counts[key] + ' 个账号' + text).join('，');
    await sync({start: true});
    paint();
    notice(counts.expired || counts.unknown || !summary ? 'warn' : 'good', summary ? summary + '。' : '没有可检查的账号。');
  }, '', 'rescan', '正在检查音乐账号…');
}

function accountCard(account, guided = false) {
  const name = account.displayName || account.providerId;
  const {profiles, loginMethods} = account;
  const current = profiles.find((p) => p.active);
  const linked = account.clients.map(clientName).join('、');
  const formBox = el('div', {class: 'profile-form', hidden: true});
  const signIn = el('div', {class: 'login-tools'});
  const label = el('input', {type: 'text', placeholder: '账号备注（可选）', 'aria-label': '账号备注'});
  const activate = el('input', {type: 'checkbox', checked: true});

  function hideForm() {
    formBox.hidden = true;
    formBox.replaceChildren();
    signIn.hidden = false;
  }

  function openQrLogin(method) {
    stopQr();
    signIn.hidden = true;
    formBox.hidden = false;
    const image = el('img', {alt: name + ' 登录二维码', hidden: true});
    const placeholder = muted('正在获取二维码…');
    const status = el('strong', {}, ['扫码登录']);
    const help = muted('');
    const refresh = button('刷新二维码', () => openQrLogin(method), '', 'rescan');
    const stop = button('取消', stopQr, 'quiet');
    formBox.replaceChildren(el('div', {class: 'qr-box'}, [
      el('div', {class: 'qr-frame'}, [placeholder, image]),
      el('div', {class: 'qr-side'}, [
        el('div', {role: 'status'}, [status, help]),
        loginMethods.length > 1 ? actions(...loginMethods.map((m) => {
          const pick = button(m.label, () => openQrLogin(m.id));
          pick.setAttribute('aria-pressed', String(method === m.id));
          return pick;
        })) : null,
        actions(refresh, stop),
      ]),
    ]));
    const path = '/panel/v1/accounts/' + account.providerId + '/login';
    let closed = false, timer, url;
    const cancel = (endpoint) => api(endpoint, {method: 'DELETE'}).catch(() => {
      notice('warn', '未能取消登录，请勿再扫刚才的二维码。');
    });
    state.qrCleanup = () => {
      closed = true;
      clearTimeout(timer);
      if (url) cancel(url);
      hideForm();
    };

    function failed(message) {
      image.hidden = true;
      placeholder.hidden = false;
      placeholder.textContent = '请点「刷新二维码」';
      status.textContent = '登录未完成';
      help.textContent = message;
    }

    async function poll() {
      try {
        const result = await api(url);
        if (closed) return;
        if (result.status === 'authorized') {
          url = null;
          await run('正在更新账号…', () => accountChanged('已登录' + name + '。'));
          return;
        }
        if (['expired', 'cancelled', 'error'].includes(result.status)) {
          url = null;
          failed(result.message || '登录未完成，请刷新二维码后重试。');
          return;
        }
        if (result.qrimg && image.src !== result.qrimg) image.src = result.qrimg;
        if (result.status === 'scanned') help.textContent = result.message || '请在手机上确认登录。';
        else if (result.message) help.textContent = result.message;
        timer = setTimeout(poll, 1000);
      } catch (error) {
        if (!closed) failed(error.message);
      }
    }

    api(path, {method: 'POST', body: {method, label: label.value.trim(), activate: activate.checked}}).then((started) => {
      url = path + '/' + encodeURIComponent(started.sessionId);
      if (closed) return cancel(url);
      image.src = started.qrimg;
      image.hidden = false;
      placeholder.hidden = true;
      help.textContent = started.message || '请用手机扫码并确认登录。';
      timer = setTimeout(poll, 1000);
    }).catch((error) => { if (!closed) failed(error.message); });
  }

  function openForm(targetProfile) {
    stopQr();
    signIn.hidden = true;
    const editingProfileId = targetProfile ? targetProfile.id : null;
    const labelInput = el('input', {
      type: 'text',
      class: 'text-input',
      'aria-label': '账号备注', placeholder: '账号备注（可选）',
      value: targetProfile ? (targetProfile.label || '') : '',
    });
    const cookieInput = el('textarea', {
      class: 'cookie-input',
      rows: 3,
      'aria-label': '账号 Cookie', placeholder: '账号 Cookie',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const activateCheck = el('input', {type: 'checkbox', checked: true});
    formBox.replaceChildren(
      el('strong', {}, [targetProfile ? '更新「' + profileName(targetProfile) + '」的 Cookie' : '添加' + name + '账号']),
      labelInput,
      cookieInput,
      el('label', {class: 'check'}, [activateCheck, '保存后设为当前账号']),
      el('div', {class: 'actions'}, [
        el('button', {type: 'button', class: 'primary', onclick: () => run('正在检查账号…', async () => {
          const cookie = cookieInput.value.trim();
          if (!cookie) throw new Error('请先粘贴 Cookie。');
          const saved = await api('/panel/v1/accounts/' + account.providerId + '/profiles', {
            method: 'POST',
            body: {
              profileId: editingProfileId,
              label: labelInput.value.trim(),
              cookie,
              activate: activateCheck.checked,
            },
          });
          await accountChanged(saved.profile ? '已保存账号「' + profileName(saved.profile) + '」。' : '账号已保存。');
        })}, ['验证并保存']),
        el('button', {type: 'button', onclick: hideForm}, ['取消']),
      ]),
    );
    formBox.hidden = false;
  }

  function useProfile(profile) {
    return action('使用' + (guided ? '「' + profileName(profile) + '」' : '此账号'), async () => {
      await api('/panel/v1/accounts/' + account.providerId + '/active', {
        method: 'PUT', body: {profileId: profile.id},
      });
      await accountChanged('已切换到「' + profileName(profile) + '」。');
    });
  }

  const available = state.providers.some((p) => p.id === account.providerId);
  const loginButtons = loginMethods.map((m, i) =>
    button(m.label, () => openQrLogin(m.id), i || account.signedIn ? '' : 'primary'));
  const manual = button('导入 Cookie', () => openForm(null), loginMethods.length ? 'quiet' : '');
  if (available) {
    if (guided) {
      signIn.append(actions(...profiles.filter((p) => p.signedIn && !p.active).map(useProfile)));
      if (loginButtons.length) signIn.append(actions(...loginButtons), more('其他登录方式', [actions(manual)]));
      else signIn.append(actions(manual));
    } else {
      const loginOptions = more('账号选项', [el('div', {class: 'advanced'}, [
        label, el('label', {class: 'check'}, [activate, '登录后设为当前账号']),
      ])]);
      const form = [loginButtons.length ? loginOptions : null, actions(...loginButtons, manual)].filter(Boolean);
      if (account.signedIn) signIn.append(more('添加账号', form));
      else signIn.append(...form);
    }
  } else {
    signIn.append(muted('曲库插件已移除。重新添加插件后，就能继续使用已保存的账号。'),
      actions(button('管理曲库插件', () => go('settings'))));
  }
  if (guided) return el('div', {class: 'guided-login'}, [signIn, formBox]);

  const rows = profiles.map((profile) => {
    const details = [];
    if (profile.nick && profile.nick !== profile.label) details.push(profile.nick);
    if (profile.verifiedAt) details.push('上次检查 ' + formatTime(profile.verifiedAt));
    if (profile.refreshedAt) details.push('上次刷新 ' + formatTime(profile.refreshedAt));
    if (profile.lastCheckReason) details.push(profile.lastCheckReason);
    const remove = action('删除', async () => {
      if (!window.confirm('从本机删除账号「' + profileName(profile) + '」吗？这会影响所有使用该账号的 DJ 软件。下次使用时需要重新登录。')) return;
      await api('/panel/v1/accounts/' + account.providerId + '/profiles/' + encodeURIComponent(profile.id), {method: 'DELETE'});
      await accountChanged('已删除「' + profileName(profile) + '」。', false);
    }, 'danger');
    return el('div', {class: 'profile-row'}, [
      el('div', {}, [
        el('div', {class: 'row'}, [el('strong', {}, [profileName(profile)]), profile.active ? pill('', '当前账号') : null, profileStatus(profile)]),
        details.length ? muted(details.join(' · ')) : null,
      ]),
      actions(
        profile.signedIn && !profile.active ? useProfile(profile) : null,
        available ? button('更新 Cookie', () => openForm(profile), 'quiet') : null, remove,
      ),
    ]);
  });
  const logout = action('退出当前账号', async () => {
    if (!window.confirm('退出' + name + '的当前账号吗？' + (linked ? linked + ' 将无法继续使用这个账号。' : '') + '其他账号会保留。')) return;
    await post('accounts/' + account.providerId + '/logout');
    await accountChanged('已退出' + name + '的当前账号。', false);
  }, 'danger');
  return el('section', {class: 'card account'}, [
    el('div', {class: 'card-head'}, [
      el('div', {}, [
        el('h3', {}, [name]),
        muted(linked ? '已连接 ' + linked : '尚未连接 DJ 软件'),
      ]),
      el('div', {class: 'row'}, [
        current ? el('strong', {}, [profileName(current)]) : null,
        current ? profileStatus(current) : pill('warn', '未登录'),
      ]),
    ]), signIn, formBox,
    profiles.length ? more('管理已保存的账号（' + profiles.length + '）', [
      ...rows, actions(available ? verifyButton(account.providerId) : null, account.signedIn ? logout : null),
    ]) : null,
  ]);
}

function applyLocalPlaylistOrder(rawItems, rule) {
  const mode = rule?.mode || 'original';
  const pinnedIds = Array.isArray(rule?.pinnedIds) ? rule.pinnedIds : [];
  const moves = Array.isArray(rule?.moves) ? rule.moves : [];
  const pinnedSet = new Set(pinnedIds);
  const movedSet = new Set(moves.map((m) => m.id));
  const pinnedMap = new Map();
  const rest = [];
  rawItems.forEach((row, idx) => {
    const entry = {
      row, id: row.id, idx: Number.isInteger(row.origIndex) ? row.origIndex : idx,
      title: String(row.title || ''),
      tracks: Number(row.trackCount || 0) || 0,
      createdMs: row.createdAt ? Date.parse(row.createdAt) : NaN,
      updatedMs: row.updatedAt ? Date.parse(row.updatedAt) : NaN,
    };
    if (pinnedSet.has(row.id) && !pinnedMap.has(row.id)) pinnedMap.set(row.id, entry);
    else rest.push(entry);
  });
  const pinned = pinnedIds.map((id) => pinnedMap.get(id)).filter(Boolean);
  rest.sort((a, b) => {
    if (mode === 'original') return a.idx - b.idx;
    if (mode === 'name_asc') return PL_COLLATOR.compare(a.title, b.title) || (a.idx - b.idx);
    if (mode === 'name_desc') return PL_COLLATOR.compare(b.title, a.title) || (a.idx - b.idx);
    if (mode === 'tracks_desc') return (b.tracks - a.tracks) || (a.idx - b.idx);
    if (mode === 'created_desc' || mode === 'created_asc') {
      const av = Number.isFinite(a.createdMs), bv = Number.isFinite(b.createdMs);
      if (!av && !bv) return a.idx - b.idx;
      if (!av) return 1;
      if (!bv) return -1;
      return (mode === 'created_desc' ? b.createdMs - a.createdMs : a.createdMs - b.createdMs) || (a.idx - b.idx);
    }
    if (mode === 'updated_desc') {
      const av = Number.isFinite(a.updatedMs), bv = Number.isFinite(b.updatedMs);
      if (!av && !bv) return a.idx - b.idx;
      if (!av) return 1;
      if (!bv) return -1;
      return (b.updatedMs - a.updatedMs) || (a.idx - b.idx);
    }
    return a.idx - b.idx;
  });
  for (const move of moves) {
    const fromIdx = rest.findIndex((x) => x.id === move.id);
    if (fromIdx < 0) continue;
    const [picked] = rest.splice(fromIdx, 1);
    if (move.beforeId === null) { rest.push(picked); continue; }
    const toIdx = rest.findIndex((x) => x.id === move.beforeId);
    if (toIdx >= 0) rest.splice(toIdx, 0, picked);
    else rest.splice(fromIdx, 0, picked);
  }
  return [...pinned, ...rest].map((x) => ({...x.row, pinned: pinnedSet.has(x.id), moved: movedSet.has(x.id)}));
}

async function loadPlaylistsOrder({provider, refresh = false} = {}) {
  await run(refresh ? '正在从平台刷新歌单列表…' : '正在读取歌单列表…', async () => {
    const params = new URLSearchParams();
    if (provider) params.set('provider', provider);
    if (refresh) params.set('refresh', '1');
    const data = await api('/panel/v1/playlists/order' + (params.toString() ? '?' + params : ''));
    state.pl.providers = data.providers || [];
    state.pl.provider = data.selectedProvider || null;
    state.pl.rule = data.rule || {mode: 'original', pinnedIds: [], moves: []};
    state.pl.items = data.items || [];
    state.pl.rawItems = (data.items || []).map(({pinned, moved, ...rest}) => rest);
    state.pl.signedIn = Boolean(data.signedIn);
    state.pl.error = data.error || null;
    state.pl.loaded = true;
    state.pl.limit = 80;
    if (state.tab === 'playlists') renderPlaylists();
  });
}

async function savePlaylistRule(nextRule, toastText) {
  const provider = state.pl.provider;
  if (!provider) return;
  state.pl.rule = nextRule;
  state.pl.items = applyLocalPlaylistOrder(state.pl.rawItems, nextRule);
  const listsRoot = document.querySelector('#pl-lists');
  if (listsRoot) paintPlaylistSections(listsRoot);
  try {
    const saved = await api('/panel/v1/playlists/order/' + encodeURIComponent(provider), {
      method: 'PUT', body: nextRule,
    });
    state.pl.rule = saved.rule;
    state.pl.items = applyLocalPlaylistOrder(state.pl.rawItems, saved.rule);
    if (listsRoot) paintPlaylistSections(listsRoot);
    notice('good', toastText || '已保存歌单顺序。在 DJ 软件里刷新歌单即可生效。');
  } catch (error) {
    notice('bad', error.message || '保存歌单顺序失败。');
  }
}

function formatDateShort(iso) {
  if (!iso || typeof iso !== 'string') return '';
  return iso.slice(0, 10);
}

function paintPlaylistSections(container) {
  const pl = state.pl;
  const q = pl.query.trim().toLowerCase();
  const allPinned = pl.items.filter((i) => i.pinned);
  const allNormal = pl.items.filter((i) => !i.pinned);
  const shownPinned = q ? allPinned.filter((i) => i.title.toLowerCase().includes(q)) : allPinned;
  const shownNormal = q ? allNormal.filter((i) => i.title.toLowerCase().includes(q)) : allNormal;
  const searching = q.length > 0;

  const pinItem = (id) => {
    const pinnedIds = [id, ...pl.rule.pinnedIds.filter((x) => x !== id)];
    const moves = pl.rule.moves.filter((m) => m.id !== id);
    savePlaylistRule({...pl.rule, pinnedIds, moves}, '已置顶歌单，刷新 DJ 软件即可生效。');
  };
  const unpinItem = (id) => {
    const pinnedIds = pl.rule.pinnedIds.filter((x) => x !== id);
    savePlaylistRule({...pl.rule, pinnedIds}, '已取消置顶。');
  };
  const movePinned = (id, dir) => {
    const ids = allPinned.map((i) => i.id);
    const idx = ids.indexOf(id);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= ids.length) return;
    [ids[idx], ids[target]] = [ids[target], ids[idx]];
    savePlaylistRule({...pl.rule, pinnedIds: ids}, '已调整置顶顺序。');
  };
  const moveNormal = (id, dir) => {
    const idx = allNormal.findIndex((i) => i.id === id);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= allNormal.length) return;
    const beforeId = dir < 0 ? allNormal[idx - 1].id : (allNormal[idx + 2]?.id ?? null);
    const moves = [...pl.rule.moves.filter((m) => m.id !== id), {id, beforeId}];
    savePlaylistRule({...pl.rule, moves}, '已微调歌单位置，其余歌单保持当前排序。');
  };
  const resetItemMove = (id) => {
    const moves = pl.rule.moves.filter((m) => m.id !== id);
    savePlaylistRule({...pl.rule, moves}, '已恢复该歌单的自然排序位置。');
  };

  const makeRow = (item, index, isPinned) => {
    const metaBits = [item.trackCount + ' 首'];
    if (item.createdAt) metaBits.push('创建 ' + formatDateShort(item.createdAt));
    if (!item.owned) metaBits.push('收藏');
    const rowBtns = [];
    if (isPinned) {
      const pIdx = allPinned.findIndex((x) => x.id === item.id);
      const up = button('', () => movePinned(item.id, -1), 'quiet', 'up');
      up.title = '上移'; up.disabled = searching || pIdx <= 0;
      const down = button('', () => movePinned(item.id, 1), 'quiet', 'down');
      down.title = '下移'; down.disabled = searching || pIdx >= allPinned.length - 1;
      rowBtns.push(up, down, button('取消置顶', () => unpinItem(item.id), 'quiet'));
    } else {
      const nIdx = allNormal.findIndex((x) => x.id === item.id);
      const up = button('', () => moveNormal(item.id, -1), 'quiet', 'up');
      up.title = searching ? '清空搜索词后可上下微调' : '上移一位';
      up.disabled = searching || nIdx <= 0;
      const down = button('', () => moveNormal(item.id, 1), 'quiet', 'down');
      down.title = searching ? '清空搜索词后可上下微调' : '下移一位';
      down.disabled = searching || nIdx >= allNormal.length - 1;
      if (item.moved) rowBtns.push(button('还原位置', () => resetItemMove(item.id), 'quiet'));
      rowBtns.push(up, down, button('置顶', () => pinItem(item.id), '', 'pin'));
    }
    return el('div', {class: 'pl-row' + (isPinned ? ' is-pinned' : '')}, [
      el('span', {class: 'pl-rank'}, [isPinned ? '顶 ' + (index + 1) : String(index + 1)]),
      el('div', {class: 'pl-info'}, [
        el('div', {class: 'pl-title-line'}, [
          el('strong', {title: item.title}, [item.title]),
          isPinned ? pill('warn', '置顶') : (item.moved ? pill('', '已微调') : null),
        ]),
        el('span', {class: 'pl-meta'}, [metaBits.join(' · ')]),
      ]),
      el('div', {class: 'pl-row-actions'}, rowBtns),
    ]);
  };

  const parts = [];
  const summaryText = (searching
    ? '搜索命中 ' + (shownPinned.length + shownNormal.length) + ' / ' + pl.items.length + ' 张歌单'
    : '共 ' + pl.items.length + ' 张歌单')
    + ' · 置顶 ' + allPinned.length + ' 张'
    + (pl.rule.moves.length ? ' · 手动微调 ' + pl.rule.moves.length + ' 张' : '');
  const summaryActions = [];
  if (pl.rule.moves.length) {
    summaryActions.push(button('清空微调', () => savePlaylistRule({...pl.rule, moves: []}, '已清空手动微调。'), 'quiet'));
  }
  if (pl.rule.mode !== 'original' || pl.rule.pinnedIds.length || pl.rule.moves.length || pl.rule.prefixTitles) {
    summaryActions.push(button('全部恢复原顺序', () => {
      if (!window.confirm('取消全部置顶与自定义排序，恢复平台原始顺序吗？')) return;
      savePlaylistRule({mode: 'original', pinnedIds: [], moves: [], prefixTitles: false}, '已恢复平台原始顺序。');
      const sel = document.querySelector('#pl-mode-select');
      if (sel) sel.value = 'original';
      const pref = document.querySelector('#pl-prefix-toggle');
      if (pref) pref.checked = false;
    }, 'danger'));
  }
  parts.push(el('div', {class: 'pl-section-head'}, [muted(summaryText), actions(...summaryActions)]));

  if (shownPinned.length) {
    parts.push(el('div', {class: 'pl-section'}, [
      el('div', {class: 'pl-section-head'}, [el('strong', {}, ['置顶歌单（始终排在最前面）']), muted(shownPinned.length + ' 张')]),
      el('div', {class: 'pl-list'}, shownPinned.map((item, idx) => makeRow(item, idx, true))),
    ]));
  }

  const visibleNormal = shownNormal.slice(0, pl.limit);
  parts.push(el('div', {class: 'pl-section'}, [
    el('div', {class: 'pl-section-head'}, [
      el('strong', {}, [allPinned.length ? '其余歌单（按上方排序方式排列）' : '全部歌单']),
      muted(searching ? '可直接在搜索结果里点「置顶」' : '可置顶，或用 ↑ ↓ 微调单个歌单位置'),
    ]),
    visibleNormal.length
      ? el('div', {class: 'pl-list'}, visibleNormal.map((item, idx) => makeRow(item, idx, false)))
      : muted(searching ? '没有找到包含「' + pl.query.trim() + '」的歌单。' : '当前没有其他歌单。'),
    shownNormal.length > visibleNormal.length
      ? actions(button('展开更多（还有 ' + (shownNormal.length - visibleNormal.length) + ' 张）', () => {
        pl.limit += 120;
        paintPlaylistSections(container);
      }, 'quiet'))
      : null,
  ]));
  container.replaceChildren(...parts.filter(Boolean));
}

const SECTION_MODE_LABELS = {
  single: '单源直连（固定 1 个来源）',
  fallback: '多源顺延（首个可用来源，首页锁定）',
  merge: '多源合并去重（有界快照合并）',
  subfolders: '拆成虚拟歌单 / 文件夹（按候选分项展示）',
};

async function loadSections({refresh = false} = {}) {
  await run(refresh ? '正在刷新所有插件的内容源…' : '正在加载板块编排配置…', async () => {
    const data = await api('/panel/v1/sections' + (refresh ? '?refresh=1' : ''));
    const sec = state.sec;
    sec.loaded = true;
    sec.revision = data.revision || 0;
    sec.routes = data.routes || {};
    sec.providers = data.providers || [];
    sec.feeds = data.feeds || {};
    sec.defaults = data.defaults || {};
    sec.targets = data.targets || [];
    sec.matchStats = data.matchStats || {matched: 0, unmatched: 0, pairs: []};
    if (!sec.targets.some((t) => t.client === sec.targetClient)) {
      sec.targetClient = sec.targets[0]?.client || '*';
    }
    const targetObj = sec.targets.find((t) => t.client === sec.targetClient) || sec.targets[0];
    if (targetObj && !targetObj.slots.some((s) => s.slot === sec.targetSlot)) {
      sec.targetSlot = targetObj.slots[0]?.slot || '';
    }
    if (state.tab === 'sections') renderSections();
  });
}

function defaultFeedForProvider(providerId, sectionKind) {
  const list = state.sec.feeds[providerId] || [];
  if (!list.length) return '';
  if (sectionKind === 'collections') {
    return (list.find((f) => f.kind === 'collections') || list[0]).id;
  }
  return (list.find((f) => f.kind === 'tracks') || list[0]).id;
}

function secRouteKey(client, slot, sectionId) {
  return `${client}:${slot}:${sectionId}`;
}

function normalizeUiDefaultSources(rawSources, providerId) {
  const out = [];
  for (const item of Array.isArray(rawSources) ? rawSources : []) {
    if (typeof item === 'string' && item.trim()) {
      out.push({provider: providerId, feed: item.trim(), label: ''});
      continue;
    }
    if (item && typeof item === 'object' && typeof item.feed === 'string' && item.feed.trim()) {
      out.push({
        provider: item.provider || providerId,
        feed: item.feed.trim(),
        label: item.label ? String(item.label) : '',
      });
    }
  }
  return out;
}

function defaultRouteSpecForSection(providerId, client, slot, sectionId) {
  const map = state.sec.defaults?.[providerId];
  if (!map || typeof map !== 'object' || !sectionId) return null;
  let rawSpec;
  const effClient = client && client !== '*' ? client : null;
  if (effClient && map.clients && typeof map.clients === 'object' && map.clients[effClient] && typeof map.clients[effClient] === 'object') {
    const clientMap = map.clients[effClient];
    const byClientSlot = slot && clientMap[slot] && typeof clientMap[slot] === 'object' ? clientMap[slot][sectionId] : undefined;
    const picked = byClientSlot !== undefined ? byClientSlot : clientMap[sectionId];
    if (picked === null || picked === false || picked === '') return null;
    if (picked !== undefined) rawSpec = picked;
  }
  if (rawSpec === undefined) {
    const bySlot = slot && map[slot] && typeof map[slot] === 'object' ? map[slot][sectionId] : undefined;
    const picked = bySlot !== undefined ? bySlot : map[sectionId];
    if (picked === null || picked === false || picked === '') return null;
    rawSpec = picked;
  }
  if (typeof rawSpec === 'string' && rawSpec.trim()) {
    return {
      mode: 'single',
      dedupe: true,
      labelPrefix: false,
      limitPerSource: 150,
      matchProvider: '',
      sources: [{provider: providerId, feed: rawSpec.trim(), label: ''}],
    };
  }
  if (Array.isArray(rawSpec)) {
    const sources = normalizeUiDefaultSources(rawSpec, providerId);
    if (!sources.length) return null;
    return {
      mode: 'subfolders',
      dedupe: true,
      labelPrefix: false,
      limitPerSource: 100,
      matchProvider: '',
      sources,
    };
  }
  if (rawSpec && typeof rawSpec === 'object' && Array.isArray(rawSpec.sources)) {
    const sources = normalizeUiDefaultSources(rawSpec.sources, providerId);
    if (!sources.length) return null;
    const mode = ['single', 'fallback', 'subfolders', 'merge'].includes(rawSpec.mode)
      ? rawSpec.mode
      : (sources.length > 1 ? 'subfolders' : 'single');
    return {
      mode,
      dedupe: rawSpec.dedupe !== false,
      labelPrefix: rawSpec.labelPrefix === true,
      limitPerSource: Number.isFinite(rawSpec.limitPerSource) ? rawSpec.limitPerSource : 150,
      matchProvider: rawSpec.matchProvider || '',
      sources,
    };
  }
  return null;
}

function getSectionDraft(client, slot, sectionDef, boundProviderId = '') {
  const key = secRouteKey(client, slot, sectionDef.id);
  if (state.sec.drafts[key]) return state.sec.drafts[key];
  const saved = state.sec.routes[key];
  if (saved) {
    state.sec.drafts[key] = {
      mode: saved.mode,
      dedupe: saved.dedupe !== false,
      labelPrefix: saved.labelPrefix === true,
      limitPerSource: saved.limitPerSource || 150,
      matchProvider: saved.matchProvider || '',
      sources: saved.sources.map((s) => ({provider: s.provider, feed: s.feed, label: s.label || ''})),
    };
    return state.sec.drafts[key];
  }
  const firstProvider = (boundProviderId && state.sec.providers.some((p) => p.id === boundProviderId))
    ? boundProviderId
    : (state.sec.providers[0]?.id || '');
  const defRoute = firstProvider ? defaultRouteSpecForSection(firstProvider, client, slot, sectionDef.id) : null;
  if (defRoute && defRoute.sources.length) {
    const validSources = defRoute.sources.filter((s) => (state.sec.feeds[s.provider] || []).some((f) => f.id === s.feed));
    if (validSources.length) {
      state.sec.drafts[key] = {
        mode: defRoute.mode,
        dedupe: defRoute.dedupe !== false,
        labelPrefix: defRoute.labelPrefix === true,
        limitPerSource: defRoute.limitPerSource || 150,
        matchProvider: defRoute.matchProvider || '',
        sources: validSources.map((s) => ({provider: s.provider, feed: s.feed, label: s.label || ''})),
      };
      return state.sec.drafts[key];
    }
  }
  const firstFeed = firstProvider ? defaultFeedForProvider(firstProvider, sectionDef.kind) : '';
  const defaultMode = sectionDef.modes?.[0] || (sectionDef.kind === 'collections' ? 'subfolders' : 'single');
  state.sec.drafts[key] = {
    mode: defaultMode,
    dedupe: true,
    labelPrefix: false,
    limitPerSource: 150,
    matchProvider: '',
    sources: firstProvider && firstFeed ? [{provider: firstProvider, feed: firstFeed, label: ''}] : [],
  };
  return state.sec.drafts[key];
}

function feedDescriptorOf(providerId, feedId) {
  return (state.sec.feeds[providerId] || []).find((f) => f.id === feedId) || null;
}

function draftHasMetadataOnly(draft) {
  return (draft?.sources || []).some((s) => feedDescriptorOf(s.provider, s.feed)?.metadataOnly === true);
}

function renderSections() {
  const sec = state.sec;
  const header = el('div', {class: 'page-head page-head-stack'}, [
    el('div', {}, [
      title('板块编排与自定义插件源'),
      muted('把 DJ 软件里的各个栏目自由映射到任意已装插件的内容源，支持跨平台混搭、多候选顺延、有界合并去重、虚拟歌单以及自定义本地或元数据插件。'),
    ]),
    actions(
      button('刷新插件内容源', () => loadSections({refresh: true}), 'btn-tool', 'rescan'),
      syncCatalogButton('btn-tool'),
    ),
  ]);

  if (!sec.loaded) {
    view.replaceChildren(header, el('section', {class: 'card'}, [muted('正在读取已安装插件与可用板块…')]));
    return;
  }
  if (!sec.providers.length) {
    view.replaceChildren(header, el('section', {class: 'card'}, [
      el('h3', {}, ['还没有曲库或内容源插件']),
      muted('先在首页拖入曲库插件或自定义内容源 .js 插件，即可在这里自由编排各个板块。'),
      pluginManager(),
    ]));
    return;
  }

  const targetObj = sec.targets.find((t) => t.client === sec.targetClient) || sec.targets[0];
  if (!targetObj) {
    view.replaceChildren(header, el('section', {class: 'card'}, [muted('当前运行模式暂无可编排的入口板块。')]));
    return;
  }
  const slotObj = targetObj.slots.find((s) => s.slot === sec.targetSlot) || targetObj.slots[0];
  sec.targetClient = targetObj.client;
  sec.targetSlot = slotObj?.slot || '';

  const clientBar = el('div', {class: 'sec-bar'}, sec.targets.map((t) => {
    const b = button(t.displayName, () => {
      sec.targetClient = t.client;
      sec.targetSlot = t.slots[0]?.slot || '';
      sec.openSection = null;
      renderSections();
    }, '');
    b.setAttribute('aria-pressed', String(t.client === targetObj.client));
    return b;
  }));

  const slotBar = targetObj.slots.length > 1 ? el('div', {class: 'sec-bar'}, targetObj.slots.map((s) => {
    const label = s.providerId ? `${s.label}（主绑：${providerName(s.providerId)}）` : s.label;
    const b = button(label, () => {
      sec.targetSlot = s.slot;
      sec.openSection = null;
      renderSections();
    }, '');
    b.setAttribute('aria-pressed', String(s.slot === slotObj.slot));
    return b;
  })) : null;

  const statsText = sec.matchStats && (sec.matchStats.matched || sec.matchStats.unmatched)
    ? `元数据预匹配缓存：已锁定 ${sec.matchStats.matched} 首，未匹配 ${sec.matchStats.unmatched} 首`
    : '所有板块默认沿用原有曲库逻辑；按需点开任意板块即可自由组合来源。';

  const rematchBtn = sec.matchStats && (sec.matchStats.matched || sec.matchStats.unmatched)
    ? button('清空匹配缓存', async () => {
      await run('正在清空元数据预匹配缓存…', async () => {
        const res = await post('sections/rematch', {});
        sec.matchStats = res.matchStats || {matched: 0, unmatched: 0, pairs: []};
        notice('good', `已清理 ${res.deleted || 0} 条预匹配记录，下次预览或读取时重新匹配。`);
        renderSections();
      });
    }, 'quiet')
    : null;

  const cards = (slotObj?.sections || []).map((sectionDef) => {
    const key = secRouteKey(targetObj.client, slotObj.slot, sectionDef.id);
    const wildKey = secRouteKey('*', slotObj.slot, sectionDef.id);
    const saved = sec.routes[key] || null;
    const inherited = !saved && targetObj.client !== '*' ? (sec.routes[wildKey] || null) : null;
    const isOpen = sec.openSection === key;
    const defRoute = !saved && !inherited && slotObj.providerId
      ? defaultRouteSpecForSection(slotObj.providerId, targetObj.client, slotObj.slot, sectionDef.id)
      : null;
    const defTitles = (defRoute?.sources || [])
      .map((s) => s.label || feedDescriptorOf(s.provider, s.feed)?.title || s.feed)
      .filter(Boolean);
    const statusBadge = saved
      ? pill('pass', `已自定义（${saved.sources.length} 源 / ${saved.mode}）`)
      : inherited
        ? pill('warn', `继承全局（${inherited.sources.length} 源 / ${inherited.mode}）`)
        : pill('', defTitles.length ? `默认：${defTitles.join(' + ')}` : '默认');

    const head = el('div', {class: 'sec-head'}, [
      el('div', {}, [
        el('h3', {}, [sectionDef.label]),
        muted(sectionDef.description || ''),
      ]),
      el('div', {class: 'actions'}, [
        statusBadge,
        button(isOpen ? '收起' : '编排来源', () => {
          sec.openSection = isOpen ? null : key;
          renderSections();
        }, isOpen ? 'quiet' : ''),
      ]),
    ]);

    if (!isOpen) {
      return el('div', {class: 'sec-card' + (saved ? ' is-custom' : '')}, [head]);
    }

    const draft = getSectionDraft(targetObj.client, slotObj.slot, sectionDef, slotObj.providerId || '');
    const allowedModes = Array.isArray(sectionDef.modes) && sectionDef.modes.length ? sectionDef.modes : ['single', 'fallback', 'merge', 'subfolders'];
    if (!allowedModes.includes(draft.mode)) draft.mode = allowedModes[0];

    const modeSelect = el('select', {
      'aria-label': '组合模式',
      onchange: () => {
        draft.mode = modeSelect.value;
        renderSections();
      },
    }, allowedModes.map((m) => el('option', {value: m}, [SECTION_MODE_LABELS[m] || m])));
    modeSelect.value = draft.mode;

    const sourceRows = draft.sources.map((src, idx) => {
      const provSel = el('select', {
        'aria-label': '来源插件',
        onchange: () => {
          src.provider = provSel.value;
          src.feed = defaultFeedForProvider(src.provider, sectionDef.kind);
          renderSections();
        },
      }, sec.providers.map((p) => el('option', {value: p.id}, [p.displayName || p.id])));
      provSel.value = src.provider;

      const availFeeds = sec.feeds[src.provider] || [];
      const feedSel = el('select', {
        'aria-label': '内容源',
        onchange: () => {
          src.feed = feedSel.value;
          renderSections();
        },
      }, availFeeds.map((f) => el('option', {value: f.id}, [
        `${f.title}${f.metadataOnly ? '（元数据）' : ''}${f.kind === 'collections' ? ' [合集]' : ''}`,
      ])));
      if (!availFeeds.some((f) => f.id === src.feed) && availFeeds[0]) src.feed = availFeeds[0].id;
      feedSel.value = src.feed;

      const labelInput = el('input', {
        type: 'text',
        placeholder: '自定义显示名（可选）',
        value: src.label || '',
        oninput: () => { src.label = labelInput.value; },
      });

      const moveUp = button('', () => {
        if (idx <= 0) return;
        const [moved] = draft.sources.splice(idx, 1);
        draft.sources.splice(idx - 1, 0, moved);
        renderSections();
      }, 'quiet', 'up');
      moveUp.disabled = idx === 0;
      const moveDown = button('', () => {
        if (idx >= draft.sources.length - 1) return;
        const [moved] = draft.sources.splice(idx, 1);
        draft.sources.splice(idx + 1, 0, moved);
        renderSections();
      }, 'quiet', 'down');
      moveDown.disabled = idx >= draft.sources.length - 1;
      const removeBtn = button('', () => {
        draft.sources.splice(idx, 1);
        renderSections();
      }, 'quiet', 'close');
      removeBtn.disabled = draft.sources.length <= 1;

      return el('div', {class: 'sec-source-item'}, [
        el('span', {class: 'sec-source-idx'}, [String(idx + 1)]),
        provSel,
        feedSel,
        labelInput,
        el('div', {class: 'pl-row-actions'}, [moveUp, moveDown, removeBtn]),
      ]);
    });

    const addSourceBtn = draft.mode !== 'single' && draft.sources.length < 12
      ? button('添加候选源', () => {
        const nextProv = sec.providers.find((p) => !draft.sources.some((s) => s.provider === p.id))?.id || sec.providers[0]?.id || '';
        const nextFeed = nextProv ? defaultFeedForProvider(nextProv, sectionDef.kind) : '';
        if (nextProv && nextFeed) {
          draft.sources.push({provider: nextProv, feed: nextFeed, label: ''});
          renderSections();
        }
      }, '', 'plus')
      : null;

    const mergeOptions = draft.mode === 'merge' ? el('div', {class: 'sec-row'}, [
      el('label', {class: 'check'}, [
        el('input', {type: 'checkbox', checked: draft.dedupe !== false, onchange: (e) => { draft.dedupe = e.target.checked; }}),
        '跨源自动去重',
      ]),
      el('label', {class: 'check'}, [
        el('input', {type: 'checkbox', checked: draft.labelPrefix === true, onchange: (e) => { draft.labelPrefix = e.target.checked; }}),
        '标题加 [来源] 标签',
      ]),
      el('label', {class: 'check'}, [
        '单源上限',
        el('input', {
          type: 'number', min: 10, max: 300, value: draft.limitPerSource || 150,
          style: 'width: 78px; margin-left: 6px;',
          onchange: (e) => { draft.limitPerSource = Math.min(300, Math.max(10, Number(e.target.value) || 150)); },
        }),
      ]),
    ]) : null;

    const showMatchPicker = draftHasMetadataOnly(draft) || Boolean(draft.matchProvider);
    const matchRow = showMatchPicker ? (() => {
      const sel = el('select', {
        'aria-label': '借用播放平台',
        onchange: () => { draft.matchProvider = sel.value; },
      }, [
        el('option', {value: ''}, ['自动使用当前槽位主绑定曲库']),
        ...sec.providers.map((p) => el('option', {value: p.id}, [`借用 ${p.displayName || p.id} 预匹配播放`])),
      ]);
      sel.value = draft.matchProvider || '';
      return el('div', {class: 'sec-row'}, [
        el('strong', {}, ['元数据预匹配目标：']),
        sel,
      ]);
    })() : null;

    const previewData = sec.previews[key] || null;
    const previewBox = previewData ? el('div', {class: 'sec-preview'}, [
      el('div', {class: 'split'}, [
        el('strong', {}, [`试读结果（共 ${previewData.total} 项，展示前 ${previewData.items.length} 条，耗时 ${previewData.elapsedMs}ms）`]),
        previewData.activeSource ? pill('pass', `命中：${providerName(previewData.activeSource.provider)} / ${previewData.activeSource.feed}`) : null,
      ]),
      ...(previewData.items.length
        ? previewData.items.map((item, i) => el('div', {class: 'sec-preview-row'}, [
          el('span', {class: 'sec-preview-title'}, [
            `${i + 1}. ${item.title || '未命名'}${item.artist ? ' - ' + item.artist : ''}`,
          ]),
          el('span', {class: 'actions'}, [
            item.matchedFrom?.confidence ? pill('pass', `锁定匹配 ${Math.round(item.matchedFrom.confidence * 100)}%`) : null,
            item.matchedFrom?.status === 'unmatched' ? pill('warn', '未匹配') : null,
            pill('', providerName(item.provider)),
          ]),
        ]))
        : [muted('返回为空（请确认对应插件已登录或该内容源当前有数据）。')]),
    ]) : null;

    const buildPayload = () => ({
      mode: draft.mode,
      dedupe: draft.dedupe !== false,
      labelPrefix: draft.labelPrefix === true,
      limitPerSource: Number(draft.limitPerSource) || 150,
      matchProvider: draft.matchProvider || null,
      sources: draft.sources.map((s) => ({provider: s.provider, feed: s.feed, ...(s.label?.trim() ? {label: s.label.trim()} : {})})),
    });

    const previewBtn = button('试读前 5 条', async () => {
      await run('正在实时试读内容源…', async () => {
        const res = await post('sections/preview', {
          client: targetObj.client,
          slot: slotObj.slot,
          section: sectionDef.id,
          primaryProvider: slotObj.providerId || null,
          limit: 5,
          route: buildPayload(),
        });
        sec.previews[key] = res;
        if (res.matchStats) sec.matchStats = res.matchStats;
        renderSections();
      });
    }, '', 'play');

    const saveBtn = button('保存生效', async () => {
      await run('正在保存板块编排…', async () => {
        const res = await api('/panel/v1/sections/route', {
          method: 'PUT',
          body: {client: targetObj.client, slot: slotObj.slot, section: sectionDef.id, route: buildPayload()},
        });
        sec.routes = res.routes || {};
        sec.revision = res.revision || sec.revision;
        if (res.matchStats) sec.matchStats = res.matchStats;
        delete sec.drafts[key];
        notice('good', `已保存「${sectionDef.label}」编排，在 DJ 软件中刷新对应栏目即可生效。`);
        renderSections();
      });
    }, 'primary', 'check');

    const resetBtn = saved ? button('恢复默认', async () => {
      await run('正在恢复默认板块设置…', async () => {
        const res = await api('/panel/v1/sections/route', {
          method: 'PUT',
          body: {client: targetObj.client, slot: slotObj.slot, section: sectionDef.id, route: null},
        });
        sec.routes = res.routes || {};
        sec.revision = res.revision || sec.revision;
        delete sec.drafts[key];
        delete sec.previews[key];
        notice('good', `已将「${sectionDef.label}」恢复为默认行为。`);
        renderSections();
      });
    }, 'quiet') : null;

    return el('div', {class: 'sec-card' + (saved ? ' is-custom' : '')}, [
      head,
      el('div', {class: 'sec-editor'}, [
        el('div', {class: 'sec-row'}, [el('strong', {}, ['组合模式：']), modeSelect, addSourceBtn]),
        el('div', {class: 'sec-sources'}, sourceRows),
        mergeOptions,
        matchRow,
        actions(previewBtn, saveBtn, resetBtn),
        previewBox,
      ]),
    ]);
  });

  view.replaceChildren(
    header,
    el('section', {class: 'card pl-toolbar'}, [
      clientBar,
      slotBar,
      el('div', {class: 'split'}, [muted(statsText), rematchBtn]),
      el('div', {class: 'sec-grid'}, cards),
    ]),
  );
}

function renderPlaylists() {
  const pl = state.pl;
  const header = el('div', {class: 'page-head page-head-stack'}, [
    el('div', {}, [
      title('歌单排序与置顶'),
      muted(state.platform === 'win32'
        ? '自定义排序与置顶会直接透传给 djay Pro、Serato DJ、Rekordbox 和 VirtualDJ；调整完在 DJ 软件里刷新歌单即可生效。'
        : '自定义排序与置顶会直接透传给 djay Pro、Serato DJ、Rekordbox、Cross DJ 和 VirtualDJ；调整完在 DJ 软件里刷新歌单即可生效。'),
    ]),
    (pl.provider || state.providers.length) ? actions(
      pl.provider ? button('从流媒体拉取最新歌单', () => loadPlaylistsOrder({provider: pl.provider, refresh: true}), 'btn-tool', 'rescan') : null,
      state.providers.length ? syncCatalogButton('btn-tool') : null,
    ) : null,
  ]);
  if (!state.providers.length) {
    view.replaceChildren(header, el('section', {class: 'card'}, [
      el('h3', {}, ['还没有曲库插件']), muted('先添加插件并登录音乐账号，再在这里管理歌单排序。'), pluginManager(),
    ]));
    return;
  }
  const providerBar = pl.providers.length > 1 ? el('div', {class: 'actions pl-providers'}, pl.providers.map((p) => {
    const btn = button(p.displayName, () => loadPlaylistsOrder({provider: p.id}), '');
    btn.setAttribute('aria-pressed', String(p.id === pl.provider));
    return btn;
  })) : null;
  const modeSelect = el('select', {
    id: 'pl-mode-select',
    'aria-label': '歌单基础排序方式',
    onchange: () => savePlaylistRule({...pl.rule, mode: modeSelect.value}, '已切换基础排序方式，在 DJ 软件中刷新歌单即可生效。'),
  }, PLAYLIST_MODES.map(([val, label]) => el('option', {value: val}, [label])));
  modeSelect.value = pl.rule.mode || 'original';

  const listsRoot = el('div', {id: 'pl-lists', class: 'pl-toolbar'});
  const searchInput = el('input', {
    type: 'search',
    class: 'pl-search',
    placeholder: '输入关键词实时检索歌单名称（几百张歌单也能秒搜并一键置顶）…',
    'aria-label': '检索歌单名称',
    value: pl.query,
    oninput: () => {
      pl.query = searchInput.value;
      pl.limit = 80;
      paintPlaylistSections(listsRoot);
    },
  });

  if (!pl.loaded) {
    listsRoot.append(muted('正在加载歌单…'));
  } else if (pl.error) {
    listsRoot.append(el('p', {class: 'warn'}, [pl.error]),
      actions(button('重试读取歌单', () => loadPlaylistsOrder({provider: pl.provider, refresh: true}), 'primary', 'rescan')));
  } else if (!pl.signedIn) {
    listsRoot.append(muted('请先登录 ' + providerName(pl.provider) + ' 账号，再加载和排序歌单。'),
      actions(button('前往登录', () => go('accounts'), 'primary', 'accounts')));
  } else if (!pl.items.length) {
    listsRoot.append(muted('当前账号下暂无歌单，或点击上方「从流媒体拉取最新歌单」重新获取。'));
  } else {
    paintPlaylistSections(listsRoot);
  }

  const prefixToggle = el('label', {class: 'check'}, [
    el('input', {
      id: 'pl-prefix-toggle',
      type: 'checkbox',
      checked: Boolean(pl.rule.prefixTitles),
      onchange: (event) => savePlaylistRule(
        {...pl.rule, prefixTitles: event.target.checked},
        event.target.checked ? '已开启歌单序号前缀，所有按名称排序的 DJ 软件也将严格按此顺序显示。' : '已关闭全局序号前缀（Rekordbox 置顶仍会自动保序）。',
      ),
    }),
    '给全部歌单名加序号前缀（让所有按名称排序的 DJ 软件都严格按上方顺序排列）',
  ]);
  const sortHint = muted(state.platform === 'win32'
    ? '说明：Rekordbox 会强制按歌单标题字母排序，置顶与自定义排序会自动为其加前缀使其立即生效；djay Pro 与 VirtualDJ 自动跟随此处顺序；如在 Serato DJ 中发现仍按名称排序，勾选上方选项即可。'
    : '说明：Rekordbox 会强制按歌单标题字母排序，置顶与自定义排序会自动为其加前缀使其立即生效；djay Pro、Cross DJ 与 VirtualDJ 自动跟随此处顺序；如在 Serato DJ 中发现仍按名称排序，勾选上方选项即可。');

  view.replaceChildren(
    header,
    el('section', {class: 'card pl-toolbar'}, [
      providerBar,
      el('div', {class: 'pl-controls'}, [modeSelect, searchInput]),
      prefixToggle,
      sortHint,
      listsRoot,
    ].filter(Boolean)),
  );
}

function renderAccounts() {
  const header = el('div', {class: 'page-head'}, [
    el('div', {}, [
      title('音乐账号'),
      muted('同一平台只需登录一次。切换账号时，已单独指定账号的 DJ 软件不受影响。'),
    ]),
    state.accounts.some((a) => a.profiles.length) ? verifyButton() : null,
  ]);
  const cards = state.accounts.map((account) => accountCard(account));
  if (!cards.length) cards.push(el('section', {class: 'card'}, [
    el('h3', {}, ['还没有曲库插件']), muted('先添加插件，再登录音乐平台。'), pluginManager(),
  ]));
  if (state.lastVerify?.at) cards.push(muted('上次检查 ' + formatTime(state.lastVerify.at)));
  view.replaceChildren(header, ...cards);
}


function audioOptions() {
  const cfg = state.audio;
  const quality = el('select', {'aria-label': '音质'}, [
    el('option', {value: 'lossless'}, ['无损优先（FLAC）']),
    el('option', {value: 'exhigh'}, ['极高（320 kbps）']),
    el('option', {value: 'standard'}, ['低（128 kbps）']),
  ]);
  quality.value = cfg.quality;
  const blockLow = el('input', {type: 'checkbox', checked: !cfg.allowLowBitrate});
  const blockLowRow = el('label', {class: 'check'}, [blockLow, '拦截低音质音源（防止演出误播）']);
  const blockLowHint = muted('仅放行无损、320 kbps MP3 及 256 kbps 以上 AAC；如曲目只有 128 / 192 kbps 版本将拒绝加载。日常练盘不想被拦可取消勾选。');
  const syncBlockLowVisibility = () => {
    const hide = quality.value === 'standard';
    blockLowRow.hidden = hide;
    blockLowHint.hidden = hide;
  };
  syncBlockLowVisibility();
  const save = action('保存', async () => {
    state.audio = await api('/panel/v1/audio', {method: 'PUT', body: {
      quality: quality.value, ignoreClientQuality: true, allowLowBitrate: !blockLow.checked,
    }});
    save.disabled = true;
    notice('good', '已保存。下一首歌将使用新的音质设置。');
  }, 'primary');
  save.disabled = true;
  quality.onchange = () => {
    syncBlockLowVisibility();
    save.disabled = false;
  };
  blockLow.onchange = () => { save.disabled = false; };
  return [
    el('label', {class: 'split'}, ['首选音质', quality]),
    blockLowRow,
    blockLowHint,
    actions(save),
  ];
}

function unavailableOptions() {
  const cfg = state.unavailable || {mode: 'mark', autoMatch: false};
  const mode = el('select', {'aria-label': '无版权歌曲显示方式'}, [
    el('option', {value: 'mark'}, ['灰显并标注「（无版权）」（默认）']),
    el('option', {value: 'grey'}, ['仅灰显（保持原歌名）']),
    el('option', {value: 'hide'}, ['不加载（在歌单与搜索中隐藏）']),
  ]);
  mode.value = cfg.mode || 'mark';
  const autoMatch = el('input', {type: 'checkbox', checked: cfg.autoMatch === true});
  const save = action('保存', async () => {
    state.unavailable = await api('/panel/v1/unavailable', {method: 'PUT', body: {
      mode: mode.value, autoMatch: autoMatch.checked,
    }});
    save.disabled = true;
    notice('good', '已保存无版权曲目处理方式。在 DJ 软件里刷新歌单即可生效。');
  }, 'primary');
  save.disabled = true;
  for (const input of [mode, autoMatch]) input.onchange = () => { save.disabled = false; };
  return [
    el('label', {class: 'split'}, ['无版权歌曲显示', mode]),
    muted('若平台已提供官方可播替代版本，会自动直连播放；没有官方替代版本时，按上方方式处理。'),
    el('label', {class: 'check'}, [autoMatch, '自动匹配并替换为同曲其他可播版本']),
    muted('当平台未提供官方替代版本时，播放时会自动在当前曲库检索同一艺人、同歌名且时长一致的其他可播版本，跳过翻唱、伴奏与现场版。'),
    actions(save),
  ];
}

function gatewayOptions() {
  const gw = state.gateway;
  const controls = [];
  if (gw.supported && gw.needsGateway) {
    controls.push(action(gw.running ? '刷新连接' : '连接曲库', startManually, '', 'rescan', '正在连接曲库…'));
    controls.push(action(state.plan.certTrusted ? '重新验证证书' : '安装并验证证书', async () => {
      if (!state.plan.certTrusted) return installCertificate();
      const result = await post('integration/verify-cert');
      await sync();
      paint();
      notice(result.systemTrusted ? 'good' : 'bad', result.systemTrusted ? '系统已信任此证书。' : result.authorizationError || '系统尚未信任此证书。');
    }));
  }
  if (gw.running || gw.hostsManaged) {
    const stopLabel = gw.netextMode ? '停止透明接管网关' : '停止网关并还原 hosts';
    const stopConfirm = gw.netextMode
      ? '停止进程透明接管网关吗？通过网关连接的在线曲库会暂时断开。'
      : '停止网关并还原 hosts 吗？通过网关连接的在线曲库会暂时断开。';
    controls.push(action(stopLabel, async () => {
      if (!window.confirm(stopConfirm)) return;
      await post('gateway/stop');
      state.startError = '';
      await sync();
      paint();
      notice('good', '网关已停止。重启串流桥之前，网关不会自动启动。');
    }, 'danger'));
  }
  const gwStatusText = gatewayOn() ? (state.refreshNeeded || gw.needsRefresh ? '需刷新连接' : (gw.netextMode ? '透明接管运行中' : '运行中'))
    : gw.external ? '端口被占用' : gw.needsGateway ? '未启动' : '未使用';
  const gwStatusTone = gatewayOn() && !state.refreshNeeded && !gw.needsRefresh ? 'pass' : gw.external ? 'bad' : gw.needsGateway ? 'warn' : '';
  const netextCard = renderTrafficModeCards();
  const helper = state.helper;
  const helperCard = helper?.supported ? (() => {
    const tone = helper.ready ? (helper.needsUpdate ? 'warn' : 'pass') : helper.installed ? 'warn' : '';
    const statusText = helper.ready
      ? (helper.needsUpdate ? '已启用（有新版本）' : '已启用（启停免密码）')
      : helper.installed ? '未运行（已自动回退密码授权）' : '未安装';
    const helperBtns = [];
    if (helper.available && (!helper.installed || !helper.ready || helper.needsUpdate)) {
      helperBtns.push(action(
        helper.installed ? (helper.needsUpdate ? '更新免密助手' : '重新安装免密助手') : '安装免密助手（仅需输 1 次密码）',
        installMacHelper, helper.installed ? '' : 'primary', 'settings', '正在安装 macOS 免密助手，请留意系统授权提示…',
      ));
    }
    if (helper.installed) {
      helperBtns.push(action('卸载免密助手', uninstallMacHelper, 'danger', '', '正在卸载 macOS 免密助手…'));
    }
    return el('div', {class: 'service-item'}, [
      el('div', {class: 'split'}, [
        el('strong', {}, ['macOS 免密助手（LaunchDaemon）']),
        pill(tone, statusText),
      ]),
      muted('安装一次后，开关 443 网关、切换曲库与退出还原 hosts 不再反复询问密码；仅接管固定域名的本地 hosts 与 443 转发，不接管根证书授权，未启用时自动回退原密码弹窗。'),
      helperBtns.length ? actions(...helperBtns) : null,
    ]);
  })() : null;
  return [
    el('div', {class: 'service-item'}, [
      el('div', {class: 'split'}, [
        el('strong', {}, ['本机曲库服务（17650）']),
        pill(state.scan.catalogRunning ? 'pass' : 'warn', state.scan.catalogRunning ? '运行中' : '待检查'),
      ]),
      muted('负责对接已安装的曲库与自定义插件、拉取歌单与搜歌，直接供 VirtualDJ 原生插件连接，并向系统提供本机证书吊销校验。'),
    ]),
    el('div', {class: 'service-item'}, [
      el('div', {class: 'split'}, [
        el('strong', {}, [gw.netextMode ? '曲库网关（进程透明接管）' : '曲库网关（443）']),
        pill(gwStatusTone, gwStatusText),
      ]),
      muted(gw.netextMode
        ? '通过 macOS 系统网络扩展按进程把已绑定 DJ 软件的曲库流量透明转接到本机高端口（' + (gw.port || '-') + '），系统 /etc/hosts 保持原样，不与任何代理或 TUN 软件冲突。'
        : state.platform === 'win32'
          ? '在本机 443 端口把流媒体曲库入口流量转接到本机曲库，供 Serato DJ、Rekordbox、djay Pro 使用（会临时托管对应域名的 hosts，停止网关或退出串流桥后自动还原）。'
          : '在本机 443 端口把流媒体曲库入口流量转接到本机曲库，供 Serato DJ、Rekordbox、djay Pro、Cross DJ 使用（会临时托管对应域名的 hosts，停止网关或退出串流桥后自动还原）。'),
    ]),
    netextCard,
    helperCard,
    gw.needsGateway ? el('div', {class: 'service-item'}, [
      el('div', {class: 'split'}, [
        el('strong', {}, ['本机证书']),
        pill(state.plan.certTrusted ? 'pass' : 'warn', state.plan.certTrusted ? '已受信任' : '待验证'),
      ]),
      muted('让 DJ 软件信任本机 443 网关的 HTTPS 连接，仅在本机生效，可随时在「异常重置与卸载」中移除。'),
    ]) : null,
    state.startError ? el('p', {class: 'warn'}, [state.startError]) : null,
    gw.domains?.length ? more('查看网关使用的域名', [muted(gw.domains.join('、'))]) : null,
    actions(...controls),
  ];
}

function healthOptions() {
  const names = {
    catalog: '本机曲库服务', entry: '曲库网关', directory: '外部曲库服务', certificate: '本机证书',
    plugin: 'VirtualDJ 插件', proxy: '系统代理设置', recovery: '退出时还原系统设置',
  };
  const statuses = {pass: '正常', fail: '需处理', skipped: '已跳过', pending: '待处理', not_tested: '未检查'};
  const results = el('div', {class: 'results', role: 'status'});
  const check = action('开始自检', async () => {
    const health = await post('health/run');
    await sync();
    results.replaceChildren(...health.checks.map((item) => el('div', {class: 'check-result'}, [
      el('div', {}, [
        el('strong', {}, [names[item.id] || item.id]),
        item.reason || item.authorizationError ? muted(item.reason || item.authorizationError) : null,
      ]),
      pill(item.status, statuses[item.status] || item.status),
    ])));
  }, '', 'rescan', '正在检查本机服务…');
  const diagnostics = action('下载诊断包（已脱敏）', async () => {
    const pack = await post('diagnostics/export');
    const blob = new Blob([JSON.stringify(pack, null, 2)], {type: 'application/json'});
    const link = el('a', {href: URL.createObjectURL(blob), download: 'diagnostic.json'});
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }, '', 'download');
  return [
    muted('连不上曲库时，先点「开始自检」。需要反馈问题时，点右上角的「导出日志到桌面」。'),
    actions(check, diagnostics), results,
    more('查看最近操作', [el('pre', {class: 'log', id: 'log'}, [state.log || '暂无操作记录'])]),
  ];
}

function cacheOptions() {
  const summary = muted('');
  const update = async () => {
    const cache = await api('/panel/v1/cache');
    const size = (bytes) => (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    summary.textContent = '音频缓存 ' + cache.audioEntries + ' 项（' + size(cache.audioBytes) + '） · 曲库缓存 '
      + cache.catalogEntries + ' 项（' + size(cache.catalogBytes) + '）';
  };
  const row = actions(syncCatalogButton(''), ...[['audio', '清理音频缓存'], ['catalog', '清理曲库缓存'], ['all', '清理全部缓存']].map(([scope, label]) =>
    action(label, async () => {
      const result = await post('cache/clear', {scope});
      await update();
      const cleared = result.removedEntries ? '已清理 ' + result.removedEntries + ' 项缓存。' : '';
      const playing = result.skippedActive ? '已保留 ' + result.skippedActive + ' 个正在播放的文件。' : '';
      const failed = result.failedEntries ? '有 ' + result.failedEntries + ' 项清理失败。' : '';
      const synced = result.catalogSynced ? '已同步清空内存歌单缓存，在 DJ 软件里刷新即可看到最新歌单。' : '';
      notice(failed ? 'warn' : 'good', cleared + playing + failed + synced || '没有可清理的缓存。');
    })));
  const section = settingsGroup('缓存', '只清理本机缓存，保留正在播放的文件', 'disc', [summary, row]);
  section.ontoggle = () => {
    if (section.open) update().catch((error) => { summary.textContent = error.message; });
  };
  return section;
}

function maintenanceOptions() {
  function restore(uninstall) {
    const label = uninstall ? '彻底移除组件并退出（卸载用）' : '重置系统设置并退出（异常重部署用）';
    return action(label, async () => {
      const components = uninstall
        ? (state.helper?.installed ? '根证书、VirtualDJ 插件和 macOS 免密助手' : '根证书和 VirtualDJ 插件')
        : '根证书';
      const warning = uninstall
        ? '注意：这不是普通关闭按钮，仅在准备卸载时使用。\n\n继续后会还原网络设置，并移除串流桥安装的' + components + '（音乐账号和其他用户数据会保留），随后退出串流桥。要继续吗？'
        : '注意：这不是普通关闭按钮！日常关闭请直接右键系统托盘（或菜单栏）选「退出」。\n\n仅在遇到连接异常需要重新部署，或版本升级后需要重建证书时使用。继续后会还原网络设置、移除旧' + components + '并退出串流桥（音乐账号和插件会保留）。要继续吗？';
      if (!window.confirm(warning)) return;
      const result = await (uninstall ? post('maintenance/uninstall', {removeUserData: false}) : post('recovery/restore'));
      const failed = result.ok === false || result.report?.failed?.length || result.report?.conflicts?.length;
      showExited(
        failed ? '有些设置未能还原' : '已还原系统设置，DJ 串流桥已关闭',
        failed ? '请运行安装包里的「紧急还原系统网络」工具检查网络设置。' : '后台服务与托盘图标正在退出，可以关闭这个页面。重新打开串流桥即可重新部署。',
      );
    }, 'danger');
  }
  const redeploy = action('重置证书并原地重新部署', async () => {
    if (!window.confirm('将清除本机旧证书并立即重新生成、安装证书并重连网关，无需退出串流桥。音乐账号与插件会保留。确定继续吗？')) return;
    const result = await post('maintenance/redeploy');
    state.upgradeNotice = result.upgradeNotice || {required: false};
    state.refreshNeeded = false;
    state.startError = '';
    await sync({scan: true});
    paint(true);
    notice('good', '已重置证书并重新部署。如果 DJ 软件正开着，重启一次 DJ 软件即可生效。');
  }, '', 'rescan', '正在重置并重新部署，请留意系统授权提示…');
  return [
    muted('日常关闭串流桥请右键点击系统托盘图标（macOS 请从菜单栏或程序坞）选择「退出」，不要点下面的按钮。'),
    muted('仅在遇到异常需要重新部署、从旧版本升级需要重建证书，或准备卸载时使用；您的音乐账号与曲库插件都会保留。'),
    actions(redeploy, restore(false), restore(true)),
  ];
}

function settingsGroup(heading, text, symbol, children) {
  return el('details', {class: 'setting'}, [
    el('summary', {}, [icon(symbol), el('span', {}, [el('strong', {}, [heading]), el('small', {}, [text])])]),
    el('div', {class: 'setting-content'}, children),
  ]);
}

function renderSettings() {
  const plugins = state.data.installedPlugins.map((p) => {
    const ver = pluginVersionLabel(p);
    const vhosts = Array.isArray(p.virtualHostDomains) ? p.virtualHostDomains : [];
    const boundNames = Array.isArray(p.boundClients) && p.boundClients.length
      ? p.boundClients.map(clientName).join('、') : '';
    const bindAction = p.auxBound
      ? action('停用绑定', async () => {
        if (!window.confirm('停用插件「' + (p.displayName || p.id) + '」的自动绑定吗？停用后该插件声明的虚拟主机将不再接入网关。')) return;
        await post('plugins/binding', {providerId: p.id, enabled: false});
        await sync({scan: true});
        paint();
        notice('good', '已停用「' + (p.displayName || p.id) + '」的自动绑定。');
      }, 'quiet')
      : !p.bound
        ? action('自动绑定', async () => {
          if (!window.confirm('安全提示：请不要随意加载未知来源的插件。\n\n确认信任「' + (p.displayName || p.id) + '」并自动写入绑定（bindings.json）使其生效吗？')) return;
          await post('plugins/binding', {providerId: p.id, enabled: true, focusClient: state.focus || null});
          await sync({scan: true, start: true});
          paint();
          notice('good', '已自动绑定并启用「' + (p.displayName || p.id) + '」。');
        }, 'quiet')
        : null;
    return el('div', {class: 'plugin-installed-item'}, [
      el('div', {class: 'split'}, [
        el('div', {class: 'row'}, [
          el('strong', {}, [p.displayName || p.id]),
          ver ? pill('pass', ver) : pill('warn', '旧版（未标注版本）'),
          vhosts.length ? pill('', '虚拟主机') : null,
          p.bound ? pill('pass', '已绑定') : pill('warn', '未绑定'),
        ]),
        el('div', {class: 'row'}, [
          muted(p.fileName + ' · ' + Math.ceil(p.size / 1024) + ' KB'),
          bindAction,
        ]),
      ]),
      boundNames
        ? el('small', {class: 'muted'}, ['绑定软件：' + boundNames])
        : (p.standalone ? el('small', {class: 'muted'}, ['运行模式：独立虚拟主机模式']) : null),
      vhosts.length ? el('div', {class: 'vhost-domains'}, ['虚拟主机：' + vhosts.join('、')]) : null,
    ]);
  });
  const modeSummary = state.platform === 'darwin' && state.netext?.supported && (state.netext?.available || state.netext?.preferred)
    ? (state.netext.preferred && !state.netext.needsApproval
      ? '当前：进程透明接管模式（免改 hosts，代理共存），管理网关与证书'
      : '当前：标准 443 网关模式（可切换为进程透明接管），管理网关与证书')
    : '查看连接状态，管理网关和证书';
  const groups = [
    ...(state.platform === 'darwin' && state.netext?.supported && (state.netext?.available || state.netext?.preferred || state.netext?.configured)
      ? [el('details', {class: 'setting', open: Boolean(state.netext?.needsApproval || !state.netext?.preferred)}, [
        el('summary', {}, [icon('shield'), el('span', {}, [
          el('strong', {}, ['流量接管模式（macOS 代理共存）']),
          el('small', {}, [state.netext?.preferred && !state.netext?.needsApproval
            ? '当前使用进程透明接管模式，不改 hosts，与 Clash、Sing-box、VPN、TUN 零冲突'
            : '切换「标准 443 网关」与「进程透明接管模式」，查看三步授权引导']),
        ])]),
        el('div', {class: 'setting-content'}, [renderTrafficModeCards()]),
      ])]
      : []),
    settingsGroup('播放音质', '所有 DJ 软件共用，下一首歌开始生效', 'music', audioOptions()),
    settingsGroup('无版权曲目处理', '设置无版权歌曲的灰显、标注、隐藏与同曲替代', 'music', unavailableOptions()),
    settingsGroup('曲库插件', '添加或更新插件，查看插件目录', 'upload', [
      ...plugins, state.data.pluginsDir ? muted(state.data.pluginsDir) : null, pluginManager(),
    ]),
    settingsGroup('DJ 软件安装路径', '自动扫描未找到时，手动指定软件主程序或安装目录', 'search', [manualClientPathBox({compact: true})]),
    settingsGroup('本机连接', modeSummary, 'settings', gatewayOptions()),
    settingsGroup('自检与日志', '排查连接问题，下载诊断包', 'search', healthOptions()),
    cacheOptions(),
    settingsGroup('异常重置与卸载', '仅在遇到异常需要重新部署或卸载时使用（日常关闭请从托盘/菜单栏退出）', 'back', maintenanceOptions()),
  ];
  view.replaceChildren(...[
    upgradeBanner(),
    el('div', {class: 'page-head'}, [title('设置与帮助'), button('打开设置向导', () => go('wizard'), 'quiet', 'rescan')]),
    el('section', {class: 'card settings'}, groups),
  ].filter(Boolean));
}

async function main() {
  openWelcomeSplash('正在启动 DJ 串流桥…');
  let keepSplashForExit = false;
  try {
    const boot = await api('/panel/v1/bootstrap');
    state.csrf = boot.csrfToken;
    state.platform = boot.environment.platform;
    if (boot.environment.version) {
      const verEl = document.querySelector('#app-version');
      if (verEl) { verEl.textContent = 'v' + boot.environment.version; verEl.hidden = false; }
    }
    state.upgradeNotice = boot.upgradeNotice || null;
    if (boot.showProxyNotice) await waitProxyNotice(boot);
    else {
      const sub = document.querySelector('#welcome .welcome-sub');
      if (sub) sub.textContent = '正在扫描 DJ 软件并连接本机曲库…';
    }
    const exportButton = document.querySelector('#export-logs');
    exportButton.addEventListener('click', exportLogsToDesktop);
    exportButton.disabled = false;
    const source = new EventSource('/panel/v1/events');
    state.eventSource = source;
    source.onmessage = (event) => {
      state.log += event.data + '\n';
      const log = document.querySelector('#log');
      if (log) log.textContent = state.log;
      try {
        const parsed = JSON.parse(event.data);
        if (parsed && parsed.kind === 'shutdown') showExited();
        else if (parsed && parsed.kind === 'gateway' && !state.busy && !state.exited) {
          api('/panel/v1/gateway').then((gw) => {
            state.gateway = gw;
            if (!gw.running) state.refreshNeeded = false;
            paint();
          }).catch(() => {});
        }
      } catch {}
    };
    let probeTimer = null;
    source.onerror = () => {
      if (state.exited || probeTimer) return;
      probeTimer = setTimeout(async () => {
        probeTimer = null;
        if (state.exited) return;
        try {
          const res = await fetch('/panel/v1/bootstrap', {headers: {accept: 'application/json'}});
          if (!res.ok) return;
        } catch {
          showExited();
        }
      }, 600);
    };
    state.audio = await api('/panel/v1/audio');
    state.unavailable = await api('/panel/v1/unavailable').catch(() => ({mode: 'mark', autoMatch: false}));
    await sync({scan: true, start: true});
    state.tab = hasAnyConfigured() ? 'home' : 'wizard';
    paint(true);
    keepSplashForExit = true;
    await closeWelcomeSplash({minDurationMs: 1800});
    syncHelperUpdateModal();
  } finally {
    if (!keepSplashForExit) await closeWelcomeSplash({immediate: true});
  }
}

run('正在查找 DJ 软件…', main);
