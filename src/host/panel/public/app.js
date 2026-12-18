'use strict';

const tabs = [
  ['wizard', '初始化向导（4 步）'],
  ['slots', '软件与槽位'],
  ['accounts', '共享账号'],
  ['health', '自检与缓存'],
  ['maintain', '诊断与退出恢复'],
];

const state = {tab: 'wizard', csrf: '', platform: '', log: '', clients: null, notice: null, qrCleanup: null, autoDeclined: false};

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

function field(label, value) {
  return el('p', {class: 'muted'}, [label + '：' + (value == null || value === '' ? '—' : value)]);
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
  if (!payload.ok) throw new Error((payload.error && payload.error.message) || '操作失败');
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

function bridgeNotice(tone, message, retry = false) {
  const box = document.querySelector('#bridge-status');
  box.className = 'notice ' + tone;
  box.hidden = !message;
  box.replaceChildren(message);
  if (retry) box.append(el('button', {type: 'button', class: 'primary', onclick: async () => {
    await autoStart(true);
    await render();
  }}, ['重试启动']));
}

async function autoStart(retry = false) {
  if (state.autoDeclined) return;
  const start = (body) => api('/panel/v1/gateway/start', {method: 'POST', body: {automatic: true, retry, ...body}});
  bridgeNotice('warn', '正在检查桥接环境…');
  try {
    let result = await start();
    if (result.confirmationDomains) {
      const allow = window.confirm('允许 DJ 音乐桥在设置就绪后自动启动吗？\n\n'
        + '启动时会为下列域名临时修改本机 hosts 并监听 443 端口，停止或退出后还原。系统可能要求管理员授权。\n\n'
        + result.confirmationDomains.join('、'));
      if (!allow) {
        state.autoDeclined = true;
        bridgeNotice('warn', '已取消自动启动。需要时可在「软件与槽位」手动启动。');
        return;
      }
      bridgeNotice('warn', '正在启动音乐桥，请留意系统权限提示。');
      result = await start({consent: result.confirmationDomains});
    }
    if (result.setup) {
      bridgeNotice('warn', result.setup);
      if (state.tab !== 'wizard') document.querySelector('#bridge-status').append(el('button', {
        type: 'button', onclick: () => { state.tab = 'wizard'; render(); },
      }, ['打开向导']));
    } else {
      bridgeNotice('good', result.status === 'pass' ? '音乐桥已启动，可以打开 DJ 软件了。' : '');
    }
  } catch (error) {
    bridgeNotice('bad', '音乐桥启动失败。' + error.message, true);
  }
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

function renderTabs() {
  const nav = document.querySelector('#tabs');
  nav.replaceChildren(...tabs.map(([id, label]) => el('button', {
    type: 'button',
    'aria-pressed': state.tab === id ? 'true' : 'false',
    onclick: () => { state.tab = id; render(); },
  }, [label])));
}

function statusText(value) {
  return {pass: '已完成', fail: '未通过', skipped: '已跳过', pending: '待处理', not_tested: '尚未检查'}[value] || value || '待处理';
}

const CHECK_LABELS = {
  catalog: '桥接核心服务（17650）',
  entry: '流媒体替换网关（443）',
  directory: '外置曲库 API 服务（3000，选配）',
  certificate: '本地根证书系统信任',
  plugin: 'VirtualDJ 原生插件',
  proxy: '既有代理（零改动）',
  recovery: '退出恢复引擎',
};

function noticeBanner() {
  if (!state.notice) return null;
  return el('div', {class: 'notice ' + (state.notice.tone || 'warn')}, [
    el('span', {}, [state.notice.text]),
    el('button', {type: 'button', class: 'ghost-btn', onclick: () => { state.notice = null; render(); }}, ['知道了']),
  ]);
}

function setNotice(tone, text) {
  state.notice = {tone, text};
}

function safeAction(fn) {
  return async (...args) => {
    try { await fn(...args); }
    catch (error) {
      setNotice('bad', (error && error.message) || '操作失败');
      render();
    }
  };
}

async function runStepHealth(plan, selected) {
  const notes = [];
  if (selected.has('virtualdj') && plan.plugin === 'required') {
    const res = await api('/panel/v1/integration/install-vdj-plugin', {method: 'POST', body: {}});
    if (res && res.message) notes.push(res.message);
    else if (res && res.status === 'pass') notes.push('VirtualDJ 原生插件已安装');
  }
  const health = await api('/panel/v1/health/run', {method: 'POST', body: {}});
  const failed = (health.checks || []).filter((item) => item.status === 'fail');
  if (failed.length) {
    setNotice('warn', (notes.length ? notes.join('；') + '；' : '') + '自检完成，' + failed.length + ' 项待处理：'
      + failed.map((item) => CHECK_LABELS[item.id] || item.id).join('、'));
  } else {
    setNotice('good', (notes.length ? notes.join('；') + '；' : '') + '本机自检已全部通过。');
  }
  await autoStart();
  return health;
}

async function renderWizard(forceScan = false) {
  if (forceScan || !state.clients) {
    const scanned = await api('/panel/v1/discovery/scan', {method: 'POST', body: {}});
    state.clients = scanned.clients || [];
    await autoStart();
  }
  const plan = await api('/panel/v1/integration/plan');
  const clients = state.clients;
  const selected = new Set(plan.selected || []);
  const view = document.querySelector('#view');

  async function selectApps(ids) {
    const res = await api('/panel/v1/discovery/scan', {method: 'POST', body: {select: ids}});
    if (res && Array.isArray(res.clients)) state.clients = res.clients;
    await autoStart();
    await renderWizard(false);
  }

  async function verifyOrInstallCert() {
    const endpoint = plan.certTrusted ? '/panel/v1/integration/verify-cert' : '/panel/v1/integration/install-cert';
    const result = await api(endpoint, {method: 'POST', body: {}});
    if (result.systemTrusted) {
      await autoStart();
      setNotice('good', result.already
        ? '本地根证书此前已安装并通过系统信任验证，可直接进入下一步。'
        : '本地根证书已通过系统信任验证，可进入下一步。');
    } else {
      setNotice('bad', '证书尚未被系统信任：' + (result.authorizationError || '请确认已授予系统信任权限'));
    }
    await renderWizard(false);
  }

  function primaryCta() {
    if (plan.nextStep === 'discover') {
      if (clients.length) {
        return el('button', {type: 'button', class: 'primary', onclick: safeAction(async () => {
          await selectApps(clients.map((item) => item.clientId));
          setNotice('good', '已勾选全部检测到的 DJ 软件，请继续下一步。');
          await renderWizard(false);
        })}, ['下一步：全选已检测软件并继续 →']);
      }
      return el('button', {type: 'button', class: 'primary', onclick: safeAction(() => renderWizard(true))}, ['① 扫描本机 DJ 软件']);
    }
    if (plan.nextStep === 'certificate') {
      return el('button', {type: 'button', class: 'primary', onclick: safeAction(verifyOrInstallCert)}, ['② 安装根证书并验证']);
    }
    if (plan.nextStep === 'health') {
      return el('button', {type: 'button', class: 'primary', onclick: safeAction(async () => {
        await runStepHealth(plan, selected);
        await renderWizard(false);
      })}, ['下一步：检查连接与插件 →']);
    }
    if (plan.nextStep === 'login') {
      return el('button', {type: 'button', class: 'primary', onclick: () => { state.tab = 'accounts'; render(); }}, ['下一步：前往登录音乐账号 →']);
    }
    return el('button', {type: 'button', class: 'primary', onclick: () => { state.tab = 'slots'; render(); }}, ['进入软件与槽位 →']);
  }

  const hintText = plan.nextStep === 'done'
    ? '向导已完成。可在「软件与槽位」查看或更改曲库绑定。'
    : (plan.reason || '勾选你正在用的 DJ 软件（即刻生效）。只使用 VirtualDJ Pro 时，可以跳过根证书。');

  view.replaceChildren(el('section', {class: 'card'}, [
    el('h2', {}, ['初始化向导']),
    noticeBanner(),
    el('div', {class: 'steps'}, plan.steps.map((step, index) => el('div', {
      class: 'step' + (plan.nextStep === step.id ? ' active' : '') + (step.status === 'pass' ? ' done' : ''),
    }, [
      el('strong', {}, [(index + 1) + '. ' + step.title]),
      el('span', {class: step.status}, [statusText(step.status)]),
      step.reason ? el('small', {class: 'muted'}, [step.reason]) : null,
    ]))),
    el('div', {class: 'app-list'}, clients.length ? clients.map((client) => {
      const checked = selected.has(client.clientId);
      const extraVersions = client.installCount > 1 ? '共 ' + client.installCount + ' 个版本' : '';
      const modeTag = (client.availableModes || []).includes('native') ? '支持原生插件' : '本机证书通道';
      return el('label', {class: 'app-item' + (checked ? ' checked' : '')}, [
        el('input', {
          type: 'checkbox',
          checked: checked ? 'checked' : null,
          onchange: safeAction(async (event) => {
            if (event.target.checked) selected.add(client.clientId);
            else selected.delete(client.clientId);
            await selectApps([...selected]);
          }),
        }),
        el('span', {class: 'app-main'}, [
          el('strong', {}, [client.displayName]),
          client.version ? el('span', {class: 'pill'}, ['v' + client.version]) : null,
          extraVersions ? el('span', {class: 'pill muted-pill'}, [extraVersions]) : null,
        ]),
        el('span', {class: 'app-meta'}, [
          el('span', {class: 'pill ' + (client.running ? 'live' : 'muted-pill')}, [client.running ? '运行中' : '未运行']),
          el('span', {class: 'pill muted-pill'}, [modeTag]),
        ]),
      ]);
    }) : [el('p', {class: 'muted'}, ['未检测到常见 DJ 软件，可点击下方按钮重新扫描。'])]),
    el('p', {class: 'muted'}, [hintText]),
    el('div', {class: 'actions'}, [
      primaryCta(),
      el('button', {type: 'button', onclick: safeAction(async () => {
        await renderWizard(true);
        setNotice('good', '已重新扫描本机 DJ 软件与证书状态。');
        await renderWizard(false);
      })}, ['重新扫描软件']),
      plan.certificate !== 'skipped' && plan.nextStep !== 'certificate'
        ? el('button', {type: 'button', onclick: safeAction(verifyOrInstallCert)}, [plan.certTrusted ? '重新验证根证书' : '安装根证书'])
        : null,
      plan.nextStep !== 'health'
        ? el('button', {type: 'button', onclick: safeAction(async () => {
          await runStepHealth(plan, selected);
          state.tab = 'health';
          render();
        })}, ['查看自检详情'])
        : null,
      el('button', {type: 'button', onclick: () => { state.tab = 'accounts'; render(); }}, [
        plan.signedInCount > 0 ? '共享账号（已登录 ' + plan.signedInCount + ' 个）' : '共享账号',
      ]),
    ]),
  ]));
}

function renderGatewayCard(gw) {
  if (!gw) return null;
  const statusPill = gw.running
    ? el('span', {class: 'pill live'}, ['运行中 · 端口 ' + gw.port + (gw.hostsManaged ? ' · hosts 已接管' : '')])
    : el('span', {class: 'pill ' + (gw.needsGateway ? 'warn-pill' : 'muted-pill')}, [gw.external ? '端口被占用' : gw.needsGateway ? '未启动' : '待绑定槽位']);
  const subtitle = !gw.supported
    ? (gw.reason || '当前模式不含第三方流媒体替换网关')
    : gw.running
      ? ('已接管 ' + (gw.domains || []).length + ' 个域名' + (gw.pid ? '（PID ' + gw.pid + '）' : '') + '。在「软件与槽位」切换曲库后自动生效，退出面板时自动停止并还原 hosts。')
      : gw.needsGateway
        ? ('已准备好接管 ' + (gw.domains || []).length + ' 个域名。djay / Serato / rekordbox 需开启此网关；VirtualDJ 原生插件无需开启。')
        : '尚未为支持证书通道的 DJ 软件绑定槽位；请先在下方为对应软件选择曲库插件并保存。';
  const buttons = [];
  let preStartHint = null;
  if (gw.supported) {
    if (!gw.running) {
      if (gw.needsGateway) {
        preStartHint = el('div', {class: 'notice warn'}, [
          el('span', {}, [
            state.platform === 'win32'
              ? '启动前提示：接管网关需要写入系统 hosts 并监听本机 443 端口，可能会触发 UAC 提权以及杀毒/安全软件（如 Windows Defender、火绒、360 等）的拦截弹窗，请在弹窗中手动选择「允许 / 放行」（退出程序时会自动还原 hosts）。'
              : '启动前提示：接管网关需要修改系统 hosts 并监听本机 443 端口，如弹出系统权限或安全软件提示，请手动确认放行（退出程序时会自动还原 hosts）。',
          ]),
        ]);
      }
      buttons.push(el('button', {
        type: 'button',
        class: 'primary',
        disabled: !gw.needsGateway,
        onclick: safeAction(async () => {
          if (state.platform === 'win32') {
            const ok = window.confirm(
              '启动接管网关将修改本机 hosts 并监听 443 端口。\n\n'
              + '接下来可能会触发：\n'
              + '1. 系统管理员权限（UAC）确认框\n'
              + '2. 杀毒 / 安全软件（如 Windows Defender、火绒、360 等）的“修改 hosts”或“防火墙”拦截弹窗\n\n'
              + '请在弹窗中手动选择「允许 / 放行」（停止网关或退出程序时会自动还原 hosts）。\n\n确认继续启动吗？',
            );
            if (!ok) return;
          }
          setNotice('warn', '正在准备证书、接管 hosts 并启动 443 替换网关（如弹出权限或安全软件拦截框，请点击允许/放行）…');
          const res = await api('/panel/v1/gateway/start', {method: 'POST', body: {}});
          bridgeNotice('good', '');
          if (res.status === 'skipped') setNotice('warn', res.message || '尚未绑定需要接管的软件槽位');
          else setNotice('good', '443 替换网关已启动，hosts 已接管，现在可以打开 DJ 软件使用。');
          await render();
        }),
      }, ['一键启动 443 替换网关']));
    } else {
      buttons.push(el('button', {
        type: 'button',
        class: 'danger',
        onclick: safeAction(async () => {
          await api('/panel/v1/gateway/stop', {method: 'POST', body: {}});
          bridgeNotice('good', '');
          setNotice('good', '已停止 443 替换网关并还原系统 hosts。');
          await render();
        }),
      }, ['停止网关并还原 hosts']));
      buttons.push(el('button', {
        type: 'button',
        onclick: safeAction(async () => {
          await api('/panel/v1/gateway/start', {method: 'POST', body: {}});
          setNotice('good', '已刷新 443 替换网关与域名配置。');
          await render();
        }),
      }, ['刷新域名配置']));
    }
  }
  return el('section', {class: 'card'}, [
    el('div', {class: 'card-head'}, [
      el('div', {class: 'slot-info'}, [
        el('h2', {}, ['流媒体替换网关（443）']),
        el('small', {class: 'muted'}, [subtitle]),
      ]),
      statusPill,
    ]),
    ...(preStartHint ? [preStartHint] : []),
    buttons.length ? el('div', {class: 'actions'}, buttons) : null,
  ]);
}

async function renderSlots() {
  const [data, accounts, audioCfg, gw] = await Promise.all([
    api('/panel/v1/bindings'),
    api('/panel/v1/accounts'),
    api('/panel/v1/audio'),
    api('/panel/v1/gateway'),
  ]);
  const qualitySelect = el('select', {}, [
    el('option', {value: 'lossless'}, ['无损优先（FLAC，推荐·免转码更快）']),
    el('option', {value: 'exhigh'}, ['极高音质（320k，省流量）']),
    el('option', {value: 'standard'}, ['标准音质（128k–192k，非会员/弱网）']),
  ]);
  qualitySelect.value = audioCfg.quality || 'lossless';
  const ignoreCheck = el('input', {type: 'checkbox', checked: audioCfg.ignoreClientQuality !== false});
  const allowLowCheck = el('input', {type: 'checkbox', checked: audioCfg.allowLowBitrate === true});
  const audioCard = el('section', {class: 'card'}, [
    el('div', {class: 'card-head'}, [
      el('div', {class: 'slot-info'}, [
        el('h2', {}, ['全局音质设置']),
        el('small', {class: 'muted'}, ['由桥统一决定向上游请求的音质，并自动适配各 DJ 软件支持的容器格式，保存后下一首歌即刻生效。']),
      ]),
    ]),
    el('div', {class: 'slot-row'}, [
      el('div', {class: 'slot-info'}, [el('strong', {}, ['目标音质档位'])]),
      el('div', {class: 'slot-ctrl'}, [qualitySelect]),
    ]),
    el('label', {class: 'muted', style: 'display:block;margin-top:8px'}, [ignoreCheck, ' 无视 DJ 软件自带音质设置（推荐，统一由桥控制）']),
    el('label', {class: 'muted', style: 'display:block;margin-top:6px'}, [allowLowCheck, ' 允许低于 320k 音源（非会员或曲库仅提供标准音质时兜底）']),
    el('div', {class: 'actions'}, [
      el('button', {type: 'button', class: 'primary', onclick: safeAction(async () => {
        const saved = await api('/panel/v1/audio', {
          method: 'PUT',
          body: {
            quality: qualitySelect.value,
            ignoreClientQuality: ignoreCheck.checked,
            allowLowBitrate: allowLowCheck.checked,
          },
        });
        const label = {lossless: '无损优先（FLAC）', exhigh: '极高（320k）', standard: '标准（128k–192k）'}[saved.quality] || saved.quality;
        setNotice('good', '已保存全局音质：' + label + (saved.ignoreClientQuality ? '（已忽略 DJ 软件自带音质开关）' : '（跟随 DJ 软件请求）') + '，下一首歌生效。');
        await render();
      })}, ['保存音质设置']),
    ]),
  ]);
  const providerLabels = new Map();
  const providerProfiles = new Map();
  for (const item of data.providerOptions || []) {
    if (item && item.id) providerLabels.set(item.id, item.displayName || item.id);
  }
  for (const id of data.providers || []) {
    if (id && !providerLabels.has(id)) providerLabels.set(id, id);
  }
  for (const acc of accounts.accounts || []) {
    if (acc && acc.providerId) {
      if (!providerLabels.has(acc.providerId)) providerLabels.set(acc.providerId, acc.displayName || acc.providerId);
      providerProfiles.set(acc.providerId, Array.isArray(acc.profiles) ? acc.profiles : []);
    }
  }
  const providerOptions = [...providerLabels.entries()].map(([id, displayName]) => ({id, displayName}));
  const fallbackLabels = {one: '在线曲库入口 1', two: '在线曲库入口 2'};
  const view = document.querySelector('#view');
  const normAccountCfg = (cfg) => ({
    libraryProfileIds: Array.isArray(cfg?.libraryProfileIds) ? [...cfg.libraryProfileIds] : [],
    playbackProfileId: cfg?.playbackProfileId || null,
    mergeLabel: cfg?.mergeLabel !== false,
  });
  const cfgKey = (cfg) => JSON.stringify([cfg.libraryProfileIds, cfg.playbackProfileId || null, cfg.mergeLabel !== false]);
  const cards = (data.clients || []).map((client) => {
    const controls = [];
    const dirtyBadge = el('span', {class: 'pill warn-pill', hidden: true}, ['有未保存修改']);
    function updateDirty() {
      const changed = controls.some((item) => (item.select.value || null) !== (item.initial || null)
        || cfgKey(item.accountDraft) !== cfgKey(item.initialAccount));
      dirtyBadge.hidden = !changed;
    }
    const rows = (client.slots || []).map((slot) => {
      const slotTitle = slot.label || fallbackLabels[slot.slot] || slot.slot;
      const initialAccount = normAccountCfg(slot.accountConfig);
      const accountDraft = normAccountCfg(slot.accountConfig);
      const accountPanel = el('div', {class: 'slot-b2b'}, []);
      const summaryPill = el('span', {class: 'pill muted-pill', hidden: true}, []);

      const select = el('select', {
        onchange: () => {
          accountDraft.libraryProfileIds = [];
          accountDraft.playbackProfileId = null;
          accountDraft.mergeLabel = true;
          renderAccountBox();
          updateDirty();
        },
      }, [
        el('option', {value: ''}, ['未连接（保留原服务）']),
        ...providerOptions.map((item) => el('option', {value: item.id}, [item.displayName])),
      ]);
      select.value = slot.providerId || '';

      function renderAccountBox() {
        const providerId = select.value || '';
        const profiles = providerId ? (providerProfiles.get(providerId) || []) : [];
        const byId = new Map(profiles.map((p) => [p.id, p]));
        const libNames = accountDraft.libraryProfileIds.map((id) => byId.get(id)?.label || byId.get(id)?.nick || id);
        const pbName = accountDraft.playbackProfileId ? (byId.get(accountDraft.playbackProfileId)?.label || byId.get(accountDraft.playbackProfileId)?.nick || accountDraft.playbackProfileId) : null;
        if (libNames.length || pbName) {
          const parts = [];
          if (libNames.length > 1) parts.push('B2B 合并 ' + libNames.length + ' 个歌库');
          else if (libNames.length === 1) parts.push('歌库：' + libNames[0]);
          if (pbName) parts.push('VIP 播放：' + pbName);
          summaryPill.textContent = parts.join(' · ');
          summaryPill.hidden = false;
        } else {
          summaryPill.hidden = true;
        }

        if (!providerId) {
          accountPanel.hidden = true;
          accountPanel.replaceChildren();
          return;
        }
        accountPanel.hidden = false;
        if (!profiles.length) {
          accountPanel.replaceChildren(el('small', {class: 'muted'}, ['在「共享账号」添加 1 个或多个账号后，可在此自由组合曲库归属、B2B 合并歌单与 VIP 播放借权。']));
          return;
        }

        const libChecks = profiles.map((prof) => {
          const checked = accountDraft.libraryProfileIds.includes(prof.id);
          const name = prof.label || prof.nick || prof.uid || prof.id;
          const cb = el('input', {
            type: 'checkbox',
            checked,
            onchange: (ev) => {
              const set = new Set(accountDraft.libraryProfileIds);
              if (ev.target.checked) set.add(prof.id);
              else set.delete(prof.id);
              accountDraft.libraryProfileIds = profiles.map((p) => p.id).filter((id) => set.has(id));
              renderAccountBox();
              updateDirty();
            },
          });
          return el('label', {class: 'b2b-chip' + (checked ? ' checked' : '')}, [
            cb,
            el('span', {}, [name + (prof.signedIn ? '' : '（已失效）')]),
          ]);
        });

        const pbSelect = el('select', {
          onchange: (ev) => {
            accountDraft.playbackProfileId = ev.target.value || null;
            renderAccountBox();
            updateDirty();
          },
        }, [
          el('option', {value: ''}, ['默认（跟随曲库 / 平台当前主号）']),
          ...profiles.map((prof) => el('option', {value: prof.id}, [
            (prof.label || prof.nick || prof.uid || prof.id) + (prof.signedIn ? '' : '（已失效）'),
          ])),
        ]);
        pbSelect.value = accountDraft.playbackProfileId || '';

        const mergeCheck = accountDraft.libraryProfileIds.length > 1
          ? el('label', {class: 'muted b2b-merge'}, [
            el('input', {
              type: 'checkbox',
              checked: accountDraft.mergeLabel !== false,
              onchange: (ev) => { accountDraft.mergeLabel = ev.target.checked; updateDirty(); },
            }),
            ' 合并歌单时在歌单名前标注 [账号名]（推荐，方便区分 B2B 各自歌单）',
          ])
          : null;

        accountPanel.replaceChildren(
          el('div', {class: 'b2b-row'}, [
            el('small', {class: 'muted'}, ['曲库 / 歌单来源（不选=跟随默认；单选=指定账号；多选=B2B 合并歌单）：']),
            el('div', {class: 'b2b-chips'}, libChecks),
          ]),
          el('div', {class: 'b2b-row b2b-inline'}, [
            el('small', {class: 'muted'}, ['VIP 播放权限账号（借权拉取无损/会员音源）：']),
            pbSelect,
          ]),
          ...(mergeCheck ? [mergeCheck] : []),
        );
      }

      renderAccountBox();
      controls.push({slot: slot.slot, title: slotTitle, select, initial: slot.providerId || null, accountDraft, initialAccount});
      return el('div', {class: 'slot-block'}, [
        el('div', {class: 'slot-row'}, [
          el('div', {class: 'slot-info'}, [
            el('div', {class: 'app-main'}, [el('strong', {}, [slotTitle]), summaryPill]),
            slot.detail ? el('small', {class: 'muted'}, [slot.detail]) : null,
          ]),
          el('div', {class: 'slot-ctrl'}, [select]),
        ]),
        accountPanel,
      ]);
    });
    return el('section', {class: 'card'}, [
      el('div', {class: 'card-head'}, [
        el('h2', {}, [client.displayName || client.client]),
        dirtyBadge,
      ]),
      ...rows,
      el('div', {class: 'actions'}, [
        el('button', {type: 'button', class: 'primary', onclick: safeAction(async () => {
          const payload = {};
          const slotAccountsPayload = {};
          const summary = [];
          for (const item of controls) {
            const target = item.select.value || null;
            payload[item.slot] = target;
            slotAccountsPayload[item.slot] = target ? normAccountCfg(item.accountDraft) : null;
            let text = item.title + ' → ' + (target ? (providerLabels.get(target) || target) : '保留原服务');
            if (target && (item.accountDraft.libraryProfileIds.length || item.accountDraft.playbackProfileId)) {
              text += '（自定义账号/VIP 组合）';
            }
            summary.push(text);
          }
          const saved = await api('/panel/v1/clients/' + client.client + '/slots', {
            method: 'PUT',
            body: {slots: payload, slotAccounts: slotAccountsPayload, expectedRevision: data.revision},
          });
          data.revision = saved.revision || data.revision + 1;
          setNotice('good', '已保存 ' + (client.displayName || client.client) + '：' + summary.join('；') + '（已实时生效）');
          await autoStart();
          await render();
        })}, ['保存此软件配置']),
        el('button', {type: 'button', class: 'danger', onclick: safeAction(async () => {
          const payload = {};
          const slotAccountsPayload = {};
          for (const item of controls) { payload[item.slot] = null; slotAccountsPayload[item.slot] = null; }
          const saved = await api('/panel/v1/clients/' + client.client + '/slots', {
            method: 'PUT',
            body: {slots: payload, slotAccounts: slotAccountsPayload, expectedRevision: data.revision},
          });
          data.revision = saved.revision || data.revision + 1;
          setNotice('good', '已断开 ' + (client.displayName || client.client) + ' 的全部槽位（共享账号已保留）。');
          await render();
        })}, ['仅断开此软件']),
      ]),
    ]);
  });
  const banner = noticeBanner();
  const gatewayCard = renderGatewayCard(gw);
  const installedPlugins = Array.isArray(data.installedPlugins) ? data.installedPlugins : [];
  let pluginDirCard = null;
  if (data.pluginsDir) {
    const fileInput = el('input', {type: 'file', accept: '.js,text/javascript,application/javascript', multiple: true, hidden: true});
    const dropStatus = el('small', {class: 'muted'}, ['支持拖拽一个或多个 .js 插件文件（任意文件名均可，按内部标识自动安装/覆盖替换）']);

    async function uploadFiles(fileList) {
      const files = [...(fileList || [])];
      if (!files.length) return;
      const payloads = [];
      for (const f of files) {
        if (!/\.js$/i.test(f.name || '')) throw new Error('仅支持明文 .js 插件文件：' + (f.name || '未知文件'));
        if (f.size > 512 * 1024) throw new Error('插件文件超过 512 KiB 上限：' + f.name);
        const content = await f.text();
        payloads.push({fileName: f.name, content});
      }
      dropStatus.textContent = '正在校验并安装 ' + payloads.length + ' 个插件…';
      const res = await api('/panel/v1/plugins/install', {method: 'POST', body: {files: payloads}});
      const items = res.installed || [];
      const summary = items.map((i) => (i.displayName || i.id) + '（' + (i.unchanged ? '内容相同，已跳过' : i.replaced ? '已更新替换' : '已安装') + ' → ' + i.fileName + '）').join('、');
      const needRestart = items.some((i) => i.needsGatewayRestart);
      const reloaded = items.some((i) => i.gatewayReloaded);
      setNotice(
        needRestart ? 'warn' : 'good',
        summary + (reloaded ? '，替换网关已自动热重载生效！' : needRestart ? '。请点击下方「停止并重启替换网关」让 443 网关加载新版本。' : '。'),
      );
      await autoStart();
      await render();
    }

    fileInput.onchange = safeAction(async () => {
      const list = fileInput.files;
      try { await uploadFiles(list); }
      finally { fileInput.value = ''; }
    });

    const dropZone = el('div', {class: 'drop-zone', role: 'button', tabindex: '0'}, [
      el('strong', {}, ['拖拽插件文件（*.js）到这里，或点击选择文件']),
      dropStatus,
    ]);
    dropZone.onclick = () => fileInput.click();
    dropZone.onkeydown = (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); fileInput.click(); } };
    dropZone.ondragenter = (ev) => { ev.preventDefault(); dropZone.classList.add('drag-over'); };
    dropZone.ondragover = (ev) => { ev.preventDefault(); if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy'; dropZone.classList.add('drag-over'); };
    dropZone.ondragleave = (ev) => { if (!dropZone.contains(ev.relatedTarget)) dropZone.classList.remove('drag-over'); };
    dropZone.ondrop = (ev) => {
      ev.preventDefault();
      dropZone.classList.remove('drag-over');
      safeAction(async () => { await uploadFiles(ev.dataTransfer?.files); })();
    };

    const pluginPills = installedPlugins.length
      ? el('div', {class: 'b2b-chips'}, installedPlugins.map((p) => el('span', {class: 'pill live'}, [
        (p.displayName && p.displayName !== p.id ? p.displayName + ' · ' : '') + p.fileName + '（' + Math.max(1, Math.round((p.size || 0) / 1024)) + ' KB）',
      ])))
      : null;

    pluginDirCard = el('section', {class: 'card'}, [
      el('div', {class: 'card-head'}, [
        el('div', {class: 'slot-info'}, [
          el('h2', {}, ['曲库插件管理']),
          el('small', {class: 'muted'}, [
            providerOptions.length
              ? '已识别 ' + providerOptions.length + ' 个曲库插件。目录：' + data.pluginsDir
              : '尚未放入曲库插件。拖入单文件插件（*.js）或放入目录：' + data.pluginsDir,
          ]),
        ]),
        el('span', {class: 'pill ' + (providerOptions.length ? 'live' : 'warn-pill')}, [providerOptions.length ? '已就绪' : '待放入插件']),
      ]),
      ...(pluginPills ? [pluginPills] : []),
      dropZone,
      fileInput,
      el('div', {class: 'actions'}, [
        el('button', {type: 'button', onclick: safeAction(async () => {
          await api('/panel/v1/plugins/open-dir', {method: 'POST', body: {}});
          setNotice('good', '已打开插件目录：' + data.pluginsDir);
          render();
        })}, ['打开插件目录']),
        el('button', {type: 'button', onclick: safeAction(async () => {
          setNotice('good', '已重新扫描插件目录。');
          await render();
        })}, ['刷新插件列表']),
      ]),
    ]);
  }
  view.replaceChildren(
    ...(banner ? [banner] : []),
    ...(pluginDirCard ? [pluginDirCard] : []),
    ...(gatewayCard ? [gatewayCard] : []),
    audioCard,
    ...(cards.length ? cards : [el('section', {class: 'card'}, [
      el('p', {class: 'muted'}, ['当前未发现可配置的 DJ 软件，请先在初始化向导里扫描并勾选你的软件。']),
      el('div', {class: 'actions'}, [
        el('button', {type: 'button', class: 'primary', onclick: () => { state.tab = 'wizard'; render(); }}, ['前往初始化向导']),
      ]),
    ])]),
  );
}

function formatTime(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleTimeString('zh-CN', {hour12: false}); }
  catch { return ''; }
}

