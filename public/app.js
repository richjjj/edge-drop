'use strict';

const MAX_FILE_SIZE = 20 * 1024 * 1024; // 与后端保持一致
const OVERRIDE_MS = 60 * 1000; // KV 最终一致性窗口：本地变更覆盖服务端列表的时长
// 自动同步：每次同步都要消耗一次 KV list（有每日配额），而 KV 本身也有约一分钟的延迟，
// 所以只在页面可见且近期有操作时轮询，人离开后停下，回来的第一个动作立刻补一次
const SYNC_INTERVAL_MS = 60 * 1000;
const SYNC_MIN_GAP_MS = 10 * 1000; // 两次自动同步的最小间隔
const SYNC_IDLE_MS = 5 * 60 * 1000; // 超过这么久没有操作就停止轮询
// 删除二次确认：误触 / 双击不算确认，超时自动还原
const CONFIRM_MIN_MS = 400;
const CONFIRM_MAX_MS = 4000;
const { formatSize, relTime, untilTime, ttlLabel } = window.dropFmt;

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  return node;
};

// KV 是最终一致性存储：刚写入/删除/分享的条目先本地维护，等列表同步
const state = {
  items: new Map(), // 服务端已确认的条目
  pending: new Map(), // 刚写入、等待列表同步
  deleted: new Set(), // 刚删除、防止旧列表里复现
  shares: new Map(), // 刚分享/撤销：id -> { share, at }，防止旧列表把分享状态改回去
  cards: new Map(), // 已挂载卡片注册表：id -> cardEntry
  notes: new Map(), // 笔记展开状态与全文缓存：id -> { expanded, text }
  uploads: new Map(), // 进行中或失败的上传：uploadId -> uploadEntry
};

window.addEventListener('DOMContentLoaded', boot);

// ---------- 初始化 ----------

let eventsBound = false;
let bootInFlight = false;

async function boot() {
  if (!eventsBound) {
    bindEvents();
    eventsBound = true;
  }
  await checkAuth();
}

async function checkAuth() {
  if (bootInFlight) return;
  bootInFlight = true;
  const bootView = $('#boot-view');
  const statusEl = $('#boot-status');
  const errorEl = $('#boot-error');
  const retryBtn = $('#btn-boot-retry');
  bootView.hidden = false;
  $('#login-view').hidden = true;
  $('#app-view').hidden = true;
  statusEl.textContent = '正在连接服务器…';
  errorEl.hidden = true;
  errorEl.textContent = '';
  if (!retryBtn.hidden) {
    retryBtn.disabled = true;
    retryBtn.textContent = '连接中…';
  }
  try {
    const res = await fetch('/api/me');
    if (!res.ok) throw new Error(`服务器响应异常 (${res.status})`);
    const me = await res.json();
    if (!me.authed) {
      showLogin();
      if (me.configured === false) $('#login-error').textContent = '服务端未设置 DROP_PASSWORD，已拒绝访问';
    } else {
      showApp();
    }
  } catch (e) {
    statusEl.textContent = '无法连接服务器';
    errorEl.textContent = e?.message && e.message !== 'Failed to fetch' ? e.message : '请检查网络连接后重试';
    errorEl.hidden = false;
    retryBtn.hidden = false;
    retryBtn.disabled = false;
    retryBtn.textContent = '重试';
  } finally {
    bootInFlight = false;
  }
}

function bindEvents() {
  $('#btn-boot-retry').addEventListener('click', checkAuth);
  $('#btn-feed-retry').addEventListener('click', () => loadItems());
  $('#login-form').addEventListener('submit', onLogin);
  $('#btn-logout').addEventListener('click', onLogout);
  $('#btn-send').addEventListener('click', sendNote);
  bindThemeMenu();
  bindShareDialog();
  bindFilePicker();
  bindAutoSync();
  $('#note-input').addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      sendNote();
    }
  });
  $('#note-input').addEventListener('input', fitInput);
  syncSendBtn();
  // 纯触屏设备没有 Ctrl/⌘ + Enter，占位提示里去掉快捷键，省出输入区宽度
  if (matchMedia('(hover: none) and (pointer: coarse)').matches) {
    $('#note-input').placeholder = '在这里记下新的 Token 或想法…';
  }
  const ttlSelect = $('#ttl-select');
  const syncTtlState = () => {
    const active = currentTtl() > 0;
    ttlSelect.classList.toggle('active', active);
    ttlSelect.closest('.ttl-field')?.classList.toggle('active', active);
  };
  ttlSelect.addEventListener('change', syncTtlState);
  syncTtlState();

  // 拖拽（pointer-events:none 的遮罩不会干扰 dragleave 计数）
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    $('#drop-overlay').hidden = false;
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    if (--dragDepth <= 0) {
      dragDepth = 0;
      $('#drop-overlay').hidden = true;
    }
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('#drop-overlay').hidden = true;
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) {
      files.forEach(uploadFile);
    } else {
      const text = e.dataTransfer?.getData('text/plain');
      if (text?.trim()) createNote(text.trim());
    }
  });

  // 粘贴截图/图片
  document.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) {
      e.preventDefault();
      files.forEach(uploadFile);
    }
  });

  // 相对时间与到期倒计时每分钟原地刷新，不重建卡片 DOM
  setInterval(tickTimestamps, 60 * 1000);
}

