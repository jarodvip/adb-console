'use strict';

(function () {
  const $ = (sel) => document.querySelector(sel);

  /* ========================= 工具函数 ========================= */

  const clampN = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function fmtBytes(n) {
    if (n == null || Number.isNaN(n)) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
  }

  const fmtRate = (n) => (n == null ? '—' : `${fmtBytes(n)}/s`);

  function fmtUptime(sec) {
    if (sec == null) return '—';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}天 ${h}时`;
    if (h > 0) return `${h}时 ${m}分`;
    return `${Math.max(1, Math.floor(sec / 60))}分`;
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  function rgba(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
  }

  /** localStorage 在隐私模式 / 禁用第三方存储时会直接抛异常 */
  function lsGet(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function lsSet(key, value) {
    try {
      if (value == null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      /* 忽略 */
    }
  }

  const isImage = (name) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);
  const isTextish = (name) => /\.(txt|log|json|xml|ini|conf|cfg|md|csv|sh|properties|js|css|html|htm|yml|yaml)$/i.test(name) || /^(build\.prop|.*\.rc)$/i.test(name);

  /* ---------------- 访问令牌与只读模式 ---------------- */

  const TOKEN_KEY = 'adbmon.token';
  let authToken = (() => {
    try {
      return localStorage.getItem(TOKEN_KEY) || '';
    } catch {
      return '';
    }
  })();
  let wsPaused = false;
  let unauthorizedShown = false;

  const readonly = () => Boolean(S.security && S.security.readonly);

  /** 只读模式：所有写操作在本地先拦下（服务端同样会 403，这里给即时反馈） */
  function ensureWritable() {
    if (!readonly()) return true;
    toast('只读模式（ADBMON_READONLY=1）：该操作不可用');
    return false;
  }

  function authHeaders(extra) {
    const headers = { ...(extra || {}) };
    if (authToken) headers.authorization = `Bearer ${authToken}`;
    return headers;
  }

  /** 给直链（下载 / img.src）拼 token，兜底 cookie 失效的情况 */
  function withToken(url) {
    if (!authToken) return url;
    return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(authToken)}`;
  }

  function setToken(value) {
    authToken = value || '';
    try {
      if (authToken) localStorage.setItem(TOKEN_KEY, authToken);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {
      /* 忽略隐私模式下的存储失败 */
    }
  }

  function handleUnauthorized() {
    if (unauthorizedShown) return;
    unauthorizedShown = true;
    wsPaused = true;
    try {
      S.ws && S.ws.close();
    } catch {
      /* 忽略 */
    }
    showTokenModal(authToken ? '令牌无效或已失效，请重新输入。' : '');
  }

  /** 统一带鉴权头的 fetch；401 时暂停 WS 并弹令牌框 */
  async function apiFetch(url, opts = {}) {
    const res = await fetch(url, { ...opts, headers: authHeaders(opts.headers) });
    if (res.status === 401) handleUnauthorized();
    return res;
  }

  async function getJSON(url) {
    const res = await apiFetch(url);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.message || `HTTP ${res.status}`);
    return data;
  }

  async function sendJSON(method, url, body) {
    if (!ensureWritable()) throw new Error('只读模式：该操作不可用');
    const res = await apiFetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.message || `HTTP ${res.status}`);
    return data;
  }

  const postJSON = (url, body) => sendJSON('POST', url, body);
  const putJSON = (url, body) => sendJSON('PUT', url, body);

  /** POST 并把响应体作为 Blob 返回（zip 打包下载用） */
  async function postBlob(url, body) {
    if (!ensureWritable()) throw new Error('只读模式：该操作不可用');
    const res = await apiFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.message || `HTTP ${res.status}`);
    }
    return res.blob();
  }

  function showTokenModal(message) {
    const modal = $('#tokenModal');
    modal.classList.remove('hidden');
    $('#tokenMsg').textContent = message || '';
    $('#tokenInput').value = authToken;
    setTimeout(() => $('#tokenInput').focus(), 50);
  }

  async function submitToken(ev) {
    if (ev) ev.preventDefault();
    const value = $('#tokenInput').value.trim();
    if (!value) {
      $('#tokenMsg').textContent = '请输入访问令牌（服务端启动时设置的 ADBMON_TOKEN）';
      return;
    }
    let r;
    try {
      r = await fetch('/api/devices', { headers: { authorization: `Bearer ${value}` } });
    } catch {
      $('#tokenMsg').textContent = '网络错误，请稍后重试';
      return;
    }
    if (!r.ok) {
      $('#tokenMsg').textContent = r.status === 401 ? '令牌不正确' : `验证失败：HTTP ${r.status}`;
      return;
    }
    setToken(value);
    location.reload();
  }

  function applySecurity() {
    const ro = readonly();
    document.body.classList.toggle('readonly', ro);
    const badge = $('#secBadge');
    const label = [S.security.auth ? '令牌鉴权' : '', ro ? '只读模式' : ''].filter(Boolean).join(' · ');
    badge.textContent = label;
    badge.classList.toggle('hidden', !label);
    badge.classList.toggle('warn', ro);
  }

  /* ---------------- 主题（深/浅色，CSS 变量驱动） ---------------- */

  const THEME_KEY = 'adbmon.theme';
  const THEME_ICON = { auto: '🌓', dark: '🌙', light: '☀️' };
  const THEME_NAME = { auto: '跟随系统', dark: '深色', light: '浅色' };
  const THEME_META = { dark: '#0b1220', light: '#eef2f8' };

  function cssVar(name, fallback) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name);
    return (v || '').trim() || fallback;
  }

  function themeMode() {
    try {
      return localStorage.getItem(THEME_KEY) || 'auto';
    } catch {
      return 'auto';
    }
  }

  const resolvedTheme = () => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

  function redrawForTheme() {
    redrawCharts();
    if (wallVisible()) renderWall(S.snap);
  }

  function applyTheme(mode, opts = {}) {
    if (!['auto', 'dark', 'light'].includes(mode)) mode = 'auto';
    try {
      localStorage.setItem(THEME_KEY, mode);
    } catch {
      /* 忽略隐私模式下的存储失败 */
    }
    const mq = window.matchMedia ? matchMedia('(prefers-color-scheme: light)') : null;
    const theme = mode === 'auto' ? (mq && mq.matches ? 'light' : 'dark') : mode;
    const prev = resolvedTheme();
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.themeMode = mode;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEME_META[theme]);
    const btn = $('#themeBtn');
    if (btn) {
      btn.textContent = THEME_ICON[mode];
      btn.title = `主题：${THEME_NAME[mode]}${mode === 'auto' ? `（当前${THEME_NAME[theme]}）` : ''}（点击切换）`;
    }
    if (prev !== theme) redrawForTheme();
    if (!opts.silent) toast(`主题：${THEME_NAME[mode]}${mode === 'auto' ? `（跟随系统 → ${THEME_NAME[theme]}）` : ''}`);
  }

  /* ========================= 状态 ========================= */

  const S = {
    snap: null,
    selected: lsGet('adbmon.serial') || null,
    tab: 'overview',
    history: new Map(), // serial -> { cpu: [], mem: [], rx: [], tx: [] }
    sidebarEls: new Map(),
    wall: { active: false, tiles: new Map(), seen: new Map(), sort: lsGet('adbmon.wallsort') || 'cpu' },
    apps: { serial: null, list: [], query: '', mode: 'user', openDetail: null, sortDir: 1 },
    fs: { serial: null, path: '/sdcard', entries: [], parent: null, name: null, sort: { key: 'name', dir: 1 }, selected: new Set(), edit: null },
    logs: { serial: null, paused: false, minWeight: 2, keyword: '', lines: [], rerenderTimer: null },
    shot: { serial: null, timer: null, interval: 2000, lastUrl: null, seq: 0, view: { scale: 1, x: 0, y: 0 } },
    add: { open: false, mode: 'usb', pending: null, pendingTimer: null, hosts: [] },
    procs: [],
    procTotal: null,
    procSort: { key: 'cpu', dir: -1 },
    pendingTab: null,
    alertsMuted: new Map(),
    alertNotified: new Map(),
    security: { auth: false, readonly: false },
  };

  const HIST_MAX = 90;
  const RECENT_KEY = 'adbmon.recentHosts';
  const ALERT_MUTE_KEY = 'adbmon.alertMuted';

  function loadAlertMutes() {
    const map = new Map();
    try {
      const raw = JSON.parse(localStorage.getItem(ALERT_MUTE_KEY) || '{}');
      const now = Date.now();
      for (const [key, until] of Object.entries(raw || {})) {
        if (typeof until === 'number' && until > now) map.set(key, until);
      }
    } catch {
      /* 忽略损坏的本地数据 */
    }
    return map;
  }

  function saveAlertMutes() {
    const obj = {};
    const now = Date.now();
    for (const [key, until] of S.alertsMuted) if (until > now) obj[key] = until;
    try {
      localStorage.setItem(ALERT_MUTE_KEY, JSON.stringify(obj));
    } catch {
      /* 忽略 */
    }
  }

  function loadRecentHosts() {
    try {
      const arr = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter((h) => typeof h === 'string').slice(0, 5) : [];
    } catch {
      return [];
    }
  }

  function saveRecentHost(host) {
    if (!host) return;
    S.add.hosts = [host, ...S.add.hosts.filter((h) => h !== host)].slice(0, 5);
    lsSet(RECENT_KEY, JSON.stringify(S.add.hosts));
    renderRecentHosts();
  }

  function historyOf(serial) {
    let h = S.history.get(serial);
    if (!h) {
      h = { cpu: [], mem: [], rx: [], tx: [] };
      S.history.set(serial, h);
    }
    return h;
  }

  function selectedDev() {
    if (!S.snap || !S.selected) return null;
    return (S.snap.devices || []).find((d) => d.serial === S.selected) || null;
  }

  /* ========================= WebSocket ========================= */

  function setConn(ok, text) {
    const el = $('#conn');
    el.className = `conn ${ok ? 'on' : 'off'}`;
    el.textContent = text || (ok ? '已连接' : '已断开');
  }

  let wsRetry = 0;
  let wsEverOpen = false;

  function connectWS() {
    if (wsPaused) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    // 握手需要 ?token=（鉴权开启时）；cookie 里的令牌服务端同样认
    const q = authToken ? `?token=${encodeURIComponent(authToken)}` : '';
    const ws = new WebSocket(`${proto}://${location.host}/ws${q}`);
    S.ws = ws;

    ws.onopen = () => {
      const reconnected = wsEverOpen;
      wsEverOpen = true;
      wsRetry = 0;
      setConn(true);
      // 断线重连后恢复 logcat 订阅，否则页面会误显示“实时输出中”
      if (reconnected && S.tab === 'logs' && S.logs.serial) {
        sendWS({ type: 'logcat:start', serial: S.logs.serial });
      }
      // 断线期间设备上的应用/文件可能已变化，回到对应标签时静默刷新一次
      if (reconnected && S.tab === 'apps') ensureApps();
      if (reconnected && S.tab === 'files') ensureFiles();
    };
    ws.onclose = () => {
      if (wsPaused) return; // 等待输入令牌，先别整轮重连
      const delay = Math.min(30000, 1000 * 2 ** wsRetry++);
      setConn(false, `已断开，${Math.round(delay / 1000)}s 后重连…`);
      setTimeout(connectWS, delay);
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* 忽略 */
      }
    };
    ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      handleMessage(msg);
    };
  }

  function sendWS(obj) {
    if (S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send(JSON.stringify(obj));
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'snapshot':
        onSnapshot(msg);
        break;
      case 'logcat:backlog':
        // 重连后会重新收到 backlog：整段替换，避免与本地已有行重复
        if (msg.serial === S.logs.serial) lcBacklog(msg.lines || []);
        break;
      case 'logcat:lines':
        if (msg.serial === S.logs.serial) lcAppend(msg.lines || []);
        break;
      case 'logcat:status':
        if (msg.serial !== S.logs.serial) break;
        $('#lcHint').textContent = msg.running ? '实时输出中' : msg.error ? `日志流中断：${msg.error}` : '日志流已结束';
        break;
      case 'recover':
        // 服务端发现 adb 通道卡死并自动重启/重连，给个轻提示
        toast(msg.message || '检测到连接中断，已自动恢复');
        break;
      default:
        break;
    }
  }

  /* ========================= 快照分发 ========================= */

  function onSnapshot(snap) {
    S.snap = snap;
    $('#devCount').textContent = `${snap.devices.length} 台设备`;
    $('#adbPath').textContent = snap.adbPath || 'adb';

    const errEl = $('#adbErr');
    if (snap.adbError) {
      errEl.textContent = `adb: ${snap.adbError}`;
      errEl.title = snap.adbError;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
    }

    for (const dev of snap.devices) {
      if (dev.state === 'device') S.wall.seen.set(dev.serial, Date.now());
      const m = dev.metrics || {};
      if (m.cpu != null) pushHist(dev.serial, 'cpu', clampN(m.cpu, 0, 100));
      if (m.mem) pushHist(dev.serial, 'mem', clampN(m.mem.percent, 0, 100));
      if (m.rxRate != null) pushHist(dev.serial, 'rx', Math.max(0, m.rxRate));
      if (m.txRate != null) pushHist(dev.serial, 'tx', Math.max(0, m.txRate));
    }

    ensureSelection(snap);
    renderSidebar(snap);
    renderAlerts(snap);
    if (S.add.open) renderAddDevices(snap);
    checkPendingConnect(snap);

    // 截图自动刷新：设备离线时停掉，避免无意义的请求；重连后手动开启
    if (S.shot.serial && !$('#shotModal').classList.contains('hidden')) {
      const shotDev = snap.devices.find((d) => d.serial === S.shot.serial);
      if (!shotDev || shotDev.state !== 'device') {
        stopShotAuto();
        $('#shotAuto').checked = false;
      }
    }

    applyViewMode();
    if (wallVisible()) {
      renderWall(snap);
      syncHash();
      return;
    }

    const dev = selectedDev();
    if (!dev) {
      syncHash();
      return;
    }

    renderWorkspaceHead(dev);
    if (S.tab === 'overview') renderOverview(dev);
    if (S.pendingTab) {
      const pending = S.pendingTab;
      S.pendingTab = null;
      if (pending !== S.tab) setTab(pending);
    }
    syncHash();
  }

  function pushHist(serial, key, v) {
    const h = historyOf(serial);
    h[key].push(v);
    if (h[key].length > HIST_MAX) h[key].shift();
  }

  function ensureSelection(snap) {
    const serials = snap.devices.map((d) => d.serial);
    if (S.selected && serials.includes(S.selected)) return;
    const first = snap.devices.find((d) => d.state === 'device') || snap.devices[0];
    S.selected = first ? first.serial : null;
    lsSet('adbmon.serial', S.selected);
  }

  /* ========================= 侧栏 ========================= */

  function renderSidebar(snap) {
    const list = $('#deviceList');
    const seen = new Set();

    for (const dev of snap.devices) {
      seen.add(dev.serial);
      let el = S.sidebarEls.get(dev.serial);
      if (!el) {
        el = document.createElement('div');
        el.className = 'device-item';
        el.innerHTML = `
          <div class="row1">
            <span class="dot"></span>
            <span class="name"></span>
            <button class="icon-btn kick" type="button" title="断开无线连接">✕</button>
          </div>
          <span class="serial"></span>
          <div class="mini"></div>`;
        el.addEventListener('click', () => selectDevice(dev.serial));
        el.querySelector('.kick').addEventListener('click', (e) => {
          e.stopPropagation();
          doDisconnect(dev.serial);
        });
        S.sidebarEls.set(dev.serial, el);
      }
      el.classList.toggle('active', dev.serial === S.selected);
      const dotState = dev.state === 'device' ? (dev.alerts && dev.alerts.length ? 'warn' : 'on') : '';
      el.querySelector('.dot').className = `dot ${dotState}`;
      el.classList.toggle('alerting', Boolean(dev.alerts && dev.alerts.length));
      el.querySelector('.name').textContent = dev.info?.model || dev.serial;
      el.querySelector('.serial').textContent = dev.serial;
      const m = dev.metrics || {};
      el.querySelector('.mini').innerHTML =
        dev.state === 'device'
          ? `<span>CPU <b>${m.cpu != null ? m.cpu.toFixed(0) + '%' : '—'}</b></span><span>内存 <b>${m.mem ? m.mem.percent.toFixed(0) + '%' : '—'}</b></span>`
          : `<span>${stateText(dev.state)}</span>`;
      el.querySelector('.kick').classList.toggle('hidden', !dev.serial.includes(':') || dev.state !== 'device');
      list.appendChild(el);
    }

    for (const [serial, el] of [...S.sidebarEls]) {
      if (!seen.has(serial)) {
        el.remove();
        S.sidebarEls.delete(serial);
      }
    }
  }

  /* ========================= 告警 ========================= */

  /** 顶栏高度会随换行变化，滚动定位统一用 CSS 变量同步 */
  function syncStackVars() {
    const header = document.querySelector('.topbar');
    const bar = $('#alertBar');
    if (!header || !bar) return;
    const top = Math.round(header.offsetHeight);
    const total = top + (bar.classList.contains('hidden') ? 0 : Math.round(bar.offsetHeight));
    const root = document.documentElement;
    root.style.setProperty('--topbar-h', `${top}px`);
    root.style.setProperty('--stack-h', `${total}px`);
  }

  function renderAlerts(snap) {
    const now = Date.now();
    const items = [];
    for (const dev of snap.devices || []) {
      for (const alert of dev.alerts || []) {
        const key = `${dev.serial}:${alert.type}`;
        if ((S.alertsMuted.get(key) || 0) > now) continue;
        items.push({ key, serial: dev.serial, ...alert, level: alert.level || 'warn' });
      }
    }

    $('#alertBar').classList.toggle('hidden', !items.length);
    syncStackVars();
    for (const item of items) notifyAlert(item, now);

    const listEl = $('#alertList');
    const sig = items.map((i) => `${i.key}|${i.message}`).join('\n');
    if (listEl.dataset.sig !== sig) {
      listEl.dataset.sig = sig;
      listEl.textContent = '';
      for (const item of items) {
        const chip = document.createElement('span');
        chip.className = `alert-item ${item.level === 'error' ? 'error' : ''}`;
        chip.textContent = `${item.serial}：${item.message}`;
        chip.title = '点击切换到该设备';
        chip.addEventListener('click', () => selectDevice(item.serial));
        listEl.appendChild(chip);
      }
    }
    updateNotifyBtn();
  }

  function updateNotifyBtn() {
    const show = 'Notification' in window && Notification.permission === 'default';
    $('#notifyBtn').classList.toggle('hidden', !show);
  }

  function notifyAlert(item, now) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const last = S.alertNotified.get(item.key) || 0;
    if (now - last < 10 * 60 * 1000) return; // 同一类告警 10 分钟内只弹一次
    S.alertNotified.set(item.key, now);
    try {
      new Notification('ADB 设备告警', { body: `${item.serial}：${item.message}`, tag: item.key });
    } catch {
      /* 不支持的浏览器环境 */
    }
  }

  function muteCurrentAlerts() {
    if (!S.snap) return;
    const until = Date.now() + 5 * 60 * 1000;
    for (const dev of S.snap.devices || []) {
      for (const alert of dev.alerts || []) S.alertsMuted.set(`${dev.serial}:${alert.type}`, until);
    }
    saveAlertMutes();
    renderAlerts(S.snap);
    toast('5 分钟内不再提醒这些告警');
  }

  function selectDevice(serial) {
    if (S.wall.active) setWall(false);
    if (S.selected === serial) return;
    // 切换设备：截图窗口 / 文本编辑器还开着则直接关闭，避免操作落到别的设备上
    if (!$('#shotModal').classList.contains('hidden')) closeShot();
    if (!$('#fsEditModal').classList.contains('hidden')) closeFsEdit();
    S.selected = serial;
    lsSet('adbmon.serial', serial);
    S.apps = { serial: null, list: [], query: $('#appSearch').value, mode: $('#appFilter').value, openDetail: null, sortDir: S.apps.sortDir || 1 };
    S.fs = { serial: null, path: '/sdcard', entries: [], parent: null, name: null, sort: S.fs.sort || { key: 'name', dir: 1 } };
    leaveLogs();
    $('#lcList').textContent = '';
    $('#lcHint').textContent = '';
    const dev = selectedDev();
    if (dev) {
      renderWorkspaceHead(dev);
      // 保持当前标签页，只切换到新设备对应的数据
      if (S.tab === 'apps') ensureApps();
      else if (S.tab === 'files') ensureFiles();
      else if (S.tab === 'logs') enterLogs();
      else renderOverview(dev);
    }
    syncHash();
  }

  /* ========================= 多设备总览墙 ========================= */

  const SPARK_MAX = 60;

  function wallVisible() {
    return S.wall.active && Boolean(S.snap && (S.snap.devices || []).length);
  }

  function applyViewMode() {
    const wallOn = wallVisible();
    $('#wall').classList.toggle('hidden', !wallOn);
    $('#wallBtn').classList.toggle('active', S.wall.active);
    $('#wallBtn').setAttribute('aria-pressed', S.wall.active ? 'true' : 'false');
    const dev = selectedDev();
    $('#wsPane').classList.toggle('hidden', wallOn || !dev);
    $('#empty').classList.toggle('hidden', wallOn || Boolean(dev));
  }

  function setWall(on) {
    if (S.wall.active === on) return;
    if (on) {
      leaveLogs();
      S.wall.active = true;
      applyViewMode();
      renderWall(S.snap);
    } else {
      S.wall.active = false;
      applyViewMode();
      refreshCurrentTab();
    }
    syncHash();
  }

  /** 从墙回到详情时，按当前标签页恢复对应视图（日志需要重新订阅） */
  function refreshCurrentTab() {
    const dev = selectedDev();
    if (!dev) return;
    renderWorkspaceHead(dev);
    if (S.tab === 'apps') ensureApps();
    else if (S.tab === 'files') ensureFiles();
    else if (S.tab === 'logs') enterLogs();
    else renderOverview(dev);
  }

  function openDevice(serial) {
    if (S.selected !== serial) selectDevice(serial);
    else if (S.wall.active) setWall(false);
    if (S.tab !== 'overview') setTab('overview');
    else {
      const dev = selectedDev();
      if (dev) {
        renderWorkspaceHead(dev);
        renderOverview(dev);
      }
    }
    syncHash();
  }

  const BADGE_TEXT = { device: '在线', unauthorized: '未授权', unknown: '未知', offline: '离线' };
  const stateText = (state) => BADGE_TEXT[state] || '离线';

  function wallTile(dev) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'w-tile';
    el.dataset.serial = dev.serial;
    el.title = '打开详情';
    el.innerHTML = `
      <div class="w-top">
        <span class="dot"></span>
        <span class="w-name"></span>
        <span class="w-badge badge"></span>
      </div>
      <span class="w-serial mono"></span>
      <div class="w-metric">
        <div class="w-row"><span class="w-k">CPU</span><span class="w-v w-cpu">—</span></div>
        <canvas class="w-spark" aria-hidden="true"></canvas>
      </div>
      <div class="w-metric">
        <div class="w-row"><span class="w-k">内存</span><span class="w-v w-mem">—</span></div>
        <div class="bar"><i class="w-bar"></i></div>
      </div>
      <div class="w-foot"></div>
      <div class="w-alert hidden"></div>`;
    const tile = {
      el,
      dot: el.querySelector('.dot'),
      name: el.querySelector('.w-name'),
      badge: el.querySelector('.w-badge'),
      serial: el.querySelector('.w-serial'),
      cpu: el.querySelector('.w-cpu'),
      mem: el.querySelector('.w-mem'),
      bar: el.querySelector('.w-bar'),
      spark: el.querySelector('.w-spark'),
      foot: el.querySelector('.w-foot'),
      alert: el.querySelector('.w-alert'),
    };
    el.addEventListener('click', () => openDevice(dev.serial));
    return tile;
  }

  function updateWallTile(t, dev) {
    const online = dev.state === 'device';
    const alerts = dev.alerts || [];
    const hasError = alerts.some((a) => a.level === 'error');
    t.el.classList.toggle('offline', !online);
    t.el.classList.toggle('alerting', online && alerts.length > 0);
    t.el.classList.toggle('selected', dev.serial === S.selected);
    t.dot.className = `dot ${online ? (alerts.length ? 'warn' : 'on') : ''}`;
    t.name.textContent = dev.info?.model || dev.serial;
    t.serial.textContent = dev.serial;
    t.badge.textContent = stateText(dev.state);
    t.badge.className = `w-badge badge ${online ? (hasError ? 'warn' : 'ok') : 'warn'}`;

    const m = dev.metrics || {};
    const cpu = online && m.cpu != null ? clampN(m.cpu, 0, 100) : null;
    const memPct = online && m.mem ? clampN(m.mem.percent, 0, 100) : null;
    t.cpu.textContent = cpu != null ? `${Math.round(cpu)}%` : '—';
    t.cpu.classList.toggle('hot', cpu != null && cpu > 85);
    t.mem.textContent = memPct != null ? `${Math.round(memPct)}%` : '—';
    t.bar.style.width = `${memPct != null ? memPct : 0}%`;
    t.bar.classList.toggle('hot', memPct != null && memPct > 90);
    drawSpark(t.spark, online ? historyOf(dev.serial).cpu : [], cpu != null && cpu > 85 ? palette().red : COLORS.cpu);

    const foot = [];
    if (online) {
      if (m.temp != null) foot.push(`${m.temp}℃`);
      if (m.screen) foot.push(m.screen === 'Awake' ? '亮屏' : '熄屏');
      if (m.uptime != null) foot.push(fmtUptime(m.uptime));
      if (m.rxRate != null) foot.push(`↓${fmtRate(m.rxRate)}`);
    } else {
      foot.push(dev.error || (dev.state === 'unauthorized' ? '未授权，需在设备上允许调试' : '设备不在线'));
      const ago = fmtAgo(S.wall.seen.get(dev.serial));
      if (ago) foot.push(ago);
    }
    t.foot.textContent = foot.join(' · ') || '—';

    t.alert.textContent = alerts.map((a) => a.message).join('；');
    t.alert.classList.toggle('hidden', !alerts.length);
    t.alert.classList.toggle('error', hasError);
  }

  function drawSpark(canvas, values, color) {
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round((canvas.clientWidth || 220) * dpr);
    const H = Math.round((canvas.clientHeight || 34) * dpr);
    if (!W || !H) return;
    if (canvas.width !== W) canvas.width = W;
    if (canvas.height !== H) canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);

    ctx.strokeStyle = palette().grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, H - 0.5);
    ctx.lineTo(W, H - 0.5);
    ctx.stroke();

    const pts = values.slice(-SPARK_MAX);
    if (pts.length < 2) return;
    const dx = W / (SPARK_MAX - 1);
    const x0 = W - (pts.length - 1) * dx;
    const yOf = (v) => H - 1 - (clampN(v, 0, 100) / 100) * (H - 5);

    ctx.beginPath();
    pts.forEach((v, i) => {
      const x = x0 + i * dx;
      const y = yOf(v);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4 * dpr;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.lineTo(W, H);
    ctx.lineTo(x0, H);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, rgba(color, 0.28));
    g.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = g;
    ctx.fill();
  }

  /** 墙上的设备排序：在线优先，其余按所选指标降序（型号按名称升序） */
  function sortWallDevices(list) {
    const key = S.wall.sort;
    const valueOf = (dev) => {
      const m = dev.metrics || {};
      if (key === 'mem') return m.mem ? m.mem.percent : -1;
      if (key === 'temp') return m.temp != null ? m.temp : -1;
      if (key === 'cpu') return m.cpu != null ? m.cpu : -1;
      return 0;
    };
    const nameOf = (dev) => (dev.info?.model || dev.serial).toLowerCase();
    return [...list].sort((a, b) => {
      const aOn = a.state === 'device' ? 0 : 1;
      const bOn = b.state === 'device' ? 0 : 1;
      if (aOn !== bOn) return aOn - bOn;
      if (key === 'name') return nameOf(a).localeCompare(nameOf(b), 'zh-Hans') || a.serial.localeCompare(b.serial);
      return valueOf(b) - valueOf(a) || nameOf(a).localeCompare(nameOf(b), 'zh-Hans');
    });
  }

  function fmtAgo(ts) {
    if (!ts) return '';
    const mins = Math.floor((Date.now() - ts) / 60000);
    if (mins < 1) return '刚刚还在线';
    if (mins < 60) return `${mins} 分钟前在线`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours} 小时前在线`;
    return `${Math.floor(hours / 24)} 天前在线`;
  }

  function renderWall(snap) {
    if (!snap) return;
    const grid = $('#wallGrid');
    const devices = sortWallDevices(snap.devices || []);
    const active = new Set();
    devices.forEach((dev, i) => {
      active.add(dev.serial);
      let t = S.wall.tiles.get(dev.serial);
      if (!t) {
        t = wallTile(dev);
        S.wall.tiles.set(dev.serial, t);
      }
      // 排序时只移动位置变化的卡片，避免每次快照都把全部 tile 从 DOM 里摘了再插一遍
      if (grid.children[i] !== t.el) grid.insertBefore(t.el, grid.children[i] || null);
      updateWallTile(t, dev);
    });
    for (const [serial, t] of [...S.wall.tiles]) {
      if (active.has(serial)) continue;
      t.el.remove();
      S.wall.tiles.delete(serial);
    }

    const online = devices.filter((d) => d.state === 'device').length;
    const alerting = devices.filter((d) => (d.alerts || []).length).length;
    if (!devices.length) {
      $('#wallSummary').textContent = '';
      return;
    }
    $('#wallSummary').textContent = `${devices.length} 台设备 · ${online} 在线${alerting ? ` · ${alerting} 台有告警` : ''}`;
  }

  /* ---------- URL 深链：#wall 或 #<serial>/<tab> ---------- */

  const TABS = ['overview', 'apps', 'files', 'logs'];

  function parseHash() {
    const raw = location.hash.replace(/^#/, '');
    if (!raw) return { wall: false, serial: null, tab: null };
    if (/^wall\/?$/i.test(raw)) return { wall: true, serial: null, tab: null };
    const [serialPart, tabPart] = raw.split('/');
    let serial = null;
    try {
      serial = serialPart ? decodeURIComponent(serialPart) : null;
    } catch {
      serial = null;
    }
    const tab = TABS.includes(tabPart) ? tabPart : null;
    return { wall: false, serial, tab };
  }

  function syncHash() {
    let next = '';
    if (wallVisible()) {
      next = '#wall';
    } else {
      const dev = selectedDev();
      const parts = [];
      if (dev) parts.push(encodeURIComponent(dev.serial));
      if (dev && S.tab !== 'overview') parts.push(S.tab);
      next = parts.length ? `#${parts.join('/')}` : '';
    }
    if (next) {
      if (location.hash !== next) history.replaceState(null, '', next);
    } else if (location.hash) {
      history.replaceState(null, '', location.pathname + location.search);
    }
  }

  function renderWorkspaceHead(dev) {
    const info = dev.info || {};
    $('#devDot').className = `dot ${dev.state === 'device' ? 'on' : ''}`;
    $('#devTitle').textContent = info.model || dev.serial;
    $('#devSerial').textContent = dev.serial;
    const parts = [];
    if (info.android) parts.push(`Android ${info.android}`);
    if (info.resolution) parts.push(`${info.resolution}${info.density ? ` @${info.density}dpi` : ''}`);
    if (info.ip) parts.push(info.ip);
    $('#devMeta').textContent = parts.join(' · ') || '—';
    const badge = $('#devBadge');
    badge.textContent = stateText(dev.state);
    badge.className = `badge ${dev.state === 'device' ? 'ok' : 'warn'}`;
  }

  /* ========================= 页签 ========================= */

  function setTab(tab) {
    if (S.tab === tab) {
      if (tab === 'apps') ensureApps();
      if (tab === 'files') ensureFiles();
      return;
    }
    if (S.tab === 'logs') leaveLogs();
    S.tab = tab;
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.tab === tab);
    for (const p of document.querySelectorAll('.pane')) p.classList.toggle('hidden', p.dataset.pane !== tab);
    if (tab === 'overview') redrawCharts();
    if (tab === 'apps') ensureApps();
    if (tab === 'files') ensureFiles();
    if (tab === 'logs') enterLogs();
    syncHash();
  }

  /* ========================= 图表 ========================= */

  // 图表颜色跟随主题：每次绘制时从 CSS 变量取当前值
  // getComputedStyle 每帧都读一次很贵：按 data-theme 缓存一份调色板，切换主题时自动失效
  let paletteCache = { theme: '', values: null };
  function palette() {
    const theme = resolvedTheme();
    if (!paletteCache.values || paletteCache.theme !== theme) {
      paletteCache = {
        theme,
        values: {
          cpu: cssVar('--accent', '#22d3ee'),
          mem: cssVar('--violet', '#a78bfa'),
          rx: cssVar('--green', '#34d399'),
          tx: cssVar('--amber', '#fbbf24'),
          red: cssVar('--red', '#f87171'),
          grid: cssVar('--chart-grid', 'rgba(148,163,184,0.14)'),
          grid2: cssVar('--chart-grid2', 'rgba(148,163,184,0.13)'),
          label: cssVar('--chart-label', 'rgba(142,160,184,0.85)'),
          labelDim: cssVar('--chart-label-dim', 'rgba(142,160,184,0.65)'),
        },
      };
    }
    return paletteCache.values;
  }

  const COLORS = {
    get cpu() {
      return palette().cpu;
    },
    get mem() {
      return palette().mem;
    },
    get rx() {
      return palette().rx;
    },
    get tx() {
      return palette().tx;
    },
  };

  function niceMax(v) {
    if (!v || v <= 0) return 1024;
    const exp = Math.pow(10, Math.floor(Math.log10(v)));
    const base = v / exp;
    const step = base <= 1 ? 1 : base <= 2 ? 2 : base <= 5 ? 5 : 10;
    return step * exp;
  }

  function drawChart(canvas, seriesList, opts = {}) {
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round((canvas.clientWidth || 300) * dpr);
    const H = Math.round((canvas.clientHeight || 132) * dpr);
    if (!W || !H) return;
    if (canvas.width !== W) canvas.width = W;
    if (canvas.height !== H) canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const pad = { l: Math.round(46 * dpr), r: Math.round(8 * dpr), t: Math.round(8 * dpr), b: Math.round(16 * dpr) };
    const plotW = W - pad.l - pad.r;
    const plotH = H - pad.t - pad.b;
    if (plotW <= 0 || plotH <= 0) return;

    const values = seriesList.flatMap((s) => s.values);
    const max = opts.fixedMax != null ? opts.fixedMax : niceMax(Math.max(1, ...values));
    const yFmt = opts.yFormat || ((v) => `${Math.round(v)}%`);

    ctx.font = `${Math.round(10 * dpr)}px -apple-system, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    const steps = 4;
    for (let i = 0; i <= steps; i++) {
      const frac = i / steps;
      const y = pad.t + plotH * (1 - frac);
      ctx.strokeStyle = palette().grid2;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.l, y + 0.5);
      ctx.lineTo(W - pad.r, y + 0.5);
      ctx.stroke();
      ctx.fillStyle = palette().label;
      ctx.fillText(yFmt(max * frac), pad.l - 8 * dpr, y);
    }

    const dx = plotW / (HIST_MAX - 1);
    for (const s of seriesList) {
      const pts = s.values.slice(-HIST_MAX);
      if (pts.length < 2) continue;
      const x0 = pad.l + plotW - (pts.length - 1) * dx;
      const yOf = (v) => pad.t + plotH - (clampN(v, 0, max) / max) * plotH;

      ctx.beginPath();
      pts.forEach((v, i) => {
        const x = x0 + i * dx;
        const y = yOf(v);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1.7 * dpr;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();

      if (s.fill) {
        ctx.lineTo(x0 + (pts.length - 1) * dx, pad.t + plotH);
        ctx.lineTo(x0, pad.t + plotH);
        ctx.closePath();
        const g = ctx.createLinearGradient(0, pad.t, 0, pad.t + plotH);
        g.addColorStop(0, rgba(s.color, 0.26));
        g.addColorStop(1, rgba(s.color, 0));
        ctx.fillStyle = g;
        ctx.fill();
      }
    }

    ctx.fillStyle = palette().labelDim;
    ctx.textAlign = 'left';
    ctx.fillText(`${HIST_MAX} 个采样点前`, pad.l, H - 8 * dpr);
    ctx.textAlign = 'right';
    ctx.fillText('现在', W - pad.r, H - 8 * dpr);
  }

  function redrawCharts() {
    const dev = selectedDev();
    if (!dev || S.tab !== 'overview') return;
    const h = historyOf(dev.serial);
    drawChart($('#chartCpu'), [{ values: h.cpu, color: COLORS.cpu, fill: true }], { fixedMax: 100 });
    drawChart($('#chartMem'), [{ values: h.mem, color: COLORS.mem, fill: true }], { fixedMax: 100 });
    drawChart(
      $('#chartNet'),
      [
        { values: h.rx, color: COLORS.rx, fill: true },
        { values: h.tx, color: COLORS.tx },
      ],
      { yFormat: fmtBytes },
    );
  }

  /* ========================= 概览 ========================= */

  function setChipText(el, text) {
    if (el) el.textContent = text;
  }

  function renderProcs() {
    const { key, dir } = S.procSort;
    updateSortIndicators();
    const list = [...S.procs].sort((a, b) => {
      const av = key === 'mem' ? a.mem : a.cpu;
      const bv = key === 'mem' ? b.mem : b.cpu;
      return dir * ((av || 0) - (bv || 0));
    });
    $('#procBody').innerHTML =
      list
        .map(
          (p) => `<tr>
          <td class="name">${escapeHtml(p.name)}</td>
          <td class="num">${p.pid}</td>
          <td class="num ${p.cpu > 30 ? 'hot' : ''}"><b>${p.cpu != null ? p.cpu.toFixed(1) + '%' : '—'}</b></td>
          <td class="num">${p.mem != null ? p.mem.toFixed(1) + '%' : '—'}</td>
        </tr>`,
        )
        .join('') || '<tr><td colspan="4" class="dim">暂无进程数据</td></tr>';
    const total = S.procTotal != null ? S.procTotal : S.procs.length;
    $('#procHint').textContent = S.procs.length ? `共 ${total} 个进程，按${key === 'mem' ? '内存' : 'CPU'}${dir > 0 ? '升序' : '降序'}` : '';
  }

  function renderOverview(dev) {
    const m = dev.metrics || {};
    const info = dev.info || {};
    const h = historyOf(dev.serial);

    $('#cpuNow').textContent = m.cpu != null ? `${m.cpu.toFixed(0)}%` : '—';
    setChipText($('#cpuMeta'), m.load ? `负载 ${m.load.l1.toFixed(2)} / ${m.load.l5.toFixed(2)} / ${m.load.l15.toFixed(2)} · ${m.load.running}/${m.load.tasks} 进程` : `${m.cores ? m.cores.length + '核' : ''}`);

    const coresEl = $('#cores');
    const cores = m.cores || [];
    if (coresEl.childElementCount !== cores.length) {
      coresEl.innerHTML = cores.map((_, i) => `<div class="core"><span>核心 ${i}</span><div class="core-bar"><i></i></div></div>`).join('');
    }
    cores.forEach((v, i) => {
      const core = coresEl.children[i];
      if (!core) return;
      const bar = core.querySelector('i');
      const label = core.querySelector('span');
      label.textContent = v == null ? `核心 ${i}` : `核心 ${i} · ${v.toFixed(0)}%`;
      bar.style.width = `${v == null ? 0 : clampN(v, 0, 100)}%`;
      bar.classList.toggle('hot', v != null && v > 85);
    });

    drawChart($('#chartCpu'), [{ values: h.cpu, color: COLORS.cpu, fill: true }], { fixedMax: 100 });

    if (m.mem) {
      $('#memNow').textContent = `${m.mem.percent.toFixed(0)}%`;
      $('#memBar').style.width = `${clampN(m.mem.percent, 0, 100)}%`;
      $('#memBar').classList.toggle('hot', m.mem.percent > 90);
      $('#memMeta').textContent = `已用 ${fmtBytes(m.mem.used)} / 共 ${fmtBytes(m.mem.total)} · 可用 ${fmtBytes(m.mem.available)}`;
    } else {
      $('#memNow').textContent = '—';
      $('#memMeta').textContent = '';
    }
    drawChart($('#chartMem'), [{ values: h.mem, color: COLORS.mem, fill: true }], { fixedMax: 100 });

    $('#rxNow').textContent = fmtRate(m.rxRate);
    $('#txNow').textContent = fmtRate(m.txRate);
    $('#netNow').textContent = m.rxRate != null ? `↓${fmtRate(m.rxRate)}` : '—';
    $('#netTotal').textContent = m.net ? `累计 收 ${fmtBytes(m.net.rx)} · 发 ${fmtBytes(m.net.tx)}` : '';
    drawChart(
      $('#chartNet'),
      [
        { values: h.rx, color: COLORS.rx, fill: true },
        { values: h.tx, color: COLORS.tx },
      ],
      { yFormat: fmtBytes },
    );

    const disks = m.disks || [];
    const diskEl = $('#diskList');
    if (diskEl.childElementCount !== disks.length) {
      diskEl.innerHTML = disks
        .map(
          () => `<div class="disk-row"><div class="disk-head"><span class="m"></span><span class="v"></span></div><div class="bar"><i></i></div></div>`,
        )
        .join('');
    }
    disks.forEach((d, i) => {
      const row = diskEl.children[i];
      if (!row) return;
      row.querySelector('.m').textContent = d.mount;
      row.querySelector('.v').textContent = `${fmtBytes(d.used)} / ${fmtBytes(d.size)} (${Math.round(d.pct)}%)`;
      const bar = row.querySelector('.bar i');
      bar.style.width = `${clampN(d.pct, 0, 100)}%`;
      bar.classList.toggle('hot', d.pct > 90);
    });
    const dataDisk = disks.find((d) => d.mount === '/data') || disks[0];
    $('#diskNow').textContent = dataDisk ? `${dataDisk.mount} ${Math.round(dataDisk.pct)}%` : '—';

    S.procs = m.procs || [];
    S.procTotal = m.load ? m.load.tasks : null;
    renderProcs();

    const rows = [];
    const add = (k, v) => {
      if (v != null && v !== '') rows.push(`<dt>${k}</dt><dd title="${escapeHtml(v)}">${escapeHtml(v)}</dd>`);
    };
    add('型号', info.model);
    add('品牌', info.brand);
    add('Android', info.android);
    add('SDK', info.sdk);
    add('分辨率', info.resolution ? `${info.resolution}${info.density ? ` @${info.density}dpi` : ''}` : '');
    add('序列号', info.serialNo || dev.serial);
    add('IP 地址', info.ip);
    add('运行时长', fmtUptime(m.uptime));
    add('屏幕', m.screen === 'Awake' ? '亮屏' : m.screen === 'Asleep' ? '熄屏' : m.screen);
    if (m.battery && m.battery.level != null) add('电量', `${m.battery.level}%${m.battery.status ? ` · ${m.battery.status}` : ''}${m.battery.plugged ? ` · ${m.battery.plugged}` : ''}`);
    add('温度', m.temp != null ? `${m.temp}℃` : '');
    add('构建号', info.build);
    if (dev.error) add('错误', dev.error);
    $('#infoGrid').innerHTML = rows.join('') || '<dt class="dim">暂无数据</dt><dd></dd>';
  }

  /* ========================= 应用管理 ========================= */

  async function ensureApps(force) {
    const dev = selectedDev();
    if (!dev) return;
    const serial = dev.serial;
    if (!force && S.apps.serial === serial && S.apps.list.length) {
      renderApps();
      return;
    }
    S.apps.serial = serial;
    $('#appsHint').textContent = '加载中…';
    $('#appsBody').innerHTML = '<tr><td colspan="3" class="dim">加载中…</td></tr>';
    try {
      const data = await getJSON(`/api/apps/${encodeURIComponent(serial)}`);
      // 请求期间切换了设备：丢弃过期结果，否则会把 A 的应用列表画到 B 上
      if (S.selected !== serial || S.apps.serial !== serial) return;
      S.apps.list = data.packages || [];
      renderApps();
    } catch (err) {
      if (S.selected !== serial || S.apps.serial !== serial) return;
      $('#appsBody').innerHTML = `<tr><td colspan="3" class="err-cell">加载失败：${escapeHtml(err.message)}</td></tr>`;
      $('#appsHint').textContent = '';
    }
  }

  function filteredApps() {
    const q = S.apps.query.trim().toLowerCase();
    const rows = S.apps.list.filter((a) => {
      if (S.apps.mode === 'user' && a.system) return false;
      if (S.apps.mode === 'system' && !a.system) return false;
      if (q && !a.pkg.toLowerCase().includes(q)) return false;
      return true;
    });
    rows.sort((a, b) => S.apps.sortDir * a.pkg.localeCompare(b.pkg));
    return rows;
  }

  function renderApps() {
    const rows = filteredApps();
    updateSortIndicators();
    $('#appsHint').textContent = S.apps.list.length ? `共 ${S.apps.list.length} 个应用，显示 ${rows.length} 个` : '';
    const body = $('#appsBody');
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="3" class="dim">没有匹配的应用</td></tr>';
      return;
    }
    body.innerHTML = rows
      .map(
        (a) => `
        <tr data-pkg="${escapeHtml(a.pkg)}">
          <td class="cell-app">
            <span class="app-name">${escapeHtml(a.pkg)}${a.system ? '<span class="sys">系统</span>' : ''}</span>
            <span class="app-path">${escapeHtml(a.apk || '')}</span>
          </td>
          <td class="col-ver">—</td>
          <td>
            <div class="row-actions">
              <button class="btn small ghost" data-act="start" type="button">启动</button>
              <button class="btn small ghost" data-act="stop" type="button">停止</button>
              <button class="btn small ghost" data-act="detail" type="button">详情</button>
              <button class="btn small ghost" data-act="apk" type="button">导出 APK</button>
              <button class="btn small ghost" data-act="clear" type="button">清数据</button>
              <button class="btn small danger" data-act="uninstall" type="button">卸载</button>
            </div>
          </td>
        </tr>`,
      )
      .join('');
  }

  /** 上传 APK 并让服务器执行 adb install；onProgress(pct) 用于显示上传进度 */
  function uploadAPK(serial, file, onProgress) {
    if (!ensureWritable()) return Promise.reject(new Error('只读模式：该操作不可用'));
    return new Promise((resolve, reject) => {
      const url = `/api/apps/${encodeURIComponent(serial)}/install?name=${encodeURIComponent(file.name)}`;
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      if (authToken) xhr.setRequestHeader('authorization', `Bearer ${authToken}`);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          /* 非 JSON 响应 */
        }
        if (xhr.status === 401) handleUnauthorized();
        if (xhr.status >= 200 && xhr.status < 300 && data.ok !== false) resolve(data);
        else reject(new Error(data.message || `HTTP ${xhr.status}`));
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.onabort = () => reject(new Error('已取消'));
      xhr.send(file);
    });
  }

  async function appInstall(file) {
    const dev = selectedDev();
    if (!dev || !file) return;
    if (!/\.apk$/i.test(file.name)) {
      toast('请选择 .apk 文件');
      return;
    }
    const size = fmtBytes(file.size);
    const model = (dev.info && dev.info.model) || dev.serial;
    const ok = await askConfirm({
      title: '安装 APK',
      text: `把 ${file.name}（${size}）安装到 ${model}？覆盖安装会保留应用数据；部分机型需要在电视上手动点「允许安装」。`,
      ok: '安装',
      danger: false,
    });
    if (!ok) return;
    const btn = $('#appInstallBtn');
    const hint = $('#appsHint');
    btn.disabled = true;
    hint.textContent = `上传 ${file.name} 0%`;
    try {
      const r = await uploadAPK(dev.serial, file, (pct) => {
        hint.textContent = pct < 100 ? `上传 ${file.name} ${pct}%` : `设备端安装 ${file.name}…`;
      });
      toast(r.message || '安装成功');
      await ensureApps(true);
    } catch (err) {
      toast(`安装失败：${err.message}`);
      hint.textContent = '';
    } finally {
      btn.disabled = false;
    }
  }

  async function appAction(pkg, act, btn) {
    const dev = selectedDev();
    if (!dev) return;
    const labels = { uninstall: '卸载', clear: '清除数据', stop: '停止' };
    if (labels[act] && !(await askConfirm({ title: `${labels[act]}应用`, text: `确定要${labels[act]}应用 ${pkg} 吗？`, ok: labels[act] }))) return;
    btn.disabled = true;
    try {
      const r = await postJSON(`/api/apps/${encodeURIComponent(dev.serial)}/action`, { pkg, action: act });
      toast(r.message || '操作完成');
      if (act === 'uninstall' && r.ok) {
        S.apps.list = S.apps.list.filter((a) => a.pkg !== pkg);
        renderApps();
      }
    } catch (err) {
      toast(`操作失败：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  }

  async function toggleAppDetail(tr, pkg, btn) {
    const dev = selectedDev();
    if (!dev) return;
    const existing = tr.nextElementSibling;
    if (existing && existing.classList.contains('app-detail-row')) {
      existing.remove();
      return;
    }
    btn.disabled = true;
    let detail;
    try {
      detail = await getJSON(`/api/apps/${encodeURIComponent(dev.serial)}/detail?pkg=${encodeURIComponent(pkg)}`);
    } catch (err) {
      toast(`详情加载失败：${err.message}`);
      btn.disabled = false;
      return;
    }
    btn.disabled = false;
    const verCell = tr.querySelector('.col-ver');
    if (detail.versionName) verCell.textContent = detail.versionName;
    const fields = [
      ['包名', detail.pkg],
      ['版本', `${detail.versionName || '—'} (${detail.versionCode || '—'})`],
      ['APK 大小', fmtBytes(detail.apkSize)],
      ['APK 路径', detail.apk || '—'],
      ['数据目录', detail.dataDir || '—'],
      ['targetSdk', detail.targetSdk || '—'],
      ['首次安装', detail.firstInstallTime || '—'],
      ['最近更新', detail.lastUpdateTime || '—'],
    ];
    const detailRow = document.createElement('tr');
    detailRow.className = 'app-detail-row';
    detailRow.innerHTML = `<td colspan="3"><div class="app-detail-grid">${fields
      .map(([k, v]) => `<div>${k}：<b>${escapeHtml(v)}</b></div>`)
      .join('')}</div></td>`;
    tr.after(detailRow);
    S.apps.openDetail = pkg;
  }

  /* ========================= 文件管理 ========================= */

  async function ensureFiles(force) {
    const dev = selectedDev();
    if (!dev) return;
    if (!force && S.fs.serial === dev.serial && (S.fs.entries.length || S.fs.loaded)) {
      renderFiles();
      return;
    }
    S.fs.serial = dev.serial;
    await loadFiles(S.fs.path || '/sdcard');
  }

  async function loadFiles(path) {
    const dev = selectedDev();
    if (!dev) return;
    const serial = dev.serial;
    $('#fsHint').textContent = '加载中…';
    try {
      const data = await getJSON(`/api/fs/${encodeURIComponent(serial)}/list?path=${encodeURIComponent(path)}`);
      // 请求期间切换了设备 / 目录：丢弃过期结果
      if (S.selected !== serial) return;
      S.fs = { ...S.fs, serial, path: data.path, entries: data.entries, parent: data.parent, name: null, loaded: true, sort: S.fs.sort || { key: 'name', dir: 1 } };
      renderFiles();
      $('#fsHint').textContent = `${data.entries.length} 项`;
    } catch (err) {
      if (S.selected !== serial) return;
      $('#fsHint').textContent = '';
      $('#fsBody').innerHTML = `<tr><td colspan="5" class="err-cell">加载失败：${escapeHtml(err.message)}</td></tr>`;
    }
  }

  function sortedEntries(entries) {
    const { key, dir } = S.fs.sort || { key: 'name', dir: 1 };
    const val = (e) => {
      if (key === 'size') return e.type === 'dir' ? -1 : e.size || 0;
      if (key === 'mtime') return Date.parse((e.mtime || '').replace(' ', 'T')) || 0;
      return String(e.name || '').toLowerCase();
    };
    return [...entries].sort((a, b) => {
      const aDir = a.type === 'dir';
      const bDir = b.type === 'dir';
      if (aDir !== bDir) return aDir ? -1 : 1;
      const va = val(a);
      const vb = val(b);
      if (typeof va === 'string') return dir * va.localeCompare(vb);
      return dir * (va - vb) || String(a.name).localeCompare(String(b.name));
    });
  }

  function updateSortIndicators() {
    for (const th of document.querySelectorAll('.th-sort')) {
      const key = th.dataset.sort;
      const fsSort = S.fs.sort || { key: 'name', dir: 1 };
      let active;
      let d = 1;
      if (key === 'pkg') {
        active = Boolean(S.apps.sortDir);
        d = S.apps.sortDir;
      } else if (key === 'cpu' || key === 'mem') {
        active = key === S.procSort.key;
        d = S.procSort.dir;
      } else {
        active = key === fsSort.key;
        d = fsSort.dir;
      }
      th.classList.toggle('sorted', Boolean(active));
      th.dataset.dir = active ? (d > 0 ? 'asc' : 'desc') : '';
    }
  }

  function fsSelected() {
    // 只保留仍在当前目录里的已选文件（目录不允许批量操作）
    const names = new Set((S.fs.entries || []).map((e) => e.name));
    for (const n of [...S.fs.selected]) if (!names.has(n)) S.fs.selected.delete(n);
    return [...S.fs.selected];
  }

  function updateFsBatch() {
    const bar = $('#fsBatch');
    const sel = fsSelected();
    const files = (S.fs.entries || []).filter((e) => e.type === 'file' && sel.includes(e.name));
    const count = files.length;
    bar.classList.toggle('hidden', count === 0);
    $('#fsBatchInfo').textContent = `已选 ${count} 个文件（仅文件可打包/批量删除）`;
    $('#fsCheckAll').checked = count > 0 && files.every((f) => S.fs.selected.has(f.name));
    $('#fsCheckAll').indeterminate = count > 0 && !$('#fsCheckAll').checked;
  }

  function fsBatchZip() {
    const dev = selectedDev();
    const sel = fsSelected();
    if (!dev || !sel.length) return;
    const files = sel.filter((n) => (S.fs.entries || []).find((e) => e.name === n)?.type === 'file');
    if (!files.length) return;
    $('#fsHint').textContent = '打包中…';
    postBlob(`/api/fs/${encodeURIComponent(dev.serial)}/zip`, { paths: files.map((n) => joinPath(S.fs.path, n)) })
      .then((blob) => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        // 无线序列号带 ':'，下载文件名里不合法，统一替换掉
        a.download = `files_${dev.serial.replace(/[^\w.-]+/g, '_')}.zip`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        toast(`已打包 ${files.length} 个文件`);
        S.fs.selected.clear();
        renderFiles();
      })
      .catch((err) => toast(`打包失败：${err.message}`))
      .finally(() => $('#fsHint').textContent = `${(S.fs.entries || []).length} 项`);
  }

  function fsBatchDelete() {
    const dev = selectedDev();
    const sel = fsSelected();
    if (!dev || !sel.length) return;
    const full = sel.map((n) => joinPath(S.fs.path, n));
    askConfirm({
      title: '批量删除确认',
      text: `将删除 ${full.length} 项：\n${full.slice(0, 20).join('\n')}${full.length > 20 ? `\n… 等共 ${full.length} 项` : ''}\n此操作不可恢复。`,
      ok: '删除',
    }).then(async (confirmed) => {
      if (!confirmed) return;
      try {
        const r = await postJSON(`/api/fs/${encodeURIComponent(dev.serial)}/delete`, { paths: full });
        toast(r.message || `已删除 ${full.length} 项`);
        S.fs.selected.clear();
        await loadFiles(S.fs.path);
      } catch (err) {
        toast(`批量删除失败：${err.message}`);
      }
    });
  }

  function renderFiles() {
    $('#fsPathInput').value = S.fs.path || '/sdcard';
    $('#fsUp').disabled = !S.fs.parent;
    updateSortIndicators();
    const rows = sortedEntries(S.fs.entries || []);
    if (!rows.length) {
      $('#fsBody').innerHTML = '<tr><td colspan="5" class="dim">空目录</td></tr>';
      updateFsBatch();
      return;
    }
    $('#fsBody').innerHTML = rows
      .map((e) => {
        const icon = e.type === 'dir' ? '📁' : e.type === 'link' ? '🔗' : isImage(e.name) ? '🖼️' : '📄';
        const nameCls = `fs-name ${e.type === 'dir' ? 'dir' : ''} ${e.type === 'link' ? 'is-link' : ''}`;
        const preview = e.type === 'file' && (isImage(e.name) || isTextish(e.name)) ? '<button class="btn small ghost" data-act="preview" type="button">预览</button>' : '';
        const edit = e.type === 'file' && isTextish(e.name) ? '<button class="btn small ghost" data-act="edit" type="button">编辑</button>' : '';
        const chk = e.type === 'file' ? `<label class="fs-chk"><input type="checkbox" data-chk="${escapeHtml(e.name)}" ${S.fs.selected.has(e.name) ? 'checked' : ''} aria-label="选择 ${escapeHtml(e.name)}"></label>` : '';
        return `<tr data-name="${escapeHtml(e.name)}" data-type="${escapeHtml(e.type)}">
          <td class="col-chk">${chk}</td>
          <td class="cell-name"><span class="fs-ico">${icon}</span><span class="${nameCls}" title="${escapeHtml(e.name)}">${escapeHtml(e.name)}</span>${e.link ? `<span class="fs-link-target">→ ${escapeHtml(e.link)}</span>` : ''}</td>
          <td class="col-size">${e.type === 'dir' ? '—' : fmtBytes(e.size)}</td>
          <td class="col-time">${escapeHtml(e.mtime || '')}</td>
          <td>
            <div class="row-actions">
              ${preview}${edit}
              <button class="btn small ghost" data-act="download" type="button">下载</button>
              <button class="btn small ghost" data-act="rename" type="button">重命名</button>
              <button class="btn small danger" data-act="delete" type="button">删除</button>
            </div>
          </td>
        </tr>`;
      })
      .join('');
    updateFsBatch();
  }

  async function fsDelete(name, isDir) {
    const dev = selectedDev();
    if (!dev) return;
    const full = joinPath(S.fs.path, name);
    if (!(await askConfirm({ title: '删除确认', text: `删除${isDir ? '文件夹' : '文件'} ${full}？此操作不可恢复。`, ok: '删除' }))) return;
    try {
      const r = await postJSON(`/api/fs/${encodeURIComponent(dev.serial)}/delete`, { paths: [full] });
      toast(r.message || '已删除');
      await loadFiles(S.fs.path);
    } catch (err) {
      toast(`删除失败：${err.message}`);
    }
  }

  async function fsRename(name) {
    const dev = selectedDev();
    if (!dev) return;
    const to = window.prompt('重命名为：', name);
    if (!to || to === name) return;
    try {
      const r = await postJSON(`/api/fs/${encodeURIComponent(dev.serial)}/rename`, {
        from: joinPath(S.fs.path, name),
        to: joinPath(S.fs.path, to),
      });
      toast(r.message || '已重命名');
      await loadFiles(S.fs.path);
    } catch (err) {
      toast(`重命名失败：${err.message}`);
    }
  }

  function fsDownload(fullPath) {
    const dev = selectedDev();
    if (!dev) return;
    const a = document.createElement('a');
    a.href = withToken(`/api/fs/${encodeURIComponent(dev.serial)}/download?path=${encodeURIComponent(fullPath)}`);
    a.click();
  }

  const TEXT_PREVIEW_MAX = 256 * 1024;

  function fsPreview(fullPath) {
    const dev = selectedDev();
    if (!dev) return;
    const name = fullPath.split('/').pop();
    const url = `/api/fs/${encodeURIComponent(dev.serial)}/download?path=${encodeURIComponent(fullPath)}`;
    const img = $('#shotImg');
    const pre = $('#shotText');
    $('#shotTitle').textContent = `预览 · ${name}`;
    $('#shotTime').textContent = '';
    $('#shotAuto').checked = false;
    $('#shotModal').classList.remove('hidden');
    stopShotAuto();
    S.shot.serial = null;
    S.shot.seq++;
    $('#shotError').classList.add('hidden');
    $('#shotDownload').disabled = true;
    resetShotView();
    const wrap = $('#shotWrap');
    if (isImage(name)) {
      wrap.classList.remove('text-mode');
      pre.classList.add('hidden');
      img.classList.remove('hidden');
      img.src = `${withToken(url)}&t=${Date.now()}`;
      return;
    }
    wrap.classList.add('text-mode');
    img.classList.add('hidden');
    pre.classList.remove('hidden');
    // 列表里已有大小：超限文件直接提示，不再把整个文件拉下来再截断
    const entry = (S.fs.entries || []).find((e) => e.name === name);
    if (entry && entry.size != null && entry.size > TEXT_PREVIEW_MAX) {
      pre.textContent = `文件 ${fmtBytes(entry.size)} 超过 256KB，不支持在线预览，请下载查看`;
      return;
    }
    const seq = ++S.shot.seq;
    pre.textContent = '加载中…';
    apiFetch(url)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((text) => {
        if (seq !== S.shot.seq) return;
        pre.textContent = text.length > TEXT_PREVIEW_MAX ? `${text.slice(0, TEXT_PREVIEW_MAX)}\n\n…（内容过长，已截断；完整文件请下载）` : text || '（空文件）';
      })
      .catch((err) => {
        if (seq !== S.shot.seq) return;
        pre.textContent = `无法预览：${err.message}\n（二进制文件请下载查看）`;
      });
  }

  async function fsMkdir() {
    const dev = selectedDev();
    if (!dev) return;
    const name = window.prompt('新建文件夹名称：', '');
    if (!name) return;
    try {
      const r = await postJSON(`/api/fs/${encodeURIComponent(dev.serial)}/mkdir`, { path: joinPath(S.fs.path, name) });
      toast(r.message || '已创建');
      await loadFiles(S.fs.path);
    } catch (err) {
      toast(`创建失败：${err.message}`);
    }
  }

  /* ---------------- 文本在线编辑（≤256KB） ---------------- */

  const byteLen = (text) => new Blob([String(text || '')]).size;

  function fsEdit(fullPath) {
    const dev = selectedDev();
    if (!dev) return;
    const name = fullPath.split('/').pop();
    // 列表里已有大小，先在下载前挡住超限文件
    const entry = (S.fs.entries || []).find((e) => e.name === name);
    if (entry && entry.size != null && entry.size > TEXT_PREVIEW_MAX) {
      toast(`文件 ${fmtBytes(entry.size)} 超过 256KB 上限，不支持在线编辑`);
      return;
    }
    const url = `/api/fs/${encodeURIComponent(dev.serial)}/download?path=${encodeURIComponent(fullPath)}`;
    S.fs.edit = { serial: dev.serial, path: fullPath };
    $('#fsEditName').textContent = `${fullPath}（${name}）`;
    const ta = $('#fsEditText');
    ta.value = '加载中…';
    ta.disabled = true;
    $('#fsEditSave').disabled = true;
    $('#fsEditModal').classList.remove('hidden');
    apiFetch(url)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((text) => {
        if (!S.fs.edit || S.fs.edit.path !== fullPath || S.fs.edit.serial !== dev.serial) return;
        ta.value = text || '';
        ta.disabled = false;
        if (byteLen(text) > TEXT_PREVIEW_MAX) {
          $('#fsEditSave').disabled = true;
          toast(`文件超过 256KB 上限，不支持在线编辑`);
        } else {
          $('#fsEditSave').disabled = false;
        }
      })
      .catch((err) => {
        if (!S.fs.edit || S.fs.edit.path !== fullPath || S.fs.edit.serial !== dev.serial) return;
        ta.disabled = false;
        ta.value = '';
        $('#fsEditSave').disabled = true;
        toast(`无法编辑：${err.message}`);
      });
    ta.focus();
  }

  async function fsEditSave() {
    const dev = selectedDev();
    const edit = S.fs.edit;
    if (!dev || !edit) return;
    if (edit.serial !== dev.serial) {
      closeFsEdit();
      toast('设备已切换，请重新打开文件');
      return;
    }
    const ta = $('#fsEditText');
    // 还没加载完（textarea 里是占位文字）时绝不能保存，否则会用“加载中…”覆盖原文件
    if (ta.disabled || ta.value === '加载中…') {
      toast('文件尚未加载完成，请稍候');
      return;
    }
    const bytes = byteLen(ta.value);
    if (bytes > TEXT_PREVIEW_MAX) {
      toast(`内容超过 256KB 上限（${fmtBytes(bytes)}），不支持在线编辑`);
      return;
    }
    if (!(await askConfirm({
      title: '保存确认',
      text: `将覆盖 ${edit.path}，原文件会自动备份为 ${edit.path.split('/').pop()}.bak。确认保存？`,
      ok: '保存',
    }))) {
      return;
    }
    try {
      const data = await putJSON(`/api/fs/${encodeURIComponent(dev.serial)}/write`, { path: edit.path, content: ta.value, encoding: 'utf8' });
      toast(data.message || '已保存');
      S.fs.edit = null;
      $('#fsEditModal').classList.add('hidden');
      await loadFiles(S.fs.path);
    } catch (err) {
      toast(`保存失败：${err.message}`);
    }
  }

  function closeFsEdit() {
    S.fs.edit = null;
    $('#fsEditModal').classList.add('hidden');
  }

  function uploadOne(serial, file, onProgress) {
    if (!ensureWritable()) return Promise.reject(new Error('只读模式：该操作不可用'));
    return new Promise((resolve, reject) => {
      const url = `/api/fs/${encodeURIComponent(serial)}/upload?dir=${encodeURIComponent(S.fs.path)}&name=${encodeURIComponent(file.name)}`;
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      if (authToken) xhr.setRequestHeader('authorization', `Bearer ${authToken}`);
      xhr.upload.onprogress = (e) => onProgress && onProgress(e.loaded, e.total);
      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          /* 非 JSON 响应 */
        }
        if (xhr.status === 401) handleUnauthorized();
        if (xhr.status >= 200 && xhr.status < 300 && data.ok !== false) resolve(data);
        else reject(new Error(data.message || `HTTP ${xhr.status}`));
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.onabort = () => reject(new Error('已取消'));
      xhr.send(file);
    });
  }

  async function fsUpload(fileList) {
    const dev = selectedDev();
    if (!dev || !fileList.length) return;
    const totalBytes = fileList.reduce((s, f) => s + (f.size || 0), 0);
    let sent = 0;
    const failed = [];
    const show = (pct) => {
      $('#fsHint').textContent = `上传中 ${Math.round(pct)}%（已完成 ${Math.round((sent / Math.max(1, totalBytes)) * 100)}%）${failed.length ? ` · 失败 ${failed.length}` : ''}`;
    };
    for (let i = 0; i < fileList.length; i++) {
      const file = fileList[i];
      const size = file.size || 0;
      try {
        const data = await uploadOne(dev.serial, file, (loaded) => {
          show(((i + loaded / Math.max(1, size)) / fileList.length) * 100);
        });
        sent += size;
        if (fileList.length > 1) toast(`已上传 ${i + 1}/${fileList.length}：${file.name}`);
        else toast(data.message || '上传完成');
      } catch (err) {
        failed.push(file.name);
        sent += size;
        show(((i + 1) / fileList.length) * 100);
        toast(`上传失败 ${file.name}：${err.message}`);
      }
    }
    show(100);
    if (failed.length) {
      $('#fsHint').textContent = `上传结束：成功 ${fileList.length - failed.length}，失败 ${failed.length}：${failed.join('、')}`;
      await new Promise((r) => setTimeout(r, 4000));
    } else {
      $('#fsHint').textContent = '';
    }
    await loadFiles(S.fs.path);
  }

  function joinPath(dir, name) {
    if (!name) return dir;
    return `${dir === '/' ? '' : dir}/${name}`;
  }

  /* ========================= 日志 ========================= */

  const LC_RE = /^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEFAS])\s+([^:]*?)\s*:\s?(.*)$/;
  const LEVEL_WEIGHT = { V: 2, D: 3, I: 4, W: 5, E: 6, F: 7, A: 8, S: 9 };
  const MAX_LINES = 20000;
  const MAX_DOM = 2500;

  function lcParse(line) {
    const m = LC_RE.exec(line);
    if (!m) return { time: '', level: 'I', tag: '', msg: line, weight: 4 };
    return { time: m[1].split(' ')[1], level: m[4], tag: m[5].trim(), msg: m[6], weight: LEVEL_WEIGHT[m[4]] || 4 };
  }

  function lcMatch(p) {
    if (p.weight < S.logs.minWeight) return false;
    const kw = S.logs.keyword;
    if (!kw) return true;
    return p.msg.toLowerCase().includes(kw) || p.tag.toLowerCase().includes(kw);
  }

  const LC_FATAL_RE = /\b(FATAL|ANR|Force finishing|Force stop)\b/i;

  function lcLineEl(p) {
    const div = document.createElement('div');
    div.className = `lc-line lv-${p.level}`;
    if (p.level === 'F' || LC_FATAL_RE.test(p.msg)) div.classList.add('fatal');
    div.innerHTML = `<span class="lc-time">${escapeHtml(p.time)}</span><span class="lc-lv">${escapeHtml(p.level)}</span><span class="lc-tag">${escapeHtml(p.tag)}</span><span class="lc-msg">${escapeHtml(p.msg)}</span>`;
    return div;
  }

  function lcAppend(lines) {
    if (!lines || !lines.length || !S.logs.serial) return;
    for (const line of lines) S.logs.lines.push(line);
    if (S.logs.lines.length > MAX_LINES) S.logs.lines.splice(0, S.logs.lines.length - MAX_LINES);
    // 暂停时只收数据不建 DOM，点“继续”后一次性重建
    if (S.logs.paused) return;
    const list = $('#lcList');
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 90;
    const frag = document.createDocumentFragment();
    for (const line of lines.slice(-MAX_LINES)) {
      const p = lcParse(line);
      if (lcMatch(p)) frag.appendChild(lcLineEl(p));
    }
    list.appendChild(frag);
    while (list.childElementCount > MAX_DOM) list.firstElementChild.remove();
    if (nearBottom) list.scrollTop = list.scrollHeight;
  }

  function lcRerender() {
    if (!S.logs.serial) return;
    const list = $('#lcList');
    list.textContent = '';
    const frag = document.createDocumentFragment();
    // 只重建最后 MAX_DOM 行，否则日志多时一次 rerender 会把浏览器卡住
    for (const line of S.logs.lines.slice(-MAX_DOM)) {
      const p = lcParse(line);
      if (lcMatch(p)) frag.appendChild(lcLineEl(p));
    }
    list.appendChild(frag);
    list.scrollTop = list.scrollHeight;
  }

  function lcBacklog(lines) {
    S.logs.lines = (lines || []).slice(-MAX_LINES);
    lcRerender();
  }

  function enterLogs() {
    const dev = selectedDev();
    if (!dev) return;
    switchLogsTo(dev.serial);
  }

  function switchLogsTo(serial) {
    if (S.logs.serial === serial) return;
    leaveLogs();
    S.logs.serial = serial;
    if (!serial) return;
    S.logs.lines = [];
    S.logs.paused = false;
    $('#lcList').textContent = '';
    $('#lcPause').textContent = '暂停';
    $('#lcHint').textContent = '连接中…';
    if (S.tab === 'logs') sendWS({ type: 'logcat:start', serial });
  }

  function leaveLogs() {
    if (S.logs.serial) sendWS({ type: 'logcat:stop', serial: S.logs.serial });
    S.logs.serial = null;
  }

  /* ========================= 截图 ========================= */

  function resetShotView() {
    S.shot.view = { scale: 1, x: 0, y: 0 };
    applyShotView();
  }

  function applyShotView() {
    const { scale, x, y } = S.shot.view;
    $('#shotImg').style.transform = `translate(calc(-50% + ${x}px), calc(-50% + ${y}px)) scale(${scale})`;
  }

  function stopShotAuto() {
    clearInterval(S.shot.timer);
    S.shot.timer = null;
  }

  function restartShotTimer() {
    stopShotAuto();
    S.shot.timer = setInterval(() => {
      if ($('#shotModal').classList.contains('hidden') || document.hidden) return;
      if ($('#shotAuto').checked) refreshShot();
    }, S.shot.interval);
  }

  function setShotError(text) {
    const el = $('#shotError');
    el.textContent = text;
    el.classList.remove('hidden');
  }

  // 全黑帧检测：把图缩小到 32x32 取平均亮度，接近 0 时提示（部分 TV 固件 screencap 只能截到黑帧）
  function checkBlackFrame(url, seq) {
    const probe = new Image();
    probe.onload = () => {
      if (seq != null && seq !== S.shot.seq) return;
      const c = document.createElement('canvas');
      c.width = 32;
      c.height = 32;
      const ctx = c.getContext('2d');
      ctx.drawImage(probe, 0, 0, 32, 32);
      const d = ctx.getImageData(0, 0, 32, 32).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
      const avg = sum / (d.length / 4) / 3;
      if (avg < 8) setShotError('截到全黑帧（部分 TV 固件限制），可唤醒屏幕 / 切换信号源后再截');
    };
    probe.src = url;
  }

  async function refreshShot() {
    const { serial } = S.shot;
    if (!serial) return;
    const seq = ++S.shot.seq;
    const img = $('#shotImg');
    const loading = $('#shotLoading');
    const first = !S.shot.lastUrl;
    if (first) {
      loading.textContent = '加载中…';
      loading.classList.remove('hidden');
    }
    // 自动刷新间隔比截图慢时会有多个请求并发，只让最后一次落地
    const stale = () => seq !== S.shot.seq || S.shot.serial !== serial;
    try {
      const r = await apiFetch(`/api/screenshot/${encodeURIComponent(serial)}?t=${Date.now()}`);
      if (stale()) return;
      if (!r.ok) {
        let msg = `HTTP ${r.status}`;
        try {
          const j = await r.json();
          if (j && j.message) msg = j.message;
        } catch {
          /* 非 JSON 响应 */
        }
        if (r.status === 409) msg = `设备不在线（${msg}），自动刷新已停止`;
        throw new Error(msg);
      }
      const blobUrl = URL.createObjectURL(await r.blob());
      // blob 读取期间可能又发起了新截图 / 已经关闭窗口：丢弃这张过期图
      if (stale()) {
        URL.revokeObjectURL(blobUrl);
        return;
      }
      if (S.shot.lastUrl) URL.revokeObjectURL(S.shot.lastUrl);
      S.shot.lastUrl = blobUrl;
      img.classList.remove('hidden');
      img.src = blobUrl;
      $('#shotTime').textContent = `更新 ${new Date().toLocaleTimeString()}`;
      $('#shotError').classList.add('hidden');
      loading.classList.add('hidden');
      $('#shotDownload').disabled = false;
      checkBlackFrame(blobUrl, seq);
    } catch (err) {
      if (stale()) return;
      // 失败不覆盖上一张成功图：只提示具体原因
      loading.classList.add('hidden');
      $('#shotDownload').disabled = !S.shot.lastUrl;
      if (!S.shot.lastUrl) {
        img.classList.add('hidden');
        setShotError(`截图失败：${err.message}`);
      } else {
        setShotError(`截图失败：${err.message}（保留上一张成功截图）`);
      }
      if (err.message.includes('自动刷新已停止')) {
        stopShotAuto();
        $('#shotAuto').checked = false;
      }
    }
  }

  function shotDownload() {
    if (!S.shot.lastUrl || !S.shot.serial) return;
    const t = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}`;
    const a = document.createElement('a');
    a.href = S.shot.lastUrl;
    a.download = `${S.shot.serial}_${ts}.png`;
    a.click();
  }

  function openShot() {
    const dev = selectedDev();
    if (!dev) return;
    S.shot.seq++; // 作废仍在飞行中的旧截图请求
    S.shot.serial = dev.serial;
    if (S.shot.lastUrl) {
      URL.revokeObjectURL(S.shot.lastUrl);
      S.shot.lastUrl = null;
    }
    $('#shotTitle').textContent = `截图 · ${dev.info?.model || dev.serial}`;
    $('#shotTime').textContent = '';
    $('#shotAuto').checked = true;
    $('#shotError').classList.add('hidden');
    $('#shotText').classList.add('hidden');
    $('#shotWrap').classList.remove('text-mode');
    const img = $('#shotImg');
    img.classList.remove('hidden');
    img.removeAttribute('src');
    $('#shotDownload').disabled = true;
    resetShotView();
    $('#shotModal').classList.remove('hidden');
    restartShotTimer();
    refreshShot();
  }

  function closeShot() {
    S.shot.serial = null;
    S.shot.seq++; // 关闭后落地/报错的过期请求一律忽略
    stopShotAuto();
    if (S.shot.lastUrl) {
      URL.revokeObjectURL(S.shot.lastUrl);
      S.shot.lastUrl = null;
    }
    resetShotView();
    $('#shotModal').classList.add('hidden');
  }

  function shotZoomAt(px, py, factor) {
    const v = S.shot.view;
    const ns = Math.min(8, Math.max(0.2, v.scale * factor));
    const f = ns / v.scale;
    v.x = px - (px - v.x) * f;
    v.y = py - (py - v.y) * f;
    v.scale = ns;
    applyShotView();
  }

  function bindShotInteractions() {
    const wrap = $('#shotWrap');
    wrap.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = wrap.getBoundingClientRect();
      const cx = e.clientX - (rect.left + rect.width / 2);
      const cy = e.clientY - (rect.top + rect.height / 2);
      shotZoomAt(cx, cy, e.deltaY < 0 ? 1.15 : 1 / 1.15);
    }, { passive: false });

    let drag = null;
    wrap.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: S.shot.view.x, oy: S.shot.view.y };
      wrap.setPointerCapture(e.pointerId);
      wrap.classList.add('dragging');
    });
    wrap.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      S.shot.view.x = drag.ox + (e.clientX - drag.sx);
      S.shot.view.y = drag.oy + (e.clientY - drag.sy);
      applyShotView();
    });
    const endDrag = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      wrap.classList.remove('dragging');
    };
    wrap.addEventListener('pointerup', endDrag);
    wrap.addEventListener('pointercancel', endDrag);
    wrap.addEventListener('dblclick', resetShotView);

    $('#shotAuto').addEventListener('change', (e) => {
      if (e.target.checked) {
        restartShotTimer();
        if (S.shot.lastUrl) refreshShot();
      } else stopShotAuto();
    });
    $('#shotInterval').addEventListener('change', (e) => {
      S.shot.interval = Number(e.target.value) || 2000;
      if ($('#shotAuto').checked) restartShotTimer();
    });
    $('#shotDownload').addEventListener('click', shotDownload);
  }

  /* ========================= 设备操作 ========================= */

  /* ========================= 添加设备 ========================= */

  function addMsg(text, kind) {
    const el = $('#addMsg');
    el.textContent = text || '';
    el.className = `add-msg ${kind || ''}`.trim();
  }

  function openAdd(mode) {
    S.add.open = true;
    $('#addAdbPath').textContent = S.snap?.adbPath || '';
    $('#addModal').classList.remove('hidden');
    setAddMode(mode || S.add.mode);
    if (S.snap) renderAddDevices(S.snap);
    renderRecentHosts();
    setTimeout(() => {
      if (S.add.mode === 'wifi') $('#addHost').focus();
      else $('#addRescan').focus();
    }, 30);
  }

  function closeAdd() {
    S.add.open = false;
    clearTimeout(S.add.pendingTimer);
    S.add.pending = null;
    $('#addModal').classList.add('hidden');
    addMsg('');
  }

  function setAddMode(mode) {
    S.add.mode = mode;
    for (const t of $('#addTabs').querySelectorAll('[data-mode]')) t.classList.toggle('active', t.dataset.mode === mode);
    for (const p of document.querySelectorAll('.add-pane')) p.classList.toggle('hidden', p.dataset.mode !== mode);
    if (mode === 'usb' && S.snap) renderAddDevices(S.snap);
  }

  function renderUsbItems(usb) {
    return usb
      .map((d) => {
        const info = d.info || {};
        const online = d.state === 'device';
        const label = online ? '使用' : d.state === 'unauthorized' ? '待授权' : '离线';
        const cls = online ? 'ok' : 'warn';
        return `<button class="add-dev-item" type="button" data-serial="${escapeHtml(d.serial)}" data-online="${online ? 1 : 0}">
          <span class="dot ${online ? 'on' : ''}"></span>
          <span class="grow">
            <span class="name">${escapeHtml(info.model || d.serial)}</span>
            <span class="serial">${escapeHtml(d.serial)}</span>
          </span>
          <span class="state ${cls}">${label}</span>
        </button>`;
      })
      .join('');
  }

  function renderAddDevices(snap) {
    const usb = snap.devices.filter((d) => !d.serial.includes(':'));
    $('#addUsbList').innerHTML = usb.length ? renderUsbItems(usb) : '<div class="add-dev-empty">未检测到 USB 设备<br>请连接数据线并打开「USB 调试」</div>';

    const wifi = snap.devices.filter((d) => d.serial.includes(':'));
    $('#addWifiList').innerHTML = wifi.length
      ? wifi
          .map((d) => {
            const online = d.state === 'device';
            const label = online ? '使用' : d.state === 'unauthorized' ? '待授权' : '离线';
            return `<div class="add-dev-item" data-serial="${escapeHtml(d.serial)}" data-online="${online ? 1 : 0}" role="button" tabindex="0">
              <span class="dot ${online ? 'on' : ''}"></span>
              <span class="grow">
                <span class="name">${escapeHtml(d.info?.model || d.serial)}</span>
                <span class="serial">${escapeHtml(d.serial)}</span>
              </span>
              <span class="state ${online ? 'ok' : 'warn'}">${label}</span>
              <button class="icon-btn" type="button" data-kick="1" title="断开无线连接">✕</button>
            </div>`;
          })
          .join('')
      : '<div class="add-dev-empty">暂无已连接的无线设备</div>';
  }

  function renderRecentHosts() {
    const box = $('#addRecent');
    box.innerHTML = S.add.hosts
      .map((h) => `<button type="button" data-host="${escapeHtml(h)}" title="点击直接连接">${escapeHtml(h)}</button>`)
      .join('');
  }

  function checkPendingConnect(snap) {
    const target = S.add.pending;
    if (!target) return;
    const dev = snap.devices.find((d) => d.serial === target);
    if (!dev) return;
    if (dev.state === 'unauthorized') {
      addMsg(`${target} 已发现，但未授权，请在设备屏幕上点「允许 USB 调试」`, '');
      return;
    }
    if (dev.state !== 'device') return;
    S.add.pending = null;
    clearTimeout(S.add.pendingTimer);
    addMsg(`已连接 ${dev.info?.model || target}`, 'ok');
    selectDevice(dev.serial);
    setTimeout(() => {
      if (!S.add.pending) closeAdd();
      toast(`已连接：${dev.info?.model || dev.serial}`);
    }, 500);
  }

  async function doWifiConnect(host) {
    const input = $('#addHost');
    const value = String(host || input.value || '').trim();
    if (!value) {
      input.focus();
      addMsg('请输入设备 IP 地址，例如 192.168.1.66:5555', 'err');
      return;
    }
    const btn = $('#addConnect');
    btn.disabled = true;
    addMsg('正在连接…', '');
    try {
      const r = await postJSON('/api/connect', { host: value });
      if (!r.ok) {
        addMsg(r.message || '连接失败', 'err');
        return;
      }
      saveRecentHost(r.target);
      S.add.pending = r.target;
      clearTimeout(S.add.pendingTimer);
      S.add.pendingTimer = setTimeout(() => {
        if (S.add.pending === r.target) {
          S.add.pending = null;
          addMsg(`已发起连接，但 ${r.target} 尚未上线，请确认设备与电脑在同一网络并开启调试`, 'err');
        }
      }, 15000);
      addMsg(`已连接 ${r.target}，等待设备上线…`, '');
    } catch (err) {
      addMsg(`连接失败：${err.message}`, 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function doPair() {
    const pairHost = $('#pairHost');
    const pairCode = $('#pairCode');
    const host = pairHost.value.trim();
    const code = pairCode.value.trim();
    if (!host.includes(':')) {
      addMsg('配对地址需要包含端口，例如 192.168.1.66:37123', 'err');
      pairHost.focus();
      return;
    }
    if (!/^\d{4,8}$/.test(code)) {
      addMsg('请输入设备上显示的 6 位配对码', 'err');
      pairCode.focus();
      return;
    }
    const btn = $('#pairBtn');
    btn.disabled = true;
    addMsg('正在配对…', '');
    try {
      const r = await postJSON('/api/pair', { host, code });
      addMsg(r.message, r.ok ? 'ok' : 'err');
      if (r.ok) {
        pairCode.value = '';
        const ip = host.split(':')[0];
        $('#addHost').value = ip;
        $('#addHost').focus();
        addMsg(`${r.message}，现在输入设备的「调试端口」连接（端口与配对端口不同）`, 'ok');
      }
    } catch (err) {
      addMsg(`配对失败：${err.message}`, 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function doRescan() {
    const btn = $('#addRescan');
    btn.disabled = true;
    btn.textContent = '扫描中…';
    try {
      const snap = await postJSON('/api/scan');
      if (snap.devices) {
        onSnapshot(snap);
        toast(`扫描完成：${snap.devices.length} 台设备`);
      }
    } catch (err) {
      toast(`扫描失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '重新扫描';
    }
  }

  async function doDisconnect(serial) {
    if (!(await askConfirm({ title: '断开设备', text: `断开无线设备 ${serial}？`, ok: '断开', danger: false }))) return;
    try {
      const r = await postJSON('/api/disconnect', { serial });
      toast(r.message || '已断开');
    } catch (err) {
      toast(`断开失败：${err.message}`);
    }
  }

  async function doRestartAdb() {
    const btn = $('#restartAdbBtn');
    btn.disabled = true;
    try {
      const r = await postJSON('/api/adb-restart');
      toast(r.message || 'adb 已重启');
    } catch (err) {
      toast(`重启失败：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------- 确认弹窗 ---------- */

  function askConfirm({ title = '确认操作', text = '', ok = '确定', danger = true } = {}) {
    return new Promise((resolve) => {
      const modal = $('#confirmModal');
      const okBtn = $('#confirmOk');
      const cancelBtn = $('#confirmCancel');
      $('#confirmTitle').textContent = title;
      $('#confirmText').textContent = text;
      okBtn.textContent = ok;
      okBtn.className = `btn ${danger ? 'danger' : ''}`.trim();
      modal.classList.remove('hidden');
      okBtn.focus();
      const done = (val) => {
        modal.classList.add('hidden');
        okBtn.onclick = null;
        cancelBtn.onclick = null;
        window.removeEventListener('keydown', onKey);
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') done(false);
        else if (e.key === 'Enter') done(true);
      };
      okBtn.onclick = () => done(true);
      cancelBtn.onclick = () => done(false);
      modal.onclick = (e) => {
        if (e.target === modal) done(false);
      };
      window.addEventListener('keydown', onKey);
    });
  }

  /* ---------- 电源菜单 ---------- */

  const POWER_CONFIRM = {
    reboot:
      '重启设备？重启期间监控会短暂离线。无线连接的电视/盒子重启后 adb 无线端口可能不会自动恢复，通常需要用 USB 重新执行一次 adb tcpip 5555。',
    poweroff: '关闭设备？关机后需要手动用遥控器开机；部分机型会表现为重启。',
  };

  function setPowerMenu(open) {
    const menu = $('#powerMenu');
    const btn = $('#powerBtn');
    menu.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
    if (!open) return;
    menu.classList.remove('up');
    const menuRect = menu.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    if (menuRect.bottom > window.innerHeight - 8 && btnRect.top > menuRect.height + 12) {
      menu.classList.add('up');
    }
  }

  async function doPower(action) {
    const dev = selectedDev();
    if (!dev) return;
    setPowerMenu(false);
    const msg = POWER_CONFIRM[action];
    if (msg && !(await askConfirm({ title: action === 'reboot' ? '重启设备' : '关闭设备', text: msg, ok: action === 'reboot' ? '重启' : '关机' }))) return;
    const btn = $('#powerBtn');
    btn.disabled = true;
    try {
      const r = await postJSON(`/api/devices/${encodeURIComponent(dev.serial)}/power`, { action });
      toast(r.message || '已发送指令');
    } catch (err) {
      toast(`电源操作失败：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  }

  /* ========================= 事件绑定 ========================= */

  // 添加设备
  $('#addDevBtn').addEventListener('click', () => openAdd('usb'));
  $('#addClose').addEventListener('click', closeAdd);
  $('#addModal').addEventListener('click', (e) => {
    if (e.target === $('#addModal')) closeAdd();
  });
  $('#addTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-mode]');
    if (tab) setAddMode(tab.dataset.mode);
  });
  $('#addWifiForm').addEventListener('submit', (e) => {
    e.preventDefault();
    doWifiConnect('');
  });
  $('#addUsbList').addEventListener('click', (e) => {
    const item = e.target.closest('.add-dev-item');
    if (!item) return;
    const serial = item.dataset.serial;
    if (item.dataset.online !== '1') {
      const dev = (S.snap?.devices || []).find((d) => d.serial === serial);
      toast(dev?.state === 'unauthorized' ? '请在设备屏幕上点「允许 USB 调试」后再试' : '设备当前离线，请检查连接');
      return;
    }
    selectDevice(serial);
    closeAdd();
  });
  $('#addWifiList').addEventListener('click', (e) => {
    const item = e.target.closest('.add-dev-item');
    if (!item) return;
    if (e.target.closest('[data-kick]')) {
      doDisconnect(item.dataset.serial);
      return;
    }
    if (item.dataset.online !== '1') {
      toast('设备当前离线，请检查连接');
      return;
    }
    selectDevice(item.dataset.serial);
    closeAdd();
  });
  $('#addRescan').addEventListener('click', doRescan);
  $('#addRecent').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-host]');
    if (!chip) return;
    $('#addHost').value = chip.dataset.host;
    doWifiConnect(chip.dataset.host);
  });
  $('#pairBtn').addEventListener('click', doPair);
  $('#pairCode').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doPair();
  });
  $('#restartAdbBtn').addEventListener('click', doRestartAdb);
  $('#powerBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    setPowerMenu($('#powerMenu').classList.contains('hidden'));
  });
  $('#powerMenu').addEventListener('click', (e) => {
    const item = e.target.closest('[data-power]');
    if (item) doPower(item.dataset.power);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.power-wrap')) setPowerMenu(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setPowerMenu(false);
  });
  $('#shotOpen').addEventListener('click', openShot);
  $('#shotClose').addEventListener('click', closeShot);
  $('#shotModal').addEventListener('click', (e) => {
    if (e.target === $('#shotModal')) closeShot();
  });
  bindShotInteractions();

  $('#tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (btn) setTab(btn.dataset.tab);
  });

  // 应用
  $('#appSearch').addEventListener('input', (e) => {
    S.apps.query = e.target.value;
    renderApps();
  });
  $('#appFilter').addEventListener('change', (e) => {
    S.apps.mode = e.target.value;
    renderApps();
  });
  $('#appsRefresh').addEventListener('click', () => ensureApps(true));
  $('#appInstallBtn').addEventListener('click', () => $('#appInstall').click());
  $('#appInstall').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) appInstall(file);
  });
  // 把 .apk 直接拖到「应用管理」面板也能安装
  const appsPane = document.querySelector('[data-pane="apps"]');
  const dragHasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  appsPane.addEventListener('dragenter', (e) => {
    if (!dragHasFiles(e) || !selectedDev()) return;
    e.preventDefault();
    appsPane.classList.add('dropping');
  });
  appsPane.addEventListener('dragover', (e) => {
    if (!dragHasFiles(e) || !selectedDev()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  appsPane.addEventListener('dragleave', (e) => {
    if (appsPane.contains(e.relatedTarget)) return;
    appsPane.classList.remove('dropping');
  });
  appsPane.addEventListener('drop', (e) => {
    if (!dragHasFiles(e) || !selectedDev()) return;
    e.preventDefault();
    appsPane.classList.remove('dropping');
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) appInstall(file);
  });
  document.querySelector('.apps-table thead .th-sort').addEventListener('click', () => {
    S.apps.sortDir = -S.apps.sortDir;
    renderApps();
  });
  document.querySelector('.proc-table thead').addEventListener('click', (e) => {
    const th = e.target.closest('.th-sort');
    if (!th) return;
    const key = th.dataset.sort;
    if (S.procSort.key === key) S.procSort.dir = -S.procSort.dir;
    else S.procSort = { key, dir: -1 };
    renderProcs();
    updateSortIndicators();
  });

  $('#appsBody').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    const tr = e.target.closest('tr[data-pkg]');
    if (!btn || !tr) return;
    const pkg = tr.dataset.pkg;
    const act = btn.dataset.act;
    if (act === 'detail') toggleAppDetail(tr, pkg, btn);
    else if (act === 'apk') {
      const dev = selectedDev();
      if (!dev) return;
      const a = document.createElement('a');
      a.href = withToken(`/api/apps/${encodeURIComponent(dev.serial)}/apk?pkg=${encodeURIComponent(pkg)}`);
      a.click();
    } else appAction(pkg, act, btn);
  });

  // 文件
  $('#fsUp').addEventListener('click', () => S.fs.parent && loadFiles(S.fs.parent));
  $('#fsRefresh').addEventListener('click', () => loadFiles(S.fs.path));
  $('#fsMkdir').addEventListener('click', fsMkdir);
  $('#fsUploadBtn').addEventListener('click', () => $('#fsUpload').click());
  $('#fsUpload').addEventListener('change', (e) => {
    fsUpload([...e.target.files]);
    e.target.value = '';
  });
  $('#fsPathInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') loadFiles(e.target.value.trim());
  });
  $('#fsCheckAll').addEventListener('change', (e) => {
    for (const en of S.fs.entries || []) if (en.type === 'file') e.target.checked ? S.fs.selected.add(en.name) : S.fs.selected.delete(en.name);
    renderFiles();
  });
  $('#fsBatchZip').addEventListener('click', fsBatchZip);
  $('#fsBatchDelete').addEventListener('click', fsBatchDelete);
  $('#fsEditSave').addEventListener('click', fsEditSave);
  $('#fsEditCancel').addEventListener('click', closeFsEdit);

  document.querySelector('.fs-table thead').addEventListener('click', (e) => {
    const th = e.target.closest('.th-sort');
    if (!th) return;
    const key = th.dataset.sort;
    if (S.fs.sort.key === key) S.fs.sort.dir = -S.fs.sort.dir;
    else S.fs.sort = { key, dir: 1 };
    renderFiles();
  });

  // 拖拽上传
  const filesPane = document.querySelector('.pane[data-pane="files"]');
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  filesPane.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    filesPane.classList.add('dropping');
  });
  filesPane.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  filesPane.addEventListener('dragleave', (e) => {
    if (filesPane.contains(e.relatedTarget)) return;
    filesPane.classList.remove('dropping');
  });
  filesPane.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    filesPane.classList.remove('dropping');
    const list = [...(e.dataTransfer.files || [])];
    if (list.length) fsUpload(list);
  });

  $('#fsBody').addEventListener('click', (e) => {
    const chk = e.target.closest('input[data-chk]');
    if (chk) {
      const name = chk.dataset.chk;
      if (chk.checked) S.fs.selected.add(name);
      else S.fs.selected.delete(name);
      updateFsBatch();
      return;
    }
    const btn = e.target.closest('button[data-act]');
    const tr = e.target.closest('tr[data-name]');
    if (!btn || !tr) return;
    const name = tr.dataset.name;
    const full = joinPath(S.fs.path, name);
    if (btn.dataset.act === 'download') fsDownload(full);
    else if (btn.dataset.act === 'preview') fsPreview(full);
    else if (btn.dataset.act === 'edit') fsEdit(full);
    else if (btn.dataset.act === 'delete') fsDelete(name, tr.dataset.type === 'dir');
    else if (btn.dataset.act === 'rename') fsRename(name);
  });

  $('#fsBody').addEventListener('dblclick', (e) => {
    const tr = e.target.closest('tr[data-name]');
    if (!tr) return;
    const name = tr.dataset.name;
    if (tr.dataset.type === 'dir') loadFiles(joinPath(S.fs.path, name));
    else if (tr.dataset.type === 'file') fsDownload(joinPath(S.fs.path, name));
  });

  // 日志
  $('#lcClear').addEventListener('click', () => {
    S.logs.lines = [];
    $('#lcList').textContent = '';
  });
  $('#lcPause').addEventListener('click', () => {
    S.logs.paused = !S.logs.paused;
    $('#lcPause').textContent = S.logs.paused ? '继续' : '暂停';
    if (!S.logs.paused) lcRerender();
  });
  $('#lcDownload').addEventListener('click', () => {
    if (!S.logs.lines.length) return toast('暂无日志');
    const blob = new Blob([S.logs.lines.join('\n')], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${S.logs.serial || 'logcat'}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  });
  $('#lcLevels').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-lv]');
    if (!btn) return;
    for (const chip of $('#lcLevels').querySelectorAll('[data-lv]')) chip.classList.toggle('active', chip === btn);
    S.logs.minWeight = LEVEL_WEIGHT[btn.dataset.lv] || 2;
    lcRerender();
  });
  $('#lcFilter').addEventListener('input', (e) => {
    clearTimeout(S.logs.rerenderTimer);
    S.logs.rerenderTimer = setTimeout(() => {
      S.logs.keyword = e.target.value.trim().toLowerCase();
      lcRerender();
    }, 200);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // 确认弹窗有自己的 Esc 处理，这里不要再顺手关掉下层视图
    if (!$('#confirmModal').classList.contains('hidden')) return;
    if (!$('#shotModal').classList.contains('hidden')) closeShot();
    else if (S.add.open) closeAdd();
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      syncStackVars();
      redrawCharts();
      if (wallVisible()) renderWall(S.snap);
    }, 120);
  });

  if ('ResizeObserver' in window) {
    const ro = new ResizeObserver(() => syncStackVars());
    ro.observe(document.querySelector('.topbar'));
    ro.observe(document.querySelector('#alertBar'));
  }
  syncStackVars();

  /* ========================= 启动 ========================= */

  window.addEventListener('hashchange', () => {
    const { wall, serial, tab } = parseHash();
    if (wall) {
      if (!S.wall.active) setWall(true);
      return;
    }
    if (S.wall.active) setWall(false);
    const dev = serial && S.snap ? S.snap.devices.find((d) => d.serial === serial) : null;
    if (dev && serial !== S.selected) selectDevice(serial);
    if (tab && tab !== S.tab) setTab(tab);
    else if (!tab && S.tab !== 'overview') setTab('overview');
  });

  $('#wallBtn').addEventListener('click', () => setWall(!S.wall.active));

  const wallSortEl = $('#wallSort');
  wallSortEl.value = S.wall.sort;
  wallSortEl.addEventListener('change', (e) => {
    S.wall.sort = e.target.value;
    lsSet('adbmon.wallsort', S.wall.sort);
    if (wallVisible()) renderWall(S.snap);
  });

  // 快捷键：W 切换总览墙（输入框内/任何弹窗打开时不拦截）
  document.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() !== 'w' || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (isTypingTarget(e.target) || anyOverlayOpen()) return;
    e.preventDefault();
    setWall(!S.wall.active);
  });

  const SHORTCUT_TABS = { 1: 'overview', 2: 'apps', 3: 'files', 4: 'logs' };

  function isTypingTarget(el) {
    return el instanceof Element && Boolean(el.closest('input, textarea, select, [contenteditable="true"]'));
  }

  function anyOverlayOpen() {
    return (
      !$('#shotModal').classList.contains('hidden') ||
      !$('#fsEditModal').classList.contains('hidden') ||
      !$('#tokenModal').classList.contains('hidden') ||
      !$('#confirmModal').classList.contains('hidden') ||
      S.add.open
    );
  }

  let refreshBusy = false;
  async function shortcutRefresh() {
    if (refreshBusy) return;
    refreshBusy = true;
    try {
      const snap = await postJSON('/api/scan');
      if (snap.devices) {
        onSnapshot(snap);
        toast(`已刷新：${snap.devices.length} 台设备`);
      }
    } catch (err) {
      toast(`刷新失败：${err.message}`);
    } finally {
      refreshBusy = false;
    }
  }

  function focusSearch() {
    const target = S.tab === 'apps' ? $('#appSearch') : S.tab === 'files' ? $('#fsPathInput') : S.tab === 'logs' ? $('#lcFilter') : null;
    if (!target) {
      toast('当前页面没有搜索框（应用 / 文件 / 日志页可用）');
      return;
    }
    target.focus();
    if (target.select) target.select();
  }

  function onShortcut(e) {
    if (e.key === 'Escape') {
      if (!$('#confirmModal').classList.contains('hidden')) return; // 交给确认弹窗自己处理
      if (!$('#fsEditModal').classList.contains('hidden')) {
        e.preventDefault();
        closeFsEdit();
      }
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (isTypingTarget(e.target) || anyOverlayOpen()) return;
    const tab = SHORTCUT_TABS[e.key];
    if (tab) {
      e.preventDefault();
      if (!S.selected) toast('先选择一台设备');
      else if (S.wall.active) toast('总览墙模式下没有标签页');
      else setTab(tab);
      return;
    }
    if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      if (readonly()) {
        // /api/scan 是 POST，只读模式下改为取当前快照
        toast('只读模式：已获取当前快照');
        getJSON('/api/devices')
          .then((snap) => snap.devices && onSnapshot(snap))
          .catch((err) => toast(`刷新失败：${err.message}`));
      } else {
        shortcutRefresh();
      }
      return;
    }
    if (e.key === '/') {
      e.preventDefault();
      if (S.wall.active) {
        toast('总览墙没有搜索框，按 W 返回设备视图');
        return;
      }
      focusSearch();
    }
  }

  setConn(false, '连接中…');
  S.add.hosts = loadRecentHosts();
  S.alertsMuted = loadAlertMutes();

  $('#alertMute').addEventListener('click', muteCurrentAlerts);
  $('#notifyBtn').addEventListener('click', async () => {
    if (!('Notification' in window)) return;
    try {
      await Notification.requestPermission();
    } catch {
      /* 忽略 */
    }
    updateNotifyBtn();
    toast(Notification.permission === 'granted' ? '已开启桌面通知，告警出现时会提醒' : '通知未开启，可在浏览器设置中允许');
  });
  updateNotifyBtn();
  $('#tokenForm').addEventListener('submit', submitToken);

  // 主题：应用记忆值（内联脚本已先设好 data-theme，这里补按钮状态与系统监听）
  const themeMq = window.matchMedia ? matchMedia('(prefers-color-scheme: light)') : null;
  if (themeMq) {
    const onScheme = () => {
      if (themeMode() === 'auto') applyTheme('auto', { silent: true });
    };
    if (themeMq.addEventListener) themeMq.addEventListener('change', onScheme);
    else if (themeMq.addListener) themeMq.addListener(onScheme);
  }
  $('#themeBtn').addEventListener('click', () => {
    applyTheme({ auto: 'dark', dark: 'light', light: 'auto' }[themeMode()] || 'auto');
  });
  applyTheme(themeMode(), { silent: true });

  // PWA：注册 service worker（只缓存静态壳，失败不影响使用）
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  // 快捷键（输入框聚焦或弹窗打开时不误触发）
  document.addEventListener('keydown', onShortcut);

  /**
   * 启动前读一次安全状态：需要令牌且本地没有（也没有 cookie 兜底）时先弹输入框，
   * 不弹就直接连 WS。
   */
  async function bootSecurity() {
    try {
      const r = await fetch('/api/auth/status');
      if (r.ok) S.security = await r.json();
    } catch {
      /* 旧版服务端没有该接口：按无鉴权处理 */
    }
    applySecurity();
    if (!S.security.auth || authToken) return true;
    try {
      const r = await fetch('/api/devices');
      if (r.ok) return true; // 之前 ?token= 下发的 cookie 还有效
      if (r.status !== 401) return true; // 500/502 之类不是令牌问题，先连上再说
    } catch {
      // 网络错误：服务端可能临时不可达，不能误弹令牌框
      toast('无法获取鉴权状态，稍后会自动重连');
      return true;
    }
    showTokenModal('');
    return false;
  }

  const initial = parseHash();
  if (initial.wall) S.wall.active = true;
  if (initial.serial) S.selected = initial.serial;
  if (initial.tab && initial.tab !== 'overview') S.pendingTab = initial.tab;
  if (S.tab !== 'overview') setTab('overview');
  bootSecurity()
    .then((ready) => {
      if (ready) connectWS();
    })
    .catch(() => connectWS());
})();