function profileStatusMeta(profile) {
  if (!profile.signedIn || profile.status === 'expired' || profile.status === 'invalidated') {
    return {tone: 'bad-pill', text: profile.status === 'invalidated' ? '已退出' : 'Cookie 已失效'};
  }
  if (profile.status === 'refreshed') return {tone: 'live', text: '已自动刷新'};
  if (profile.status === 'unknown') return {tone: 'warn-pill', text: '待确认'};
  return {tone: 'live', text: 'Cookie 有效'};
}

async function renderAccounts() {
  const data = await api('/panel/v1/accounts');
  const view = document.querySelector('#view');
  const banner = noticeBanner();
  const lastVerifyText = data.lastVerify && data.lastVerify.at
    ? '上次校验时间：' + formatTime(data.lastVerify.at)
    : '启动时会自动校验并尝试刷新失效的 Cookie。';

  const toolbar = el('section', {class: 'card'}, [
    el('div', {class: 'card-head'}, [
      el('div', {class: 'slot-info'}, [
        el('h2', {}, ['共享账号与 Cookie 校验']),
        el('small', {class: 'muted'}, [lastVerifyText]),
      ]),
      el('button', {type: 'button', class: 'primary', onclick: safeAction(async () => {
        const res = await api('/panel/v1/accounts/verify', {method: 'POST', body: {}});
        const list = res.results || [];
        const refreshed = list.filter((item) => item.status === 'refreshed').length;
        const expired = list.filter((item) => item.status === 'expired').length;
        const valid = list.filter((item) => item.status === 'valid').length;
        const tone = expired ? 'warn' : 'good';
        const parts = ['有效 ' + valid + ' 个'];
        if (refreshed) parts.push('已自动刷新 ' + refreshed + ' 个');
        if (expired) parts.push('已失效需重新提取 ' + expired + ' 个');
        setNotice(tone, '全部账号 Cookie 校验完成：' + parts.join('，') + '。');
        await autoStart();
        await render();
      })}, ['一键校验并刷新全部 Cookie']),
    ]),
  ]);

  const cards = (data.accounts || []).map((account) => {
    const profiles = Array.isArray(account.profiles) ? account.profiles : [];
    const loginMethods = Array.isArray(account.loginMethods) ? account.loginMethods : [];
    const formBox = el('div', {class: 'profile-form', hidden: true}, []);
    let editingProfileId = null;

    function stopActiveQr() {
      if (typeof state.qrCleanup === 'function') {
        const fn = state.qrCleanup;
        state.qrCleanup = null;
        fn();
      }
    }

    function openQrLogin(initialMethod) {
      stopActiveQr();
      const methods = loginMethods.length ? loginMethods : [{id: 'qr', label: '扫码登录'}];
      let currentMethod = initialMethod || methods[0].id;
      let sessionId = null;
      let pollTimer = null;
      let closed = false;

      const labelInput = el('input', {
        type: 'text',
        class: 'text-input',
        placeholder: '账号备注（可选，例如：主号 / 朋友 B2B 号）',
      });
      const activateCheck = el('input', {type: 'checkbox', checked: true});
      const qrImg = el('img', {alt: '扫码登录二维码', hidden: true});
      const qrPlaceholder = el('small', {class: 'muted'}, ['正在获取二维码…']);
      const statusBadge = el('span', {class: 'pill warn-pill'}, ['准备中']);
      const statusTextEl = el('p', {class: 'muted'}, ['正在连接上游获取二维码，请稍候…']);

      function cancelRemote() {
        clearInterval(pollTimer);
        pollTimer = null;
        if (sessionId) {
          const id = sessionId;
          sessionId = null;
          api('/panel/v1/accounts/' + account.providerId + '/login/' + encodeURIComponent(id), {method: 'DELETE'}).catch(() => {});
        }
      }

      const cleanup = () => { closed = true; cancelRemote(); };
      state.qrCleanup = cleanup;

      async function begin(methodId) {
        cancelRemote();
        currentMethod = methodId;
        qrImg.hidden = true;
        qrPlaceholder.hidden = false;
        qrPlaceholder.textContent = '正在获取二维码…';
        statusBadge.className = 'pill warn-pill';
        statusBadge.textContent = '获取中';
        statusTextEl.textContent = '正在请求最新二维码…';
        for (const btn of methodBtns) btn.setAttribute('aria-pressed', btn.dataset.method === currentMethod ? 'true' : 'false');
        try {
          const started = await api('/panel/v1/accounts/' + account.providerId + '/login', {
            method: 'POST',
            body: {method: currentMethod, label: labelInput.value.trim(), activate: activateCheck.checked},
          });
          if (closed) {
            api('/panel/v1/accounts/' + account.providerId + '/login/' + encodeURIComponent(started.sessionId), {method: 'DELETE'}).catch(() => {});
            return;
          }
          sessionId = started.sessionId;
          if (started.qrimg) {
            qrImg.src = started.qrimg;
            qrImg.hidden = false;
            qrPlaceholder.hidden = true;
          }
          statusBadge.className = 'pill warn-pill';
          statusBadge.textContent = '等待扫码';
          statusTextEl.textContent = started.message || '请使用手机扫描二维码';
          pollTimer = setInterval(async () => {
            if (closed || !sessionId) return;
            try {
              const s = await api('/panel/v1/accounts/' + account.providerId + '/login/' + encodeURIComponent(sessionId));
              if (closed) return;
              if (s.qrimg && qrImg.src !== s.qrimg) {
                qrImg.src = s.qrimg;
                qrImg.hidden = false;
                qrPlaceholder.hidden = true;
              }
              if (s.status === 'scanned') {
                statusBadge.className = 'pill live';
                statusBadge.textContent = '已扫码';
                statusTextEl.textContent = s.message || '已扫码，请在手机上确认登录';
              } else if (s.status === 'authorized') {
                clearInterval(pollTimer);
                pollTimer = null;
                sessionId = null;
                const who = (s.profile && (s.profile.nick || s.profile.label)) || '新账号';
                setNotice('good', (account.displayName || account.providerId) + ' 扫码登录成功：' + who + '（已保存至本机）！');
                await autoStart();
                await render();
              } else if (s.status === 'expired' || s.status === 'cancelled' || s.status === 'error') {
                clearInterval(pollTimer);
                pollTimer = null;
                sessionId = null;
                statusBadge.className = 'pill bad-pill';
                statusBadge.textContent = s.status === 'expired' ? '已过期' : s.status === 'cancelled' ? '已取消' : '失败';
                statusTextEl.textContent = s.message || '扫码登录未完成，请点击刷新重试';
              } else if (s.message) {
                statusTextEl.textContent = s.message;
              }
            } catch (err) {
              if (closed) return;
              clearInterval(pollTimer);
              pollTimer = null;
              sessionId = null;
              statusBadge.className = 'pill bad-pill';
              statusBadge.textContent = '已结束';
              statusTextEl.textContent = (err && err.message) || '会话已结束，请点击刷新重试';
            }
          }, 1000);
        } catch (err) {
          statusBadge.className = 'pill bad-pill';
          statusBadge.textContent = '获取失败';
          qrPlaceholder.textContent = '二维码获取失败';
          statusTextEl.textContent = (err && err.message) || '获取二维码失败，请稍后重试或改用 Cookie 导入';
        }
      }

      const methodBtns = methods.map((m) => el('button', {
        type: 'button',
        'data-method': m.id,
        'aria-pressed': m.id === currentMethod ? 'true' : 'false',
        onclick: () => begin(m.id),
      }, [m.label]));

      formBox.replaceChildren(
        el('div', {class: 'card-head'}, [
          el('strong', {}, [(account.displayName || account.providerId) + ' 扫码登录']),
          statusBadge,
        ]),
        methods.length > 1 ? el('div', {class: 'actions'}, methodBtns) : null,
        el('div', {class: 'qr-box'}, [
          el('div', {class: 'qr-frame'}, [qrPlaceholder, qrImg]),
          el('div', {class: 'qr-side'}, [
            statusTextEl,
            labelInput,
            el('label', {class: 'muted'}, [activateCheck, '保存后立即设为当前使用账号']),
            el('div', {class: 'actions'}, [
              el('button', {type: 'button', onclick: () => begin(currentMethod)}, ['刷新二维码']),
              el('button', {type: 'button', onclick: () => { stopActiveQr(); formBox.hidden = true; }}, ['取消']),
            ]),
          ]),
        ]),
      );
      formBox.hidden = false;
      begin(currentMethod);
    }

    function openForm(targetProfile) {
      stopActiveQr();
      editingProfileId = targetProfile ? targetProfile.id : null;
      const labelInput = el('input', {
        type: 'text',
        class: 'text-input',
        placeholder: '账号备注（可选，例如：主号 / 小号 / 演出号）',
        value: targetProfile ? (targetProfile.label || '') : '',
      });
      const cookieInput = el('textarea', {
        class: 'cookie-input',
        rows: 3,
        placeholder: '粘贴从浏览器复制的整段 Cookie（提交时自动校验并读取昵称）',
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
          el('button', {type: 'button', class: 'primary', onclick: safeAction(async () => {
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
            setNotice('good', (account.displayName || account.providerId) + ' · ' + name + ' 已通过校验并保存！');
            await autoStart();
            await render();
          })}, ['校验并保存']),
          el('button', {type: 'button', onclick: () => { formBox.hidden = true; }}, ['取消']),
        ]),
      );
      formBox.hidden = false;
    }

    const profileRows = profiles.length
      ? profiles.map((profile) => {
        const badge = profileStatusMeta(profile);
        const subParts = [];
        if (profile.uid) subParts.push('UID ' + profile.uid);
        if (profile.verifiedAt) subParts.push('校验于 ' + formatTime(profile.verifiedAt));
        if (profile.refreshedAt) subParts.push('刷新于 ' + formatTime(profile.refreshedAt));
        if (profile.lastCheckReason) subParts.push(profile.lastCheckReason);
        return el('div', {class: 'slot-row' + (profile.active ? ' active-profile' : '')}, [
          el('div', {class: 'slot-info'}, [
            el('div', {class: 'app-main'}, [
              el('strong', {}, [profile.label || profile.nick || '默认账号']),
              profile.nick && profile.nick !== profile.label ? el('span', {class: 'pill muted-pill'}, [profile.nick]) : null,
              profile.active ? el('span', {class: 'pill live'}, ['当前使用']) : null,
              el('span', {class: 'pill ' + badge.tone}, [badge.text]),
            ]),
            subParts.length ? el('small', {class: 'muted'}, [subParts.join(' · ')]) : null,
          ]),
          el('div', {class: 'actions'}, [
            !profile.active ? el('button', {type: 'button', class: 'primary', onclick: safeAction(async () => {
              await api('/panel/v1/accounts/' + account.providerId + '/active', {
                method: 'PUT',
                body: {profileId: profile.id},
              });
              setNotice('good', '已将 ' + (account.displayName || account.providerId) + ' 切换为：' + (profile.label || profile.nick || profile.id));
              await autoStart();
              await render();
            })}, ['设为当前']) : null,
            el('button', {type: 'button', onclick: () => openForm(profile)}, ['更新 Cookie']),
            el('button', {type: 'button', class: 'danger', onclick: safeAction(async () => {
              if (!window.confirm('确定删除已保存的账号「' + (profile.label || profile.id) + '」？')) return;
              await api('/panel/v1/accounts/' + account.providerId + '/profiles/' + encodeURIComponent(profile.id), {
                method: 'DELETE',
              });
              setNotice('good', '已删除账号：' + (profile.label || profile.id));
              await render();
            })}, ['删除']),
          ]),
        ]);
      })
      : [el('p', {class: 'muted'}, [
        loginMethods.length
          ? '尚未保存任何账号，点击上方扫码按钮直接登录，或点「+ Cookie 导入」。'
          : '尚未保存任何账号，点击上方「+ Cookie 导入」粘贴 Cookie 即可接入。',
      ])];

    return el('section', {class: 'card'}, [
      el('div', {class: 'card-head'}, [
        el('div', {class: 'slot-info'}, [
          el('h2', {}, [account.displayName || account.providerId]),
          el('small', {class: 'muted'}, [
            '当前状态：' + (account.signedIn ? '已登录' : '未登录')
            + ' · 关联软件：' + ((account.clients || []).join('、') || '尚未绑定槽位')
            + ' · 已存账号：' + profiles.length + ' 个',
          ]),
        ]),
        el('div', {class: 'actions'}, [
          ...loginMethods.map((m) => el('button', {type: 'button', class: 'primary', onclick: () => openQrLogin(m.id)}, [m.label])),
          el('button', {type: 'button', class: loginMethods.length ? '' : 'primary', onclick: () => openForm(null)}, ['+ Cookie 导入']),
          el('button', {type: 'button', onclick: safeAction(async () => {
            const res = await api('/panel/v1/accounts/' + account.providerId + '/verify', {method: 'POST', body: {}});
            const list = res.results || [];
            const expired = list.filter((item) => item.status === 'expired').length;
            const refreshed = list.filter((item) => item.status === 'refreshed').length;
            setNotice(expired ? 'warn' : 'good', (account.displayName || account.providerId) + ' 校验完成：'
              + (refreshed ? '自动刷新 ' + refreshed + ' 个，' : '')
              + (expired ? '有 ' + expired + ' 个已失效需更新 Cookie。' : '全部有效！'));
            await autoStart();
            await render();
          })}, ['校验 / 刷新']),
        ]),
      ]),
      ...profileRows,
      formBox,
      account.signedIn ? el('div', {class: 'actions'}, [
        el('button', {type: 'button', class: 'danger', onclick: safeAction(async () => {
          const names = (account.clients || []).join('、') || '当前没有关联软件';
          if (!window.confirm('退出后这些软件都会失去当前激活账号（其他备用账号仍保留）：' + names)) return;
          await api('/panel/v1/accounts/' + account.providerId + '/logout', {method: 'POST', body: {}});
          setNotice('good', '已退出 ' + (account.displayName || account.providerId) + ' 当前激活账号。');
          await render();
        })}, ['退出当前激活账号']),
      ]) : null,
    ]);
  });

  view.replaceChildren(
    ...(banner ? [banner] : []),
    toolbar,
    ...(cards.length ? cards : [el('section', {class: 'card'}, [el('p', {}, ['还没有共享账号。'])])]),
  );
}