function bindFilePicker() {
  const input = $('#file-input');
  $('#btn-file').addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const files = [...input.files];
    input.value = ''; // 清空，否则再次选择同一个文件不会触发 change
    // 手机上常一次选很多张照片，逐个上传，避免并发占满带宽和内存
    let ok = 0;
    for (const file of files) {
      if ($('#app-view').hidden) break; // 会话失效，已回到登录页
      if (await uploadFile(file)) ok++;
    }
    const failed = files.length - ok;
    // 中途的失败提示会被后面的文件盖掉，最后汇总一次
    if (files.length > 1) toast(failed ? `已上传 ${ok} 个，${failed} 个失败` : `已上传 ${ok} 个文件`);
  });
}

// ---------- 自动同步 ----------

let lastSync = 0; // 上次发起列表请求的时间
let lastActive = Date.now(); // 上次用户操作的时间

function bindAutoSync() {
  // 切回页面、恢复网络、从前进后退缓存恢复：立即同步
  const onReturn = () => {
    if (document.visibilityState !== 'visible') return;
    lastActive = Date.now();
    autoSync();
  };
  document.addEventListener('visibilitychange', onReturn);
  window.addEventListener('focus', onReturn);
  window.addEventListener('online', onReturn);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) onReturn();
  });

  // 页面一直开着、人离开又回来：第一个动作补一次同步
  const onActive = () => {
    const wasIdle = Date.now() - lastActive > SYNC_IDLE_MS;
    lastActive = Date.now();
    if (wasIdle) autoSync();
  };
  for (const type of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart']) {
    window.addEventListener(type, onActive, { passive: true });
  }

  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - lastActive > SYNC_IDLE_MS) return;
    autoSync();
  }, SYNC_INTERVAL_MS);
}

function autoSync() {
  if ($('#app-view').hidden) return; // 未登录
  if (Date.now() - lastSync < SYNC_MIN_GAP_MS) return;
  loadItems({ background: true });
}

// 输入区选择的有效期（秒），0 为永久
function currentTtl() {
  return Number($('#ttl-select').value) || 0;
}

// ---------- 主题切换 ----------

function bindThemeMenu() {
  const menu = $('#theme-menu');

  // 根据 localStorage 同步单选框状态
  const theme = localStorage.getItem('drop-theme') || 'paper';
  const mode = localStorage.getItem('drop-mode') || 'auto';
  const themeRadio = menu.querySelector(`input[name="theme"][value="${theme}"]`);
  const modeRadio = menu.querySelector(`input[name="mode"][value="${mode}"]`);
  if (themeRadio) themeRadio.checked = true;
  if (modeRadio) modeRadio.checked = true;

  menu.addEventListener('change', (e) => {
    const input = e.target;
    if (!(input instanceof HTMLInputElement)) return;
    if (input.name === 'theme') localStorage.setItem('drop-theme', input.value);
    if (input.name === 'mode') localStorage.setItem('drop-mode', input.value);
    window.dropThemeCtl?.apply();
  });

  // 点击菜单外 / Esc 关闭
  document.addEventListener('click', (e) => {
    if (menu.open && !menu.contains(e.target)) menu.removeAttribute('open');
  });
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      menu.removeAttribute('open');
      menu.querySelector('summary').focus();
    }
  });
}

function showLogin() {
  $('#boot-view').hidden = true;
  $('#app-view').hidden = true;
  $('#login-view').hidden = false;
  setTimeout(() => $('#login-password').focus(), 50);
}

function showApp() {
  $('#boot-view').hidden = true;
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;
  loadItems();
}

// ---------- API ----------

async function api(path, options = {}) {
  const res = await fetch(path, options);
  if (res.status === 401) {
    showLogin();
    throw new Error('unauthorized');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

let loginInFlight = false;

async function onLogin(e) {
  e.preventDefault();
  if (loginInFlight) return;
  loginInFlight = true;
  const btn = $('#login-form button[type="submit"]');
  const origLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = '登录中…';
  $('#login-error').textContent = '';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('#login-password').value }),
    });
    if (res.ok) {
      $('#login-password').value = '';
      showApp();
    } else {
      const data = await res.json().catch(() => ({}));
      $('#login-error').textContent = data.error || '登录失败';
    }
  } catch {
    $('#login-error').textContent = '无法连接服务器，请重试';
  } finally {
    btn.disabled = false;
    btn.textContent = origLabel;
    loginInFlight = false;
  }
}

