'use strict';

const tabs = [['home', '首页'], ['accounts', '音乐账号'], ['settings', '设置与帮助']];
const steps = ['选软件', '选曲库', '完成连接', '去试播'];
const state = {
  tab: 'home', step: 0, focus: null, csrf: '', platform: '', log: '', qrCleanup: null,
  autoDeclined: false, startError: '', refreshNeeded: false, dirty: false, busy: false,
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

async function showWelcome(showNotice) {
  const dialog = document.querySelector('#welcome');
  dialog.addEventListener('cancel', (event) => event.preventDefault());
  dialog.showModal();
  if (!showNotice) {
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      await new Promise((resolve) => setTimeout(resolve, 750));
    }
    dialog.close();
    return;
  }
  document.querySelector('#proxy-notice').hidden = false;
  const button = document.querySelector('#welcome-accept');
  const skip = document.querySelector('#welcome-skip');
  const deadline = performance.now() + 3000;
  await new Promise((resolve) => {
    function tick() {
      const remaining = deadline - performance.now();
      if (remaining > 0) {
        button.textContent = '确定使用（' + Math.ceil(remaining / 1000) + ' 秒）';
        setTimeout(tick, Math.min(1000, Math.ceil(remaining)));
        return;
      }
      button.textContent = '确定使用';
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
          document.querySelector('#welcome-error').textContent = '偏好保存失败，请重试或取消勾选后继续。';
          button.disabled = false;
          return;
        }
      }
      dialog.close();
      resolve();
    };
  });
}