async function renderHealth() {
  const [health, cache, gw] = await Promise.all([
    api('/panel/v1/health/run', {method: 'POST', body: {}}),
    api('/panel/v1/cache'),
    api('/panel/v1/gateway'),
  ]);
  const view = document.querySelector('#view');
  const gatewayCard = renderGatewayCard(gw);
  view.replaceChildren(
    ...(gatewayCard ? [gatewayCard] : []),
    el('section', {class: 'card'}, [
      el('h2', {}, ['自检']),
      noticeBanner(),
      ...(health.checks || []).map((check) => field(
        CHECK_LABELS[check.id] || check.id,
        statusText(check.status) + (check.reason ? '（' + check.reason + '）' : (check.authorizationError ? '（' + check.authorizationError + '）' : '')),
      )),
      el('h2', {}, ['缓存']),
      field('音频', cache.audioEntries + ' 个 / ' + cache.audioBytes + ' 字节'),
      field('目录', cache.catalogEntries + ' 个 / ' + cache.catalogBytes + ' 字节'),
      el('div', {class: 'actions'}, ['audio', 'catalog', 'all'].map((scope) => el('button', {
        type: 'button',
        onclick: safeAction(async () => {
          const cleared = await api('/panel/v1/cache/clear', {method: 'POST', body: {scope}});
          setNotice('good', '已清理 ' + cleared.removedEntries + ' 项，保留正在播放的 ' + cleared.skippedActive + ' 项');
          render();
        }),
      }, [scope === 'all' ? '清理全部缓存' : '清理' + scope]))),
    ]),
  );
}