function resetSessionState() {
  for (const up of state.uploads.values()) {
    if (up.xhr) {
      up.xhr.onabort = null;
      up.xhr.abort();
      up.xhr = null;
    }
    up.card.remove();
  }
  state.uploads.clear();
  for (const entry of state.cards.values()) {
    entry.cleanup();
    entry.card.remove();
  }
  state.cards.clear();
  state.items.clear();
  state.pending.clear();
  state.deleted.clear();
  state.shares.clear();
  state.notes.clear();
  hasLoadedOnce = false;
  feedLoading = false;
  feedError = null;
  renderedSig = null;
  $('#stat-line').textContent = '';
  updateFeedStatus();
}

async function onLogout() {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  resetSessionState();
  showLogin();
}

// ---------- 条目操作 ----------

let loadSeq = 0; // 列表请求序号
let appliedSeq = 0; // 已采用的最新一份列表的序号
let renderedSig = null; // 当前界面对应的内容签名，null 表示还没渲染过
let hasLoadedOnce = false;
let feedLoading = false;
let feedError = null;

function updateFeedStatus() {
  const statusWrap = $('#feed-status');
  const loadingEl = $('#feed-loading');
  const errorEl = $('#feed-error');
  const errorMsg = $('#feed-error-msg');
  const retryBtn = $('#btn-feed-retry');

  if (feedLoading && !hasLoadedOnce) {
    statusWrap.hidden = false;
    loadingEl.hidden = false;
    errorEl.hidden = true;
    $('#empty').hidden = true;
    return;
  }
  if (feedError && !hasLoadedOnce) {
    statusWrap.hidden = false;
    loadingEl.hidden = true;
    errorEl.hidden = false;
    errorMsg.textContent = feedError;
    retryBtn.disabled = false;
    retryBtn.textContent = '重试';
    $('#empty').hidden = true;
    return;
  }
  statusWrap.hidden = true;
  loadingEl.hidden = true;
  errorEl.hidden = true;
}

// background：自动同步。失败不打扰用户；内容没变就不重绘，免得打断正在进行的操作
async function loadItems({ background = false } = {}) {
  lastSync = Date.now();
  const seq = ++loadSeq;
  if (!background && !hasLoadedOnce) {
    feedLoading = true;
    feedError = null;
    updateFeedStatus();
  }
  try {
    const data = await api('/api/items');
    if (seq < appliedSeq) return; // 更新的列表已经先到了，丢弃这份旧的
    appliedSeq = seq;
    hasLoadedOnce = true;
    feedLoading = false;
    feedError = null;
    state.items = new Map();
    for (const item of data.items) {
      if (state.deleted.has(item.id)) continue;
      state.items.set(item.id, item);
      state.pending.delete(item.id); // 列表里出现了，说明已同步
    }
    applyShareOverrides();
    updateFeedStatus();
    if (!background || itemsSignature(mergedItems()) !== renderedSig) render();
  } catch (e) {
    if (e.message === 'unauthorized') return;
    if (!background && !hasLoadedOnce) {
      feedLoading = false;
      feedError = e.message || '加载失败，请重试';
      updateFeedStatus();
    } else if (!background) {
      toast(e.message);
    }
  }
}

// 列表里会影响显示的内容；条目本身不可变，变的只有增删和分享状态
function itemsSignature(list) {
  return JSON.stringify(list.map((it) => [it.id, it.share?.token, it.share?.expires]));
}

// 刚分享/撤销的状态在一致性窗口内以本地为准
function applyShareOverrides() {
  const now = Date.now();
  for (const [id, ov] of state.shares) {
    if (now - ov.at > OVERRIDE_MS) {
      state.shares.delete(id);
      continue;
    }
    const item = state.items.get(id) || state.pending.get(id);
    if (item) item.share = ov.share;
  }
}

async function sendNote() {
  const input = $('#note-input');
  const text = input.value.trim();
  if (!text) return;
  await createNote(text, () => {
    input.value = '';
    fitInput();
    input.focus();
  });
}

// 输入框随内容增高（上限由 CSS max-height 控制）
function fitInput() {
  const input = $('#note-input');
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
  syncSendBtn();
}

function syncSendBtn() {
  const btn = $('#btn-send');
  if (btn) btn.disabled = !$('#note-input').value.trim();
}

async function createNote(text, onDone) {
  const btn = $('#btn-send');
  btn.disabled = true;
  const ttl = currentTtl();
  try {
    const data = await api('/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, ttl }),
    });
    state.pending.set(data.item.id, data.item);
    render();
    loadItems();
    onDone?.();
    toast(ttl ? `已保存，${ttlLabel(ttl)}后自动删除` : '已保存');
  } catch (e) {
    if (e.message !== 'unauthorized') toast(e.message);
  } finally {
    syncSendBtn();
  }
}