async function exportLogsToDesktop(event) {
  const button = event.currentTarget;
  const status = document.querySelector('#export-status');
  button.disabled = true;
  status.className = 'pending';
  status.textContent = '正在保存日志到桌面…';
  try {
    const {fileName} = await api('/panel/v1/diagnostics/desktop', {method: 'POST', body: {}});
    status.className = 'pass';
    status.textContent = '日志已保存到桌面：' + fileName;
  } catch (error) {
    status.className = 'bad';
    status.textContent = '导出日志失败：' + (error instanceof TypeError || error instanceof SyntaxError
      ? '无法读取本机控制面板的响应，请刷新后重试。'
      : error.message);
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
const currentClient = () => state.clients.find((c) => c.client === state.focus);
const providerName = (id) => state.data.providerOptions.find((p) => p.id === id)?.displayName || id;
const accountFor = (id) => state.accounts.find((account) => account.providerId === id);
const profileName = (profile) => profile.label || profile.nick || '默认账号';
const clientName = (id) => state.clients.find((c) => c.client === id)?.displayName || id;
const isNative = (client) => client.client === 'virtualdj';
const gatewayOn = () => state.gateway.running && state.gateway.managedByPanel && state.gateway.hostsManaged;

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
      ? '连不上本机音乐桥。请检查应用是否还在运行，再从应用菜单打开面板。' : error.message;
    if (!view.childElementCount) {
      view.append(el('section', {class: 'card'}, [title('面板加载失败'), muted(text),
        actions(button('重新加载', () => location.reload(), 'primary', 'rescan'))]));
    } else {
      notice('bad', text);
      if (error.code === 'REVISION_MISMATCH') {
        feedback.insertBefore(button('重新载入配置', scanAgain, '', 'rescan'), feedback.lastChild);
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

async function autoStart(retry = false) {
  if (state.autoDeclined || !state.scan.wizard.networkPlan.needsHosts) return;
  const start = (body) => post('gateway/start', {automatic: true, retry, ...body});
  activity.textContent = '正在检查音乐桥连接…';
  try {
    let result = await start();
    if (result.confirmationDomains) {
      const allow = window.confirm('以后在设置就绪时自动启动音乐桥吗？\n\n'
        + '启动时会临时修改以下域名的本机 hosts 记录并监听 443 端口。系统可能要求管理员授权。停止或退出时会还原。\n\n'
        + result.confirmationDomains.join('、'));
      if (!allow) {
        state.autoDeclined = true;
        return;
      }
      activity.textContent = '正在启动音乐桥，请留意系统权限提示…';
      result = await start({consent: result.confirmationDomains});
    }
    state.startError = result.setup || '';
  } catch (error) {
    state.startError = error.message;
  }
}

async function sync({scan = false, start = false, retry = false} = {}) {
  if (scan) state.scan = await post('discovery/scan');
  if (start) await autoStart(retry);
  const [data, accounts, gateway, plan] = await Promise.all([
    api('/panel/v1/bindings'), api('/panel/v1/accounts'), api('/panel/v1/gateway'), api('/panel/v1/integration/plan'),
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
  if (!gateway.running) state.refreshNeeded = false;
  if (gatewayOn()) state.startError = '';
  state.providers = data.providerOptions.filter((p) => p.installed);
  state.clients = data.clients.map((c) => {
    const found = state.scan.clients.find((item) => item.clientId === c.client);
    return {...c, ...found, detected: Boolean(found), displayName: found?.displayName || c.displayName || c.client};
  }).filter((c) => c.detected || activeSlots(c).length);
  state.clients.sort((a, b) => Number(b.running || false) - Number(a.running || false)
    || Number(b.detected) - Number(a.detected) || activeSlots(b).length - activeSlots(a).length);
  if (!currentClient()) state.focus = state.clients[0]?.client;
  if (scan) state.checkedAt = new Date();
}

function canLeave() {
  return !state.dirty || window.confirm('还没保存修改。要放弃这次修改吗？');
}

function go(tab, step = 0) {
  if (!canLeave()) return;
  feedback.hidden = true;
  state.tab = tab;
  state.step = step;
  state.dirty = false;
  paint(true);
}

function paint(move = false) {
  stopQr();
  const wizard = state.tab === 'wizard';
  const editing = state.tab === 'edit';
  document.body.classList.toggle('guiding', wizard);
  nav.replaceChildren(...(wizard
    ? [button(state.clients.some((c) => activeSlots(c).length) ? '返回首页' : '稍后设置', () => go('home'), 'quiet')]
    : tabs.map(([id, label]) => {
      const item = button(label, () => go(id), '', id);
      if (id === (editing ? 'home' : state.tab)) item.setAttribute('aria-current', 'page');
      return item;
    })));
  if (wizard) renderWizard();
  else if (editing) view.replaceChildren(el('section', {class: 'card wizard-card'}, chooseLibraries(currentClient())));
  else if (state.tab === 'home') renderHome();
  else if (state.tab === 'accounts') renderAccounts();
  else renderSettings();
  if (move) {
    window.scrollTo(0, 0);
    if (state.busy) state.focusTitle = true;
    else view.querySelector('h2')?.focus({preventScroll: true});
  }
}

function appMark(client) {
  const initials = {djay: 'dj', rekordbox: 'rb', serato: 'S', virtualdj: 'V', traktor: 'T'};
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

function missingApps() {
  return el('div', {class: 'empty'}, [
    icon('search'), el('h3', {}, [state.scan.scanFailed ? '软件扫描失败' : '没有找到 DJ 软件']),
    muted(state.platform === 'win32'
      ? '请确认 DJ 软件已安装在 Program Files 目录，打开一次软件，再重新扫描。'
      : '请把 DJ 软件放进「应用程序」文件夹，打开一次软件，再重新扫描。'),
    button('重新扫描', scanAgain, 'primary', 'rescan'),
  ]);
}


function nextTask(client) {
  const slots = activeSlots(client);
  if (!client.detected) return {
    kind: 'rescan', label: '未检测到软件', heading: '找不到 ' + client.displayName,
    text: '曲库设置已保留。请确认软件还在原来的安装目录，再重新扫描。', cta: '重新扫描',
  };
  if (state.scan.catalogRunning === false) return {
    kind: 'rescan', label: '本机服务未启动', heading: '音乐桥的曲库服务没有启动',
    text: '请退出其他正在运行的音乐桥，再重新打开应用。如果仍然失败，导出桌面日志排查。', cta: '重新检查',
  };
  if (!slots.length) return {
    kind: 'library', label: '未连接曲库', heading: '给 ' + client.displayName + ' 选一个曲库',
    text: isNative(client) && ['installed', 'protected'].includes(state.plan.pluginState)
      ? '已经找到 DJMusicBridge 插件。选好曲库并登录后，就能回到 VirtualDJ 搜歌。'
      : '先选一个你常用的音乐平台。以后随时可以更换，或再接入一个曲库。', cta: '连接曲库',
  };
  const missing = slots.filter((s) => s.status === 'missing');
  if (missing.length) return {
    kind: 'missing', label: '缺少曲库插件',
    heading: '找不到 ' + missing.map((s) => providerName(s.providerId)).join('、') + ' 的曲库插件',
    text: '原来的选择已保留。请重新添加缺少的插件，或换一个曲库。', cta: '添加曲库插件',
  };
  if (slots.some((s) => s.status === 'inactive')) return {
    kind: 'reload', label: '曲库未加载', heading: '重新加载保存的曲库',
    text: '已找到插件。点击重新加载，继续使用原来的曲库和账号设置。', cta: '重新加载曲库',
  };
  for (const slot of slots) {
    const name = providerName(slot.providerId);
    if (slot.status === 'login') return {
      kind: 'login', label: '需要登录', heading: '登录' + name, slot,
      text: client.displayName + ' 已选好曲库。登录后，其他接入这个平台的软件也能使用同一账号。', cta: '登录' + name,
    };
    if (slot.status === 'profile') return {
      kind: 'profile', label: '请重选账号', heading: name + ' 的指定账号已失效', slot,
      text: '展开「指定账号」换成已登录的账号，或恢复为跟随当前账号。', cta: '调整账号',
    };
  }
  if (isNative(client)) {
    if (!['installed', 'protected'].includes(state.plan.pluginState)) return {
      kind: 'plugin', label: '需要安装插件', heading: '把曲库加到 VirtualDJ',
      text: '安装后，左侧「网络曲库」里会出现 DJMusicBridge。' + (client.running ? '安装完成后请重启 VirtualDJ。' : ''),
      cta: '安装 VirtualDJ 插件',
    };
  } else if (!state.gateway.supported || !state.gateway.needsGateway) {
    return {
      kind: 'unsupported', label: '入口不可用', heading: '当前版本未提供这个在线入口',
      text: '已保存曲库选择，请在「设置与帮助」里检查本机组件。', cta: '查看设置',
    };
  } else if (!state.plan.certTrusted) {
    return {
      kind: 'cert', label: '需要授权', heading: '允许 ' + client.displayName + ' 连接本机曲库',
      text: '这个入口需要安装并信任音乐桥的本机根证书。系统可能要求管理员授权。你可以在「设置与帮助」中移除它。',
      cta: '安装并验证证书',
    };
  } else if (state.gateway.external) {
    return {
      kind: 'rescan', label: '端口被占用', heading: '另一个程序正在使用端口 ' + state.gateway.port,
      text: '请先关闭占用端口的程序，再重新检查连接。', cta: '重新检查',
    };
  } else if (!gatewayOn() || state.refreshNeeded) {
    return {
      kind: state.startError ? 'retry' : 'start',
      label: state.startError ? '启动失败' : state.refreshNeeded ? '需要刷新' : '音乐桥未启动',
      heading: state.startError ? '音乐桥未能启动' : state.refreshNeeded ? '应用新的曲库入口' : '启动音乐桥',
      text: state.startError || '启动时会临时修改本机 hosts 并监听 443 端口。停止或退出音乐桥时会还原。',
      cta: state.startError ? '重试启动' : state.refreshNeeded ? '刷新连接' : '启动音乐桥',
    };
  }
  const protectedPlugin = isNative(client) && state.plan.pluginState === 'protected';
  const pending = slots.find((slot) => slotProfiles(slot).some((p) => p.status === 'unknown'));
  return {
    kind: 'ready', label: pending ? '账号待验证' : protectedPlugin ? '请确认插件入口' : '本机已就绪',
    protectedPlugin, pending,
    heading: (client.running ? '回到 ' : '打开 ') + client.displayName + ' 试播',
    text: protectedPlugin ? '检测到已有同名插件，已保留原文件。请先确认软件里能看到 DJMusicBridge。'
      : '保持音乐桥在后台运行，关掉这个网页也可以继续使用。',
  };
}

function slotProfiles(slot) {
  const {libraryProfileIds, playbackProfileId} = slot.accountConfig;
  return accountFor(slot.providerId).profiles.filter((p) => p.id === playbackProfileId ||
    (libraryProfileIds.length ? libraryProfileIds.includes(p.id) : p.active));
}

function slotSummary(slot) {
  const account = accountFor(slot.providerId);
  const {libraryProfileIds, playbackProfileId} = slot.accountConfig;
  if (slot.status === 'missing') return '缺少插件';
  if (slot.status === 'inactive') return '未加载';
  if (slot.status === 'login') return '未登录';
  if (slot.status === 'profile') return '指定账号已失效';
  const profiles = account.profiles;
  const names = libraryProfileIds.length
    ? profiles.filter((p) => libraryProfileIds.includes(p.id)) : profiles.filter((p) => p.active);
  const play = profiles.find((p) => p.id === playbackProfileId);
  const labels = [names.map(profileName).join('、') || '已登录'];
  if (play) labels.push('播放用 ' + profileName(play));
  if (play?.status === 'unknown' || names.some((p) => p.status === 'unknown')) labels.push('待验证');
  return labels.join(' · ');
}

function connections(client) {
  return el('div', {class: 'routes'}, activeSlots(client).map((slot) =>
    el('div', {class: 'route'}, [
      el('span', {class: 'source'}, [slot.label]), icon('arrow'),
      el('strong', {}, [providerName(slot.providerId)]),
      el('small', {class: slot.status === 'ready' ? 'muted' : 'warn'}, [slotSummary(slot)]),
    ])));
}

function instructions(client) {
  const slots = activeSlots(client);
  const native = isNative(client);
  const names = slots.map((s) => '「' + s.label + '」').join('或');
  const lines = native ? [
    ['打开「网络曲库」', '在左侧选 DJMusicBridge。刚装完插件时，请先重启 VirtualDJ。'],
    ['在歌曲列表右上角搜歌', '看到「0 Songs」也可以直接在放大镜旁输入歌名或歌手。' + (slots.length > 1 ? '两个曲库会一起搜索。' : '')],
    ['把歌曲拖到左盘或右盘', '等歌曲加载完成，按播放键试听。'],
  ] : [
    ['在 ' + client.displayName + ' 里找到 ' + names, '选择上面对应的在线曲库入口。'],
    ['点击该入口的「登录」', '首次使用时，在 DJ 软件里完成这一步，曲库才会显示。已经登录的入口可以直接搜索。'],
    ['搜一首你熟悉的歌', '把搜索结果拖到卡座，加载完成后按播放键试听。'],
  ];
  return el('ol', {class: 'instructions'}, lines.map(([name, detail]) =>
    el('li', {}, [el('strong', {}, [name]), muted(detail)])));
}

function quickGuide(client) {
  if (isNative(client)) return [
    el('strong', {}, ['网络曲库 → DJMusicBridge']),
    muted('看到「0 Songs」时，直接在歌曲列表右上角输入歌名或歌手。'),
  ];
  return [
    el('strong', {}, [activeSlots(client).map((s) => s.label).join(' 或 ') + ' → 登录']),
    muted('首次使用时，先在 DJ 软件里点击对应入口的「登录」，再搜索歌曲。'),
  ];
}

function disconnectButton(client) {
  return action('断开曲库', async () => {
    if (!window.confirm('断开 ' + client.displayName + ' 的全部曲库吗？音乐账号和其他软件的设置都会保留。')) return;
    const slots = Object.fromEntries(client.slots.map((s) => [s.slot, null]));
    await saveSlots(client, slots, slots);
    go('home');
    const reminder = state.refreshNeeded ? '请在「设置与帮助 → 本机连接」' + (state.gateway.needsGateway ? '刷新连接。' : '停止网关。') : '';
    notice(reminder ? 'warn' : 'good', '已断开 ' + client.displayName + ' 的曲库，音乐账号已保留。' + reminder);
  }, 'danger');
}

function homeAction(task) {
  if (task.kind === 'reload') return reloadButton(currentClient());
  if (task.kind === 'rescan') return button(task.cta, scanAgain, 'primary', 'rescan');
  if (task.kind === 'retry') return retryButton();
  if (task.kind === 'start') return action(task.cta, startManually, 'primary', 'play', '正在启动音乐桥…');
  if (task.kind === 'unsupported') return button(task.cta, () => go('settings'), 'primary', 'settings');
  if (task.kind === 'profile') return button(task.cta, () => go('edit'), 'primary', 'edit');
  if (task.kind === 'library') return button(task.cta, () => go('wizard', 1), 'primary', 'arrow');
  return button(task.kind === 'cert' ? '查看授权说明' : task.kind === 'plugin' ? '继续设置' : task.cta,
    () => go('wizard', 2), 'primary', 'arrow');
}

function renderHome() {
  const client = currentClient();
  const header = el('div', {class: 'page-head'}, [
    title('我的 DJ 软件'),
    client ? actions(el('small', {class: 'muted'}, ['上次检查 ' + formatTime(state.checkedAt)]),
      button('刷新状态', scanAgain, 'quiet', 'rescan')) : null,
  ]);
  if (!client) {
    view.replaceChildren(header, el('section', {class: 'card'}, [missingApps()]));
    return;
  }
  const choices = el('div', {class: 'clients', role: 'group', 'aria-label': '选择要查看的 DJ 软件'}, state.clients.map((item) => {
    const task = nextTask(item);
    const selected = client === item;
    return el('button', {
      type: 'button', class: 'client-option', 'aria-pressed': String(selected), onclick: () => {
        if (selected) return;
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
  const linked = activeSlots(client).length > 0;
  const ready = task.kind === 'ready';
  const detail = el('section', {class: 'card focus-card', 'aria-label': client.displayName}, [
    el('div', {class: 'card-head'}, [
      el('div', {class: 'app-name'}, [
        appMark(client), el('div', {}, [
          el('h3', {}, [client.displayName]), muted(client.detected ? clientMeta(client) : '已保存设置'),
        ]),
      ]),
      linked ? button('更改曲库', () => go('edit'), 'quiet', 'edit') : null,
    ]),
    linked ? connections(client) : null,
    el('div', {class: 'next ' + (ready ? 'ready' : '')}, [
      el('h3', {}, [icon(ready ? 'play' : 'info'), ready
        ? (client.running ? '回到 ' : '打开 ') + client.displayName + ' 搜歌' : task.heading]),
      ready ? el('div', {class: 'quick-guide'}, quickGuide(client)) : muted(task.text),
      task.protectedPlugin ? muted(task.text) : null,
      task.pending ? actions(verifyButton(task.pending.providerId)) : null,
      ready ? more('查看完整试播步骤', [instructions(client), muted('使用时请让音乐桥保持运行。可以关闭这个网页。')])
        : actions(homeAction(task)),
    ]),
    linked ? el('div', {class: 'card-foot'}, [
      button('管理音乐账号', () => go('accounts'), 'quiet', 'accounts'), disconnectButton(client),
    ]) : null,
  ]);
  view.replaceChildren(header, el('div', {class: 'dashboard'}, [choices, detail]));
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
  if (!available.length) return [missingApps()];
  const next = button('下一步，选曲库', () => go('wizard', 1), 'primary', 'arrow');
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
    wizardTitle('你用哪款 DJ 软件？', '先选一款，接上常用的音乐平台。以后可以在首页给其他软件单独选曲库。'),
    el('div', {class: 'choices', role: 'radiogroup', 'aria-label': 'DJ 软件'}, options),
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
    footer(button('再连一款软件', () => go('wizard'), 'quiet', 'plus'),
      button('完成，回到首页', () => go('home'), 'primary', 'check')),
  ];
  view.replaceChildren(progress(index), el('section', {class: 'card wizard-card'}, content));
}


async function saveSlots(client, slots, slotAccounts) {
  const previousDomains = gatewayOn() ? state.gateway.domains : [];
  await api('/panel/v1/clients/' + client.client + '/slots', {
    method: 'PUT', body: {slots, slotAccounts, expectedRevision: state.data.revision},
  });
  state.dirty = false;
  await sync({scan: true, start: !isNative(client) && Object.values(slots).some(Boolean)});
  if (previousDomains?.length && gatewayOn() && previousDomains.join() !== state.gateway.domains.join()) {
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
  const label = ids.length ? '指定账号 · 已自定义' : '指定账号与合并歌单';
  return more(label, [
    el('div', {class: 'advanced'}, [
      invalid ? el('p', {class: 'warn'}, ['之前指定的账号已失效或已移除。请重新选择，或点「跟随当前账号」。']) : null,
      el('strong', {}, ['歌单来源']),
      muted('默认跟随当前账号。多选可合并歌单，方便 B2B 演出。'), source,
      config.libraryProfileIds.length > 1 ? el('label', {class: 'check'}, [
        el('input', {type: 'checkbox', checked: config.mergeLabel, onchange: (event) => {
          config.mergeLabel = event.target.checked;
          change();
        }}), '在歌单名前标注账号名',
      ]) : null,
      el('label', {class: 'split'}, ['播放账号', play]),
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
    const account = accountFor(id);
    const current = account?.profiles.find((p) => p.active);
    const status = account?.signedIn ? (current ? profileName(current) + ' · ' : '') +
      (current?.status === 'unknown' ? '待验证' : '已登录') : '下一步登录';
    return el('label', {class: 'choice'}, [
      el('input', {type: 'radio', name: 'library', value: id, checked: id === selected,
        onchange: () => { selected = id; assign(); }}),
      el('span', {class: 'music-mark'}, [icon('music')]),
      el('span', {class: 'client-name'}, [
        el('strong', {}, [displayName]), el('small', {class: account?.signedIn && current?.status !== 'unknown' ? 'pass' : 'muted'}, [status]),
      ]),
    ]);
  });
  const entryChoice = isNative(client) ? null : el('div', {class: 'entry-choice'}, [
    el('strong', {}, ['在 ' + client.displayName + ' 里从哪里打开？']),
    el('div', {class: 'actions'}, drafts.map((draft) => el('label', {}, [
      el('input', {type: 'radio', name: 'entry', checked: draft === entry, onchange: () => { entry = draft; assign(); }}),
      draft.slot.label,
    ]))),
    muted('选择的入口将显示你的曲库，另一个入口保留原服务。'),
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
  if (!state.providers.length) return [
    wizardTitle('先添加曲库插件', '音乐桥需要一个 .js 文件才能读取对应平台的曲库。添加后，在这里给 ' + client.displayName + ' 选曲库。'),
    pluginManager(), actions(back),
  ];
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
    hint.textContent = missing ? '有曲库缺少插件，请添加插件或更换曲库。'
      : invalid ? '请调整已失效的指定账号。'
        : !selected.length ? '请选择一个曲库。' : '';
  }
  function editRow(draft) {
    const {slot} = draft;
    const options = el('div', {class: 'slot-options'});
    const select = el('select', {'aria-label': slot.label + ' 使用的曲库', onchange: () => {
      draft.providerId = select.value || null;
      draft.config = draft.providerId === slot.providerId ? structuredClone(slot.accountConfig)
        : {libraryProfileIds: [], playbackProfileId: null, mergeLabel: true};
      showOptions();
      update();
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
      const current = account?.profiles.find((p) => p.active);
      const custom = libraryProfileIds.length || playbackProfileId;
      const status = !account?.signedIn ? '待登录' : custom ? '已指定账号' : '当前账号 · ' + (current ? profileName(current) : '已登录');
      if (account?.signedIn || custom) {
        options.append(el('small', {class: 'muted'}, [status]));
        const details = accountOptions(slot, account, draft.config, () => {
          showOptions(true);
          update();
        });
        if (keepOpen) details.open = true;
        options.append(details);
      } else options.append(el('small', {class: 'warn'}, ['保存后登录这个曲库']));
    }
    showOptions();
    return el('div', {class: 'slot'}, [
      el('div', {class: 'split'}, [
        el('div', {}, [el('strong', {}, [slot.label]), muted(native ? slot.slot === 'one' ? '常用曲库' : '可选，和第一个曲库一起搜索' : slot.detail)]),
        select,
      ]), options,
    ]);
  }
  const editor = el('div', {class: 'editor'});
  function editBoth() {
    editor.replaceChildren(el('div', {class: 'slots'}, drafts.map(editRow)));
    update();
  }
  if (linked) editBoth();
  else editor.append(...firstLibrary(client, drafts, update, editBoth).filter(Boolean));
  return [
    wizardTitle(editing ? '更改 ' + client.displayName + ' 的曲库' : '给 ' + client.displayName + ' 选曲库', native
      ? '选好后，在 VirtualDJ 的「网络曲库 → DJMusicBridge」里搜歌。'
      : '选一个常用的音乐平台，再选它在 DJ 软件里的入口。'),
    editor,
    more('没看到想用的曲库？添加插件', [pluginManager()], client.slots.some((s) => s.status === 'missing')),
    footer(back, actions(hint, save)),
  ];
}

function pluginManager() {
  if (!state.data.pluginsDir) return muted('当前版本未提供插件目录，请检查是否已正确安装音乐桥。');
  const input = el('input', {type: 'file', accept: '.js,text/javascript,application/javascript', multiple: true, hidden: true});
  async function upload(fileList) {
    const files = [...fileList];
    if (!files.length || !canLeave()) return;
    await run('正在检查曲库插件…', async () => {
      const payloads = [];
      for (const file of files) {
        if (!/\.js$/i.test(file.name)) throw new Error('请选择 .js 格式的曲库插件。');
        if (file.size > 512 * 1024) throw new Error(file.name + ' 超过 512 KB，请检查是否选对了文件。');
        payloads.push({fileName: file.name, content: await file.text()});
      }
      const result = await post('plugins/install', {files: payloads});
      const needRestart = result.installed.some((p) => p.needsGatewayRestart);
      const summary = result.installed.map((p) => p.displayName + (p.unchanged ? ' 已是当前版本' : p.replaced ? ' 已更新' : ' 已添加')).join('、');
      state.dirty = false;
      const nativeSetup = ['wizard', 'edit'].includes(state.tab) && isNative(currentClient());
      await sync({start: !nativeSetup});
      paint();
      notice(needRestart ? 'warn' : 'good', summary + (needRestart ? '。请退出并重新打开音乐桥，让新插件生效。' : '。'));
    });
  }
  input.onchange = async () => {
    try { await upload(input.files); }
    finally { input.value = ''; }
  };
  const zone = button('选择插件文件，或拖到这里', () => input.click(), 'drop-zone', 'upload');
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
    zone, input, muted('仅添加来源可信的 .js 文件。同一平台的新插件会替换旧版。'),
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
        notice('good', '检测到 ' + state.providers.length + ' 个可用曲库。');
      }, 'quiet', 'rescan'),
    ),
  ]);
}


async function startManually() {
  if (!window.confirm('启动会临时修改以下域名的本机 hosts 记录，并监听 443 端口。停止或退出后会还原。系统可能要求管理员授权。\n\n'
      + state.gateway.domains.join('、') + '\n\n确认启动吗？')) return;
  const result = await post('gateway/start');
  if (result.status === 'skipped') throw new Error(result.message || '请先选择需要连接的曲库。');
  state.refreshNeeded = false;
  state.startError = '';
  await sync({scan: true});
  paint(true);
}

async function installCertificate() {
  const result = await post('integration/install-cert');
  if (!result.systemTrusted) throw new Error(result.authorizationError || result.message || '证书还未获得系统信任。请检查系统授权后重试。');
  await sync({scan: true, start: true, retry: true});
  paint(true);
}

function retryButton() {
  return action('重试启动', async () => {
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
    else content.push(muted('当前版本没有提供这个曲库的账号服务，请检查插件或更换曲库。'));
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
    next = action(task.cta, installCertificate, 'primary', 'check', '正在验证本机证书，请留意系统权限提示…');
  } else if (task.kind === 'retry') {
    next = retryButton();
  } else if (task.kind === 'start') {
    next = action(task.cta, startManually, 'primary', 'play', '正在启动音乐桥，请留意系统权限提示…');
  } else if (task.kind === 'rescan') {
    next = button(task.cta, scanAgain, 'primary', 'rescan');
  } else if (task.kind === 'unsupported') {
    next = button(task.cta, () => go('settings'), 'primary', 'settings');
  } else {
    return [...content, actions(button(task.cta, () => go('wizard', 1), 'primary', 'edit'))];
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
    const summary = [['valid', '个正常'], ['refreshed', '个已刷新'], ['expired', '个需要重新登录'], ['unknown', '个待验证']]
      .filter(([key]) => counts[key]).map(([key, text]) => counts[key] + ' ' + text).join('，');
    await sync({start: true});
    paint();
    notice(counts.expired || counts.unknown || !summary ? 'warn' : 'good', summary || '没有可检查的账号。');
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
    const status = el('strong', {}, ['正在连接' + name]);
    const help = muted('请稍候。');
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
      notice('warn', '取消登录请求未送达。请勿再扫描原二维码。');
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
      placeholder.textContent = '请刷新二维码';
      status.textContent = '登录未完成';
      help.textContent = message;
    }

    async function poll() {
      try {
        const result = await api(url);
        if (closed) return;
        if (result.status === 'authorized') {
          url = null;
          await run('正在更新账号…', () => accountChanged(name + ' 已登录。'));
          return;
        }
        if (['expired', 'cancelled', 'error'].includes(result.status)) {
          url = null;
          failed(result.message || '二维码已过期或已取消，请刷新后重试。');
          return;
        }
        if (result.qrimg && image.src !== result.qrimg) image.src = result.qrimg;
        if (result.status === 'scanned') status.textContent = '请在手机上确认登录';
        if (result.message) help.textContent = result.message;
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
      status.textContent = '用手机扫码登录';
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
      el('strong', {}, [targetProfile ? ('更新账号 Cookie：' + (targetProfile.label || targetProfile.id)) : ('添加新的 ' + (account.displayName || account.providerId) + ' 账号')]),
      labelInput,
      cookieInput,
      el('label', {class: 'muted'}, [activateCheck, '保存后立即设为当前使用账号']),
      el('div', {class: 'actions'}, [
        el('button', {type: 'button', class: 'primary', onclick: () => run('正在检查账号…', async () => {
          const cookie = cookieInput.value.trim();
          if (!cookie) throw new Error('请先粘贴 Cookie');
          const saved = await api('/panel/v1/accounts/' + account.providerId + '/profiles', {
            method: 'POST',
            body: {
              profileId: editingProfileId,
              label: labelInput.value.trim(),
              cookie,
              activate: activateCheck.checked,
            },
          });
          const name = (saved.profile && (saved.profile.nick || saved.profile.label)) || '账号';
          await accountChanged(name + ' 的账号设置已保存。');
        })}, ['校验并保存']),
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
      await accountChanged(name + ' 已切换到「' + profileName(profile) + '」。');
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
    signIn.append(muted('这个平台的曲库插件已移除。重新添加后可以继续使用保存的账号。'),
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
      if (!window.confirm('从本机删除「' + profileName(profile) + '」吗？使用这个账号的曲库需要重新选择账号。')) return;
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
    if (!window.confirm('退出' + name + ' 的当前账号吗？' + (linked ? '将影响 ' + linked + '。' : '') + '其他账号会保留。')) return;
    await post('accounts/' + account.providerId + '/logout');
    await accountChanged('已退出' + name + ' 的当前账号。', false);
  }, 'danger');
  return el('section', {class: 'card account'}, [
    el('div', {class: 'card-head'}, [
      el('div', {}, [
        el('h3', {}, [name]),
        muted(linked ? '用于 ' + linked : '尚未连接 DJ 软件'),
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

function renderAccounts() {
  const header = el('div', {class: 'page-head'}, [
    el('div', {}, [
      title('音乐账号'),
      muted('同一平台只需登录一次。切换当前账号会影响所有跟随它的 DJ 软件。'),
    ]),
    state.accounts.some((a) => a.profiles.length) ? verifyButton() : null,
  ]);
  const cards = state.accounts.map((account) => accountCard(account));
  if (!cards.length) cards.push(el('section', {class: 'card'}, [
    el('h3', {}, ['还没有可登录的曲库']), muted('添加音乐平台的曲库插件后，就可以在这里登录。'), pluginManager(),
  ]));
  if (state.lastVerify?.at) cards.push(muted('上次检查 ' + formatTime(state.lastVerify.at)));
  view.replaceChildren(header, ...cards);
}


function audioOptions() {
  const cfg = state.audio;
  const quality = el('select', {'aria-label': '音质'}, [
    el('option', {value: 'lossless'}, ['无损优先 · FLAC']),
    el('option', {value: 'exhigh'}, ['极高 · 320 kbps']),
    el('option', {value: 'standard'}, ['标准 · 128–192 kbps']),
  ]);
  quality.value = cfg.quality;
  const follow = el('input', {type: 'checkbox', checked: !cfg.ignoreClientQuality});
  const allow = el('input', {type: 'checkbox', checked: cfg.allowLowBitrate});
  const save = action('保存音质', async () => {
    state.audio = await api('/panel/v1/audio', {method: 'PUT', body: {
      quality: quality.value, ignoreClientQuality: !follow.checked, allowLowBitrate: allow.checked,
    }});
    save.disabled = true;
    notice('good', '音质已保存，从下一首歌开始生效。');
  }, 'primary');
  save.disabled = true;
  for (const input of [quality, follow, allow]) input.onchange = () => { save.disabled = false; };
  return [
    el('label', {class: 'split'}, ['首选音质', quality]),
    el('label', {class: 'check'}, [follow, '优先使用 DJ 软件里的音质设置']),
    el('label', {class: 'check'}, [allow, '没有高音质版本时，允许播放低于 320 kbps 的音源（含 256 kbps AAC）']),
    actions(save),
  ];
}

function gatewayOptions() {
  const gw = state.gateway;
  const controls = [];
  if (gw.supported && gw.needsGateway) {
    controls.push(action(gw.running ? '刷新连接' : '启动音乐桥', startManually, '', 'rescan', '正在启动音乐桥…'));
    controls.push(action(state.plan.certTrusted ? '重新验证证书' : '安装并验证证书', async () => {
      if (!state.plan.certTrusted) return installCertificate();
      const result = await post('integration/verify-cert');
      await sync();
      paint();
      notice(result.systemTrusted ? 'good' : 'bad', result.systemTrusted ? '本机证书已受信任。' : result.authorizationError || '证书未受信任。');
    }));
  }
  if (gw.running || gw.hostsManaged) controls.push(action('停止网关并还原 hosts', async () => {
    if (!window.confirm('停止后，使用在线入口的 DJ 软件会暂时断开。要继续吗？')) return;
    await post('gateway/stop');
    state.startError = '';
    await sync();
    paint();
    notice('good', '已停止网关，本次运行期间会保持停止。');
  }, 'danger'));
  return [
    muted('VirtualDJ 原生插件通过本机曲库服务连接，无需启动网关或安装证书。'),
    gw.needsGateway || gw.running ? muted('其他在线入口使用本机 443 端口和本机根证书。启动会临时修改 hosts，停止或退出后还原。') : null,
    el('p', {}, ['本机曲库服务（17650） · ' + (state.scan.catalogRunning ? '运行中' : '待检查')]),
    el('p', {}, ['在线入口（443） · ' + (gatewayOn() ? '运行中' : gw.external ? '端口被占用' : gw.needsGateway ? '未启动' : '未使用')]),
    gw.needsGateway ? el('p', {}, ['本机证书 · ' + (state.plan.certTrusted ? '已受信任' : '待验证')]) : null,
    state.startError ? el('p', {class: 'warn'}, [state.startError]) : null,
    gw.domains?.length ? more('涉及的域名', [muted(gw.domains.join('、'))]) : null,
    actions(...controls),
  ];
}

function healthOptions() {
  const names = {
    catalog: '本机曲库服务', entry: '在线入口', directory: '外部曲库服务', certificate: '本机证书',
    plugin: 'VirtualDJ 插件', proxy: '系统代理设置', recovery: '退出恢复',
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
  const diagnostics = action('下载脱敏诊断包', async () => {
    const pack = await post('diagnostics/export');
    const blob = new Blob([JSON.stringify(pack, null, 2)], {type: 'application/json'});
    const link = el('a', {href: URL.createObjectURL(blob), download: 'diagnostic.json'});
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }, '', 'download');
  return [
    muted('遇到连接问题时，先在这里检查。需要反馈时，可以点右上角「导出日志到桌面」。'),
    actions(check, diagnostics), results,
    more('查看最近操作', [el('pre', {class: 'log', id: 'log'}, [state.log || '暂无操作记录'])]),
  ];
}

function cacheOptions() {
  const summary = muted('');
  const update = async () => {
    const cache = await api('/panel/v1/cache');
    const size = (bytes) => (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    summary.textContent = '音频 ' + cache.audioEntries + ' 项（' + size(cache.audioBytes) + '） · 曲库目录 '
      + cache.catalogEntries + ' 项（' + size(cache.catalogBytes) + '）';
  };
  const row = actions(...[['audio', '清理音频'], ['catalog', '清理曲库目录'], ['all', '清理全部缓存']].map(([scope, label]) =>
    action(label, async () => {
      const result = await post('cache/clear', {scope});
      await update();
      notice(result.failedEntries ? 'warn' : 'good', '已清理 ' + result.removedEntries + ' 项，保留正在播放的 ' + result.skippedActive + ' 项。'
        + (result.failedEntries ? '另有 ' + result.failedEntries + ' 项清理失败。' : ''));
    })));
  const section = settingsGroup('缓存', '仅清理本机缓存，保留正在播放的文件', 'disc', [summary, row]);
  section.ontoggle = () => {
    if (section.open) update().catch((error) => { summary.textContent = error.message; });
  };
  return section;
}

function maintenanceOptions() {
  function restore(uninstall) {
    const label = uninstall ? '移除组件并退出' : '还原系统设置并退出';
    return action(label, async () => {
      const detail = uninstall ? '还会移除本应用安装的根证书和 VirtualDJ 插件。保留用户数据。' : '';
      if (!window.confirm('将停止音乐桥，还原本应用修改的系统设置并退出。' + detail + '要继续吗？')) return;
      const result = await (uninstall ? post('maintenance/uninstall', {removeUserData: false}) : post('recovery/restore'));
      const failed = result.ok === false || result.report?.failed?.length || result.report?.conflicts?.length;
      nav.replaceChildren();
      document.querySelector('#export-logs').disabled = true;
      view.replaceChildren(el('section', {class: 'card'}, [
        title(failed ? '有些设置未能还原' : '已还原系统设置'),
        muted(failed ? '请使用应用附带的「紧急还原系统网络」工具检查网络。' : '音乐桥正在退出，可以关闭这个页面。'),
      ]));
    }, 'danger');
  }
  return [
    muted('仅在排查问题或准备卸载时使用。移除组件会一并移除本应用安装的根证书和 VirtualDJ 插件，保留音乐账号。'),
    actions(restore(false), restore(true)),
  ];
}

function settingsGroup(heading, text, symbol, children) {
  return el('details', {class: 'setting'}, [
    el('summary', {}, [icon(symbol), el('span', {}, [el('strong', {}, [heading]), el('small', {}, [text])])]),
    el('div', {class: 'setting-content'}, children),
  ]);
}

function renderSettings() {
  const plugins = state.data.installedPlugins.map((p) => el('div', {class: 'split'}, [
    el('strong', {}, [p.displayName || p.id]), muted(p.fileName + ' · ' + Math.ceil(p.size / 1024) + ' KB'),
  ]));
  const groups = [
    settingsGroup('播放音质', '所有 DJ 软件共用，从下一首歌生效', 'music', audioOptions()),
    settingsGroup('曲库插件', '添加、更新插件，或打开插件目录', 'upload', [
      ...plugins, state.data.pluginsDir ? muted(state.data.pluginsDir) : null, pluginManager(),
    ]),
    settingsGroup('本机连接', '查看服务状态、管理网关和证书', 'settings', gatewayOptions()),
    settingsGroup('自检与日志', '检查连接问题，下载诊断包', 'search', healthOptions()),
    cacheOptions(),
    settingsGroup('还原与卸载', '还原系统设置或移除组件', 'back', maintenanceOptions()),
  ];
  view.replaceChildren(
    el('div', {class: 'page-head'}, [title('设置与帮助'), button('重新开始引导', () => go('wizard'), 'quiet', 'rescan')]),
    el('section', {class: 'card settings'}, groups),
  );
}

async function main() {
  const boot = await api('/panel/v1/bootstrap');
  state.csrf = boot.csrfToken;
  state.platform = boot.environment.platform;
  await showWelcome(boot.showProxyNotice);
  const exportButton = document.querySelector('#export-logs');
  exportButton.addEventListener('click', exportLogsToDesktop);
  exportButton.disabled = false;
  const source = new EventSource('/panel/v1/events');
  source.onmessage = (event) => {
    state.log += event.data + '\n';
    const log = document.querySelector('#log');
    if (log) log.textContent = state.log;
  };
  state.audio = await api('/panel/v1/audio');
  await sync({scan: true, start: true});
  state.tab = state.clients.some((c) => activeSlots(c).length) ? 'home' : 'wizard';
  paint(true);
}

run('正在查找 DJ 软件…', main);