async function renderMaintain() {
  const view = document.querySelector('#view');
  view.replaceChildren(el('section', {class: 'card'}, [
    el('h2', {}, ['诊断与退出恢复']),
    el('div', {class: 'actions'}, [
      el('button', {type: 'button', onclick: async () => {
        const pack = await api('/panel/v1/diagnostics/export', {method: 'POST', body: {}});
        const blob = new Blob([JSON.stringify(pack, null, 2)], {type: 'application/json'});
        const link = el('a', {href: URL.createObjectURL(blob), download: 'diagnostic.json'}, ['下载诊断包']);
        view.append(link);
        link.click();
      }}, ['导出脱敏诊断包']),
      el('button', {type: 'button', class: 'danger', onclick: async () => {
        if (!window.confirm('将还原本产品改过的系统设置，并退出控制面板。')) return;
        await api('/panel/v1/recovery/restore', {method: 'POST', body: {}});
      }}, ['还原系统设置并退出']),
      el('button', {type: 'button', class: 'danger', onclick: async () => {
        if (!window.confirm('将卸载本产品安装的根证书和 VirtualDJ 插件，并恢复系统设置。此操作可重复执行。')) return;
        await api('/panel/v1/maintenance/uninstall', {method: 'POST', body: {removeUserData: false}});
      }}, ['彻底卸载并恢复']),
    ]),
    el('pre', {class: 'log', id: 'log'}, [state.log || '等待诊断事件']),
  ]));
}

async function render() {
  if (typeof state.qrCleanup === 'function') {
    const fn = state.qrCleanup;
    state.qrCleanup = null;
    fn();
  }
  renderTabs();
  const view = document.querySelector('#view');
  view.replaceChildren(el('p', {}, ['正在读取本机状态…']));
  try {
    if (state.tab === 'wizard') await renderWizard();
    else if (state.tab === 'slots') await renderSlots();
    else if (state.tab === 'accounts') await renderAccounts();
    else if (state.tab === 'health') await renderHealth();
    else await renderMaintain();
  } catch (error) {
    view.replaceChildren(el('section', {class: 'card'}, [el('p', {class: 'bad'}, [error.message])]));
  }
}

async function main() {
  const boot = await api('/panel/v1/bootstrap');
  state.csrf = boot.csrfToken;
  state.platform = (boot.environment && boot.environment.platform) || '';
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
  await render();
}

main().catch((error) => {
  document.querySelector('#view').replaceChildren(el('section', {class: 'card'}, [
    el('p', {class: 'bad'}, [error.message || '面板没有打开']),
  ]));
});