let uploadSeq = 0;

function fileExtLabel(name) {
  const hasExt = (name || '').includes('.');
  return hasExt ? name.split('.').pop().toUpperCase().slice(0, 5) : 'FILE';
}

function buildUploadCard(entry) {
  const card = el('article', 'card upload-card');
  card.dataset.uploadId = entry.id;

  const body = el('div', 'card-body');
  const row = el('div', 'file-row upload-row');
  const badge = el('span', 'ext-badge');
  badge.textContent = fileExtLabel(entry.name);

  const info = el('div', 'upload-info');
  const head = el('div', 'upload-head');
  const nameEl = el('div', 'file-name');
  nameEl.textContent = entry.name;
  const pctEl = el('span', 'upload-pct');
  pctEl.textContent = '0%';
  head.append(nameEl, pctEl);

  const progress = el('div', 'upload-progress');
  progress.setAttribute('role', 'progressbar');
  progress.setAttribute('aria-valuemin', '0');
  progress.setAttribute('aria-valuemax', '100');
  progress.setAttribute('aria-valuenow', '0');
  progress.setAttribute('aria-label', `${entry.name} 上传进度`);
  const bar = el('div', 'upload-progress-bar');
  progress.appendChild(bar);

  info.append(head, progress);
  row.append(badge, info);
  body.appendChild(row);

  const meta = el('div', 'card-meta');
  const metaText = el('span', 'upload-meta-text');
  const actions = el('span', 'actions always');

  const cancelBtn = actionBtn('取消', 'danger', () => {
    if (entry.xhr) entry.xhr.abort();
  });
  const retryBtn = actionBtn('重试', '', () => {
    startUpload(entry);
  });
  const dismissBtn = actionBtn('移除', 'danger', () => {
    removeUpload(entry.id);
  });
  retryBtn.hidden = true;
  dismissBtn.hidden = true;

  actions.append(cancelBtn, retryBtn, dismissBtn);
  meta.append(metaText, actions);
  card.append(body, meta);

  entry.card = card;
  entry.refs = { pctEl, progress, bar, metaText, cancelBtn, retryBtn, dismissBtn };
  syncUploadCard(entry);
  return card;
}

function syncUploadCard(entry) {
  const { card, refs } = entry;
  if (entry.status === 'error') {
    card.classList.add('upload-failed');
    refs.pctEl.textContent = '失败';
    refs.metaText.classList.add('upload-error-text');
    refs.metaText.textContent = entry.error || '上传失败';
    refs.cancelBtn.hidden = true;
    refs.retryBtn.hidden = false;
    refs.dismissBtn.hidden = false;
    return;
  }
  card.classList.remove('upload-failed');
  refs.pctEl.textContent = `${entry.pct}%`;
  refs.progress.setAttribute('aria-valuenow', String(entry.pct));
  refs.bar.style.width = `${entry.pct}%`;
  refs.metaText.classList.remove('upload-error-text');
  refs.metaText.textContent = `上传中 · ${formatSize(entry.loaded)} / ${formatSize(entry.total)}`;
  refs.cancelBtn.hidden = false;
  refs.retryBtn.hidden = true;
  refs.dismissBtn.hidden = true;
}

function failUpload(entry, reason) {
  entry.status = 'error';
  entry.error = reason;
  syncUploadCard(entry);
  toast(reason);
}

function removeUpload(uploadId) {
  const entry = state.uploads.get(uploadId);
  if (!entry) return;
  const focusTarget = findFocusRescueTarget([entry.card]);
  state.uploads.delete(uploadId);
  entry.card.remove();
  applyFocusRescue(focusTarget);
  updateEmptyAndStat(mergedItems());
}

function startUpload(entry) {
  if (entry.xhr) return Promise.resolve(false);
  entry.status = 'uploading';
  entry.error = null;
  entry.loaded = 0;
  entry.total = entry.file.size;
  entry.pct = 0;
  syncUploadCard(entry);

  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    entry.xhr = xhr;
    xhr.open('POST', '/api/files');
    xhr.setRequestHeader('Content-Type', entry.type);
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(entry.name));
    xhr.setRequestHeader('X-Expires-In', String(entry.ttl));

    xhr.upload.onprogress = (e) => {
      const total = e.lengthComputable && e.total > 0 ? e.total : entry.file.size;
      const loaded = Math.min(e.loaded, total);
      entry.loaded = loaded;
      entry.total = total;
      entry.pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
      syncUploadCard(entry);
    };

    xhr.onload = () => {
      entry.xhr = null;
      if (xhr.status === 401) {
        removeUpload(entry.id);
        showLogin();
        resolve(false);
        return;
      }
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300 && data.item) {
        state.uploads.delete(entry.id);
        entry.card.remove();
        state.pending.set(data.item.id, data.item);
        render();
        loadItems({ background: true });
        toast(entry.ttl ? `已上传 ${entry.name}，${ttlLabel(entry.ttl)}后自动删除` : `已上传 ${entry.name}`);
        resolve(true);
      } else {
        failUpload(entry, data.error || `上传失败 (${xhr.status})`);
        resolve(false);
      }
    };

    xhr.onerror = () => {
      entry.xhr = null;
      failUpload(entry, '网络错误，上传失败');
      resolve(false);
    };

    xhr.onabort = () => {
      entry.xhr = null;
      removeUpload(entry.id);
      toast(`已取消上传 ${entry.name}`);
      resolve(false);
    };

    xhr.send(entry.file);
  });
}

function uploadFile(file) {
  if (file.size > MAX_FILE_SIZE) {
    toast(`「${file.name || '文件'}」超过 20MB 限制`);
    return Promise.resolve(false);
  }
  const name = file.name || `粘贴的图片.${(file.type.split('/')[1] || 'png').split(';')[0]}`;
  const entry = {
    id: `upload:${++uploadSeq}`,
    file,
    name,
    type: file.type || 'application/octet-stream',
    size: file.size,
    ttl: currentTtl(),
    loaded: 0,
    total: file.size,
    pct: 0,
    status: 'uploading',
    error: null,
    xhr: null,
    card: null,
    refs: null,
  };
  buildUploadCard(entry);
  state.uploads.set(entry.id, entry);
  render();
  return startUpload(entry);
}

async function removeItem(id) {
  state.deleted.add(id);
  state.items.delete(id);
  state.pending.delete(id);
  render();
  try {
    await api(`/api/item/${id}`, { method: 'DELETE' });
    toast('已删除');
  } catch (e) {
    state.deleted.delete(id);
    if (e.message !== 'unauthorized') toast(e.message);
    loadItems();
  }
  // 不设过期：id 不会复用，而 KV 的旧列表可能超过一分钟才更新，过早放行会让已删条目被自动同步带回来
}

async function copyNote(entry, btnNode) {
  if (btnNode?.disabled) return;
  const item = entry.item;
  const origLabel = btnNode?.textContent;
  if (btnNode) {
    btnNode.disabled = true;
    btnNode.textContent = '复制中…';
  }
  try {
    let text = item.preview;
    if (item.truncated) {
      const cached = state.notes.get(item.id)?.text;
      if (cached != null) {
        text = cached;
      } else {
        const data = await api(`/api/note/${item.id.slice(5)}`);
        text = data.text;
        const prev = state.notes.get(item.id);
        state.notes.set(item.id, { expanded: prev?.expanded || false, text });
      }
    }
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch (e) {
    if (e.message !== 'unauthorized') toast(e.message);
  } finally {
    if (btnNode) {
      btnNode.disabled = false;
      btnNode.textContent = origLabel;
    }
  }
}

async function expandNote(entry, textNode, btnNode) {
  if (btnNode.disabled) return;
  const item = entry.item;
  const noteState = state.notes.get(item.id);
  if (noteState?.expanded) {
    noteState.expanded = false;
    textNode.textContent = `${item.preview} …`;
    btnNode.textContent = '展开全文';
    btnNode.setAttribute('aria-expanded', 'false');
    return;
  }
  if (noteState?.text != null) {
    noteState.expanded = true;
    textNode.textContent = noteState.text;
    btnNode.textContent = '收起';
    btnNode.setAttribute('aria-expanded', 'true');
    return;
  }
  btnNode.disabled = true;
  btnNode.setAttribute('aria-busy', 'true');
  btnNode.textContent = '加载中…';
  try {
    const data = await api(`/api/note/${item.id.slice(5)}`);
    state.notes.set(item.id, { expanded: true, text: data.text });
    textNode.textContent = data.text;
    btnNode.textContent = '收起';
    btnNode.setAttribute('aria-expanded', 'true');
  } catch (e) {
    btnNode.textContent = '展开全文';
    btnNode.setAttribute('aria-expanded', 'false');
    if (e.message !== 'unauthorized') toast(e.message);
  } finally {
    btnNode.disabled = false;
    btnNode.removeAttribute('aria-busy');
  }
}

// ---------- 临时分享 ----------

let shareTarget = null; // 正在对话框里操作的条目
let shareInFlight = false;

function bindShareDialog() {
  const dlg = $('#share-dialog');
  dlg.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;
    if (target === dlg) return dlg.close(); // 点击遮罩关闭
    if (target.hasAttribute('data-close')) return dlg.close();
    const opt = target.closest('[data-ttl]');
    if (opt) createShare(Number(opt.dataset.ttl), opt);
  });
  dlg.addEventListener('close', () => {
    shareTarget = null;
  });
  $('#btn-copy-link').addEventListener('click', () => copyText($('#share-link').value));
}

function openShareDialog(item) {
  shareTarget = item;
  const dlg = $('#share-dialog');
  dlg.querySelector('.share-pick').hidden = false;
  dlg.querySelector('.share-result').hidden = true;
  dlg.showModal();
}

async function createShare(ttl, triggerBtn) {
  const item = shareTarget;
  if (!item || shareInFlight) return;
  shareInFlight = true;
  const dlg = $('#share-dialog');
  const opts = [...dlg.querySelectorAll('.share-opt')];
  const origLabel = triggerBtn?.textContent;
  for (const btn of opts) btn.disabled = true;
  if (triggerBtn) triggerBtn.textContent = '生成中…';
  try {
    const data = await api('/api/share', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: item.id, ttl }),
    });
    setShare(item.id, { token: data.share.token, expires: data.share.expires });
    if (dlg.open) {
      showShareResult(data.share);
    } else {
      copyText(data.share.url, '链接已复制');
    }
  } catch (e) {
    if (e.message !== 'unauthorized') toast(e.message);
  } finally {
    for (const btn of opts) btn.disabled = false;
    if (triggerBtn && origLabel != null) triggerBtn.textContent = origLabel;
    shareInFlight = false;
  }
}

function showShareResult(share) {
  const dlg = $('#share-dialog');
  $('#share-link').value = share.url;
  $('#share-expire').textContent = `${untilTime(share.expires)}后失效，可随时撤销。`;
  dlg.querySelector('.share-pick').hidden = true;
  dlg.querySelector('.share-result').hidden = false;
  copyText(share.url, '链接已复制');
}

async function revokeShare(item) {
  const prev = item.share;
  if (!prev?.token) return;
  setShare(item.id, null);
  try {
    await api(`/api/share/${prev.token}`, { method: 'DELETE' });
    toast('已撤销，链接将在一分钟内失效');
  } catch (e) {
    setShare(item.id, prev);
    if (e.message !== 'unauthorized') toast(e.message);
  }
}

// 本地立刻更新分享状态，并记录覆盖以对抗列表延迟
function setShare(id, share) {
  state.shares.set(id, { share, at: Date.now() });
  const item = state.items.get(id) || state.pending.get(id);
  if (item) item.share = share;
  render();
}

function shareLink(item) {
  return `${location.origin}/s/${item.share.token}`;
}

async function copyText(text, okMsg = '已复制') {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg);
  } catch {
    toast('复制失败，请手动复制');
  }
}

// ---------- 渲染 ----------

function mergedItems() {
  const now = Date.now();
  const map = new Map([...state.items, ...state.pending]);
  return [...map.values()]
    .filter((item) => !state.deleted.has(item.id))
    .filter((item) => !item.expires || item.expires > now) // 到期条目本地先隐藏，KV 稍后清理
    .sort((a, b) => (b.created || 0) - (a.created || 0));
}

function findFocusRescueTarget(removingCards) {
  const active = document.activeElement;
  if (!active || active === document.body) return null;
  const removingSet = new Set(removingCards);
  let focusedCard = null;
  for (const card of removingSet) {
    if (card.contains(active)) {
      focusedCard = card;
      break;
    }
  }
  if (!focusedCard) return null;

  let sib = focusedCard.nextElementSibling;
  while (sib) {
    if (!removingSet.has(sib)) return sib;
    sib = sib.nextElementSibling;
  }
  sib = focusedCard.previousElementSibling;
  while (sib) {
    if (!removingSet.has(sib)) return sib;
    sib = sib.previousElementSibling;
  }
  return $('#note-input');
}

function applyFocusRescue(target) {
  if (!target || $('#app-view').hidden) return;
  if (target === $('#note-input')) {
    target.focus();
    return;
  }
  const focusable = target.querySelector('button:not(:disabled):not([hidden]), a[href]');
  if (focusable) {
    focusable.focus();
  } else {
    $('#note-input')?.focus();
  }
}

function updateEmptyAndStat(list) {
  const hasVisibleContent = list.length > 0 || state.uploads.size > 0;
  const showingStatus = !hasLoadedOnce && (feedLoading || !!feedError);
  $('#empty').hidden = hasVisibleContent || showingStatus;

  let total = 0;
  for (const item of list) total += item.size || 0;
  const stat = $('#stat-line');
  stat.textContent = '';
  if (list.length) {
    const count = el('span', 'stat-count');
    count.textContent = `${list.length} 个项目`;
    const size = el('span', 'stat-size');
    size.textContent = formatSize(total);
    stat.append(count, size);
  }
}

function render() {
  const wrap = $('#items');
  const list = mergedItems();
  const activeIds = new Set(list.map((it) => it.id));
  renderedSig = itemsSignature(list);

  // 先识别将被移除的卡片，必要时提前计算安全焦点落点
  const toRemove = [];
  for (const [id, entry] of state.cards) {
    if (!activeIds.has(id)) toRemove.push([id, entry]);
  }
  const focusTarget = toRemove.length ? findFocusRescueTarget(toRemove.map(([, e]) => e.card)) : null;

  for (const [id, entry] of toRemove) {
    entry.cleanup();
    entry.card.remove();
    state.cards.delete(id);
    state.notes.delete(id);
  }

  // 生成期望的子节点顺序：[最新上传卡片..., 已确认条目卡片...]
  const desiredNodes = [];
  const uploads = [...state.uploads.values()].reverse();
  for (const up of uploads) {
    desiredNodes.push(up.card);
  }
  for (const item of list) {
    let entry = state.cards.get(item.id);
    if (entry) {
      patchCard(entry, item);
    } else {
      entry = createCardEntry(item);
      state.cards.set(item.id, entry);
    }
    desiredNodes.push(entry.card);
  }

  // 按序原地对齐，已有且位置正确的卡片绝不移动，保持焦点、选区与图片节点不重连
  let cursor = wrap.firstElementChild;
  for (const node of desiredNodes) {
    if (node === cursor) {
      cursor = cursor.nextElementSibling;
    } else {
      wrap.insertBefore(node, cursor);
    }
  }

  applyFocusRescue(focusTarget);
  updateEmptyAndStat(list);
}

// 60 秒定时器：仅原地更新相对时间、到期倒计时，并卸载新过期条目
function tickTimestamps() {
  if ($('#app-view').hidden) return;
  const now = Date.now();
  const expired = [];
  for (const [id, entry] of state.cards) {
    if (entry.item.expires && entry.item.expires <= now) {
      expired.push([id, entry]);
    }
  }
  if (expired.length) {
    const focusTarget = findFocusRescueTarget(expired.map(([, e]) => e.card));
    for (const [id, entry] of expired) {
      entry.cleanup();
      entry.card.remove();
      state.cards.delete(id);
      state.notes.delete(id);
      state.items.delete(id);
      state.pending.delete(id);
    }
    applyFocusRescue(focusTarget);
    const list = mergedItems();
    renderedSig = itemsSignature(list);
    updateEmptyAndStat(list);
  }

  let shareExpired = false;
  for (const entry of state.cards.values()) {
    const { item } = entry;
    const nextRel = relTime(item.created);
    if (entry.relTimeEl.textContent !== nextRel) {
      entry.relTimeEl.textContent = nextRel;
    }
    if (entry.expireTagEl && item.expires) {
      const nextExp = `${untilTime(item.expires)}后删除`;
      if (entry.expireTagEl.textContent !== nextExp) {
        entry.expireTagEl.textContent = nextExp;
      }
    }
    if (item.share?.expires && item.share.expires <= now) {
      item.share = null;
      patchShareSubtree(entry, null);
      shareExpired = true;
    } else if (entry.shareTagEl && item.share?.expires) {
      const nextShare = `分享中 · ${untilTime(item.share.expires)}后失效`;
      if (entry.shareTagEl.textContent !== nextShare) {
        entry.shareTagEl.textContent = nextShare;
      }
    }
  }
  if (shareExpired) {
    renderedSig = itemsSignature(mergedItems());
  }
}

function createCardEntry(item) {
  const card = el('article', 'card');
  card.dataset.id = item.id;
  const entry = {
    card,
    item,
    renderedShare: null,
    relTimeEl: null,
    expireTagEl: null,
    shareWrapEl: null,
    shareTagEl: null,
    actionsEl: null,
    shareBtns: [],
    deleteBtn: null,
    cleanup: () => {},
  };

  const body = el('div', 'card-body');
  if (item.kind === 'note') {
    buildNoteBody(entry, body);
  } else {
    buildFileBody(item, body);
  }
  card.appendChild(body);
  card.appendChild(buildMeta(entry));
  return entry;
}

function patchCard(entry, nextItem) {
  const prevShare = entry.renderedShare;
  const nextShare = nextItem.share;
  const shareChanged =
    (prevShare?.token || null) !== (nextShare?.token || null) ||
    (prevShare?.expires || null) !== (nextShare?.expires || null);
  entry.item = nextItem;
  if (shareChanged) {
    patchShareSubtree(entry, nextShare);
  }
}

function patchShareSubtree(entry, share) {
  entry.renderedShare = share ? { token: share.token, expires: share.expires } : null;
  entry.shareWrapEl.textContent = '';
  entry.shareTagEl = null;
  if (share) {
    const tag = el('span', 'share-tag');
    tag.textContent = `分享中 · ${untilTime(share.expires)}后失效`;
    entry.shareWrapEl.append(' · ', tag);
    entry.shareTagEl = tag;
  }

  for (const btn of entry.shareBtns) {
    btn.remove();
  }
  const nextBtns = share
    ? [
        actionBtn('复制链接', '', () => copyText(shareLink(entry.item), '链接已复制')),
        actionBtn('撤销分享', 'danger', () => revokeShare(entry.item)),
      ]
    : [actionBtn('分享', '', () => openShareDialog(entry.item))];
  for (const btn of nextBtns) {
    entry.actionsEl.insertBefore(btn, entry.deleteBtn);
  }
  entry.shareBtns = nextBtns;
}

function buildNoteBody(entry, body) {
  const { item } = entry;
  const noteState = state.notes.get(item.id);
  const text = el('div', 'note-text');
  const isExpanded = Boolean(item.truncated && noteState?.expanded && noteState.text != null);
  text.textContent = isExpanded ? noteState.text : item.preview + (item.truncated ? ' …' : '');
  body.appendChild(text);
  if (item.truncated) {
    const more = el('button', 'link-btn');
    more.type = 'button';
    more.textContent = isExpanded ? '收起' : '展开全文';
    more.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
    more.addEventListener('click', () => expandNote(entry, text, more));
    body.appendChild(more);
  }
}

function buildFileBody(item, body) {
  const fileUrl = `/api/file/${item.id.slice(5)}`;
  if ((item.type || '').startsWith('image/')) {
    const link = el('a', 'img-wrap');
    link.href = fileUrl;
    link.target = '_blank';
    link.rel = 'noopener';
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = fileUrl;
    img.alt = item.name || '';
    link.appendChild(img);
    body.appendChild(link);
    const name = el('div', 'file-name');
    name.textContent = item.name || '';
    name.style.marginTop = '8px';
    body.appendChild(name);
  } else {
    const row = el('div', 'file-row');
    const badge = el('span', 'ext-badge');
    badge.textContent = fileExtLabel(item.name);
    const info = el('div');
    const name = el('div', 'file-name');
    name.textContent = item.name || '文件';
    const sub = el('div');
    sub.className = 'card-meta';
    sub.textContent = item.type || '未知类型';
    info.appendChild(name);
    info.appendChild(sub);
    row.appendChild(badge);
    row.appendChild(info);
    body.appendChild(row);
  }
}

function buildMeta(entry) {
  const { item } = entry;
  const meta = el('div', 'card-meta');
  const left = el('span');
  const relEl = el('span', 'rel-time');
  relEl.textContent = relTime(item.created);
  entry.relTimeEl = relEl;
  left.append(`${formatSize(item.size)} · `, relEl);

  if (item.expires) {
    const tag = el('span', 'expire-tag');
    tag.textContent = `${untilTime(item.expires)}后删除`;
    entry.expireTagEl = tag;
    left.append(' · ', tag);
  }

  const shareWrap = el('span');
  entry.shareWrapEl = shareWrap;
  left.appendChild(shareWrap);

  const actions = el('span', 'actions');
  entry.actionsEl = actions;

  if (item.kind === 'note') {
    const copyBtn = actionBtn('复制', '', () => copyNote(entry, copyBtn));
    actions.appendChild(copyBtn);
  } else {
    const fileUrl = `/api/file/${item.id.slice(5)}`;
    const open = el('a', 'act');
    open.href = fileUrl;
    open.target = '_blank';
    open.rel = 'noopener';
    open.textContent = '打开';
    const dl = el('a', 'act');
    dl.href = `${fileUrl}?dl=1`;
    dl.textContent = '下载';
    actions.appendChild(open);
    actions.appendChild(dl);
  }

  const del = deleteBtn(entry);
  entry.cleanup = del.cleanup;
  entry.deleteBtn = del.btn;
  actions.appendChild(del.btn);
  patchShareSubtree(entry, item.share);

  meta.appendChild(left);
  meta.appendChild(actions);
  return meta;
}

// 删除不可恢复，需要点两次：第一次变成「确认删除」，限时内再点一次才真的删
function deleteBtn(entry) {
  let armedAt = 0;
  let timer;
  const btn = actionBtn('删除', 'danger', () => {
    if (!armedAt) {
      armedAt = Date.now();
      btn.textContent = '确认删除';
      btn.classList.add('armed');
      timer = setTimeout(disarm, CONFIRM_MAX_MS);
      return;
    }
    if (Date.now() - armedAt < CONFIRM_MIN_MS) return;
    clearTimeout(timer);
    removeItem(entry.item.id);
  });
  function disarm() {
    clearTimeout(timer);
    timer = undefined;
    armedAt = 0;
    btn.textContent = '删除';
    btn.classList.remove('armed');
  }
  btn.addEventListener('blur', disarm);
  return { btn, cleanup: disarm };
}

function actionBtn(label, cls, fn) {
  const btn = el('button', `act ${cls}`.trim());
  btn.type = 'button';
  btn.textContent = label;
  btn.addEventListener('click', fn);
  return btn;
}

// ---------- 工具 ----------

let toastTimer;
function toast(msg, ms = 2200) {
  const node = $('#toast');
  node.textContent = msg;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), ms);
}
