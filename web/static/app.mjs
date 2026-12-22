import { Terminal } from './vendor/xterm.mjs';
import { FitAddon } from './vendor/addon-fit.mjs';
import { Unicode11Addon } from './vendor/addon-unicode11.mjs';
import { api, isAuthError, postAudio } from './api.mjs';
import { Connection, backoffDelay } from './connection.mjs';
import {
  FONT_MAX, FONT_MIN, ScrollAccumulator, TouchScroller, clampFontSize, dropIndex, feedWheel,
  keySequence, lineEdgeHandler, moveItem, resolveFontSize, shiftEnterHandler, submitCompose,
} from './input.mjs';
import { Copier, parseOsc52 } from './clipboard.mjs';
import { ScrollView, viewKey } from './scrollview.mjs';
import { applyTheme, loadTheme, nextTheme, saveTheme, termTheme } from './theme.mjs';
import {
  VoiceController, appendText, createBrowserRecorder, voiceSupported, voiceTranscribeUrl,
} from './voice.mjs';

const $ = (id) => document.getElementById(id);
const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const LAST_KEY = 'wt.lastSession';
const LAST_ID_KEY = 'wt.lastSessionId';
const FONT_KEY = 'wt.fontSize';
const MSG_UNREACHABLE = '無法連線（網路中斷或安全檢查未通過）';
const MSG_OLD_SERVER = '服務版本較舊，請重新整理網頁';
const MSG_REPLACED = '原本的 session 已結束，已連到同名的新 session';
const MSG_SEND_WAIT = '上一段長文字還在送，送完會自動連上';
const msgSendLost = (name) => `送到「${name}」的長文字可能沒有送完`;
const DRAG_EDGE_PX = 40;
const DRAG_SCROLL_STEP = 8;

const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };
const lsDel = (k) => { try { localStorage.removeItem(k); } catch { /* ignore */ } };

let currentTheme = loadTheme();
const shortDesktopMQ = matchMedia('(pointer: fine) and (max-height: 640px)');
let currentFontSize = resolveFontSize(lsGet(FONT_KEY), shortDesktopMQ.matches);

const state = {
  sessions: [],
  current: null,
  currentId: null,
  term: null,
  fit: null,
  closing: null,
  renaming: null,
  bootAttempt: 0,
  bootTimer: null,
};

let dragState = null;
let pendingRender = false;
let orderSaveSeq = 0;

let viewMouseDown = false;
let swallowEscUp = false;

let pendingSession = null;
{
  const params = new URLSearchParams(location.search);
  if (params.has('session')) {
    const name = params.get('session');
    if (name) pendingSession = name;
    params.delete('session');
    const qs = params.toString();
    history.replaceState(history.state, '', location.pathname + (qs ? `?${qs}` : '') + location.hash);
  }
}

/* ------------------------------------------------------------------ views */

function showView(id) {
  $('login').classList.toggle('hidden', id !== 'login');
  $('app').classList.toggle('hidden', id !== 'app');
  closeDrawer();
  closeModal('newModal');
  closeModal('renameModal');
  closeModal('closeModal');
  if (id === 'app') scheduleFit();
}

function showLogin(msg) {
  clearTimeout(state.bootTimer);
  voice.reset();
  copier.dismiss();
  $('micBtn').hidden = true;
  conn.shutdown();
  wheelAcc.reset();
  touchScroller.cancel(false);
  state.current = null;
  state.currentId = null;
  state.closing = null;
  state.renaming = null;
  viewMouseDown = false;
  swallowEscUp = false;
  if (state.term) state.term.reset();
  scrollView.reset();
  showView('login');
  setLoginError(msg);
  $('loginBtn').disabled = false;
  $('pw').value = '';
}

function setLoginError(msg) {
  $('loginErr').textContent = msg || '';
  $('loginErr').classList.toggle('hidden', !msg);
}

let noticeTimer = null;
let noticeKept = false; // a loss warning: switching and automatic messages leave it
function setNotice(msg, { ms = 6000, keep = false } = {}) {
  clearTimeout(noticeTimer);
  noticeKept = keep;
  const text = msg || '';
  for (const id of ['notice', 'drawerNotice']) {
    const el = $(id);
    el.textContent = text;
    el.classList.toggle('hidden', !text);
  }
  if (text && ms) noticeTimer = setTimeout(() => setNotice(''), ms);
  scheduleFit();
}

function setHeaderSession(name) {
  $('sessName').textContent = name || (state.sessions.length ? '（未選擇 session）' : '（無 session）');
  $('dot').classList.toggle('hidden', !name);
}

function updateEmpty() {
  const none = state.current === null;
  const has = state.sessions.length > 0;
  $('empty').classList.toggle('hidden', !none);
  $('emptyMsg').textContent = has ? '尚未選擇 session' : '目前沒有 session';
  $('emptyList').classList.toggle('hidden', !has);
}

/* ------------------------------------------------------------------ theme */

// The button shows the mode you will switch TO.
function updateThemeBtn() {
  const btn = $('themeBtn');
  const toLight = currentTheme === 'dark';
  const label = toLight ? '切換為淺色' : '切換為深色';
  btn.textContent = toLight ? '☀' : '☾';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

function toggleTheme() {
  currentTheme = nextTheme(currentTheme);
  saveTheme(undefined, currentTheme);
  applyTheme(currentTheme, { doc: document, term: state.term });
  updateThemeBtn();
}

/* --------------------------------------------------------------- font size */

function updateFontControl() {
  $('fontVal').textContent = String(currentFontSize);
  $('fontDec').disabled = currentFontSize <= FONT_MIN;
  $('fontInc').disabled = currentFontSize >= FONT_MAX;
}

function applyFontSize(size, persist) {
  const next = clampFontSize(size);
  if (persist) lsSet(FONT_KEY, String(next));
  const changed = next !== currentFontSize;
  currentFontSize = next;
  updateFontControl();
  if (state.term && state.term.options.fontSize !== next) {
    state.term.options.fontSize = next;
    syncCopyTextFont();
    scheduleFit();
  } else if (changed) {
    syncCopyTextFont();
  }
}

/* --------------------------------------------------------------- terminal */

function ensureTerm() {
  if (state.term) return;
  const term = new Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    scrollback: 0, // history is tmux's; the 「歷史」 view reads it from the server
    fontSize: currentFontSize,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, "Noto Sans Mono CJK TC", monospace',
    theme: termTheme(currentTheme),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = '11';
  term.open($('term'));
  // While the scrolled view is active, route keys through viewKey before xterm sees them.
  term.attachCustomKeyEventHandler((e) => {
    if (swallowEscUp && e.key === 'Escape' && e.type !== 'keydown') {
      if (e.type === 'keyup') swallowEscUp = false;
      e.preventDefault();
      return false;
    }
    if (e.type === 'keydown') swallowEscUp = false;

    if (scrollView.isActive) {
      const kind = viewKey(e);
      if (kind === 'ignore') return false;
      if (kind === 'scroll') {
        e.preventDefault();
        if (e.type === 'keydown') handleViewScrollKey(e.key);
        return false;
      }
      if (kind === 'back') {
        e.preventDefault();
        if (e.type === 'keydown') {
          swallowEscUp = true;
          scrollView.back();
        }
        return false;
      }
      if (e.type === 'keyup') return false;
      scrollView.typed();
    }
    return shiftEnterHandler(e, (d) => conn.send(d)) && lineEdgeHandler(e, (d) => conn.send(d));
  });
  // Capture input/composition/paste on xterm's helper textarea so IME, paste, and dictation close the view.
  const ta = term.textarea || $('term').querySelector('.xterm-helper-textarea');
  if (ta) {
    ta.addEventListener('compositionstart', () => scrollView.typed(), { capture: true });
    ta.addEventListener('paste', () => scrollView.typed(), { capture: true });
    ta.addEventListener('input', () => scrollView.typed(), { capture: true });
  }
  // OSC 52: write-only (read requests "?" are ignored and never answered).
  term.parser.registerOscHandler(52, (data) => {
    const text = parseOsc52(data);
    if (text !== null) copier.fromProgram(text);
    return true;
  });
  // xterm never handles the wheel itself; it is forwarded to the program (server decides if it applies).
  term.attachCustomWheelEventHandler((e) => {
    feedWheel(wheelAcc, e, cellHeight(), term.rows);
    return false;
  });
  term.onData((d) => conn.send(d));
  term.onBinary((s) => conn.sendBytes(Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff)));
  setupTouchScroll($('term'));
  // Tapping the terminal focuses it (opens the keyboard on mobile).
  $('term').addEventListener('click', () => {
    if (touchScroller.consumeSwiped()) return; // the click after a swipe must not touch focus
    term.focus();
  });
  state.term = term;
  state.fit = fit;
  doFit();
}

// Live scroll (C6). Cell height: measured from the rendered screen, else fontSize * lineHeight.
function cellHeight() {
  const term = state.term;
  if (!term) return 16;
  const scr = $('term').querySelector('.xterm-screen');
  if (scr && term.rows > 0) {
    const h = scr.getBoundingClientRect().height / term.rows;
    if (Number.isFinite(h) && h > 0) return h;
  }
  return (term.options.fontSize || currentFontSize) * (term.options.lineHeight || 1);
}

const isFinePointer = () => matchMedia('(pointer: fine)').matches;
const focusTermIfDesktop = () => { if (isFinePointer() && state.term) state.term.focus(); };

// The focused field of the page, if any (the terminal's own textarea is not one).
function focusedField() {
  const el = document.activeElement;
  return el && el.matches('input, textarea, select') && el !== (state.term && state.term.textarea) ? el : null;
}

// The scrolled view must not take the focus from a field of the page or from a dialog.
const focusIsTaken = () => !!document.querySelector('.modal:not(.hidden)') || !!focusedField();
const focusTermFromView = () => { if (!focusIsTaken() && state.term) state.term.focus(); };
// After a press in the view: back to the page field it started in, else to the terminal.
const focusAfterPress = (field) => {
  if (field && !focusIsTaken()) field.focus({ preventScroll: true });
  else focusTermFromView();
};
const focusTermFromViewIfDesktop = () => { if (isFinePointer()) focusTermFromView(); };
const isAtBottom = (el) => el.scrollHeight - el.scrollTop - el.clientHeight <= 2;

function syncCopyTextFont() {
  const term = state.term;
  if (!term) return;
  const pre = $('copyText');
  pre.style.fontSize = `${term.options.fontSize || currentFontSize}px`;
  pre.style.lineHeight = `${cellHeight()}px`;
}

function hasViewSelection() {
  const sel = window.getSelection && window.getSelection();
  if (!sel || sel.isCollapsed || !sel.toString()) return false;
  const pre = $('copyText');
  return pre.contains(sel.anchorNode) || pre.contains(sel.focusNode);
}

function handleViewScrollKey(key) {
  if (scrollView.state !== 'open') return;
  const pre = $('copyText');
  const ch = cellHeight();
  const pagePx = Math.max(ch, pre.clientHeight - ch);
  if (key === 'ArrowUp') pre.scrollTop = Math.max(0, pre.scrollTop - ch);
  else if (key === 'ArrowDown') pre.scrollTop += ch;
  else if (key === 'PageUp') pre.scrollTop = Math.max(0, pre.scrollTop - pagePx);
  else if (key === 'PageDown') pre.scrollTop += pagePx;
  else if (key === 'Home') pre.scrollTop = 0;
  else if (key === 'End') pre.scrollTop = pre.scrollHeight;
  else return;
  if (!isAtBottom(pre)) scrollView.scrolled(false);
}

const scrollView = new ScrollView({
  load: () => {
    const name = state.current;
    const id = state.currentId;
    if (name === null) return Promise.reject(new Error('no session'));
    return api.history(name, id);
  },
  showLoading: () => {
    syncCopyTextFont();
    const pre = $('copyText');
    pre.textContent = '讀取中…';
    $('copyView').classList.remove('hidden');
    focusTermFromViewIfDesktop();
  },
  show: (text) => {
    syncCopyTextFont();
    const pre = $('copyText');
    pre.textContent = text;
    $('copyView').classList.remove('hidden');
    pre.scrollTop = Math.max(0, pre.scrollHeight - pre.clientHeight);
  },
  hide: () => {
    $('copyView').classList.add('hidden');
    wheelAcc.reset();
  },
  scrollBy: (dir, lines) => {
    const pre = $('copyText');
    const dy = lines * cellHeight();
    pre.scrollTop += dir === 'up' ? -dy : dy;
    if (!isAtBottom(pre)) scrollView.scrolled(false);
  },
  sendWheel: (dir, n) => conn.sendWheel(dir, n),
  focusTerm: focusTermFromViewIfDesktop,
  onLoading: (loading) => {
    $('historyBtn').disabled = loading;
  },
  onError: (e) => {
    if (isAuthError(e)) { showLogin(); return; }
    if (e && e.status === 404) { showListOrEmpty('session 已結束'); return; }
    setNotice('無法取得歷史');
  },
  hasSelection: hasViewSelection,
  isMouseDown: () => viewMouseDown,
});

const wheelAcc = new ScrollAccumulator((dir, n) => scrollView.wheel(dir, n));
const touchScroller = new TouchScroller(wheelAcc, cellHeight);

// Listeners only on #term (history overlay and empty state are siblings: native scroll/selection kept).
// touchstart / touchend never preventDefault (tap -> focus keeps working); touchmove always does.
function setupTouchScroll(el) {
  const t0 = (e) => e.touches[0] || e.changedTouches[0];
  el.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    touchScroller.start(e.touches.length, t ? t.clientX : 0, t ? t.clientY : 0);
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    const t = t0(e);
    if (touchScroller.move(e.touches.length, t.clientX, t.clientY) && e.cancelable) e.preventDefault();
  }, { passive: false });
  el.addEventListener('touchend', (e) => touchScroller.end(e.touches.length), { passive: true });
  el.addEventListener('touchcancel', (e) => touchScroller.cancel(e.touches.length > 0), { passive: true });
}

let fitQueued = false;
function scheduleFit() {
  if (fitQueued) return;
  fitQueued = true;
  requestAnimationFrame(() => { fitQueued = false; doFit(); });
}

function doFit() {
  const term = state.term;
  if (!term || $('app').classList.contains('hidden')) return;
  try {
    state.fit.fit();
  } catch { /* container not measurable yet */ }
  syncCopyTextFont();
  conn.sendResize(term.cols, term.rows);
}

function setupViewport() {
  const root = document.documentElement.style;
  const vv = window.visualViewport;
  const update = () => {
    if (vv) {
      root.setProperty('--vh', `${vv.height}px`);
      root.setProperty('--vtop', `${vv.offsetTop}px`);
    }
    scheduleFit();
  };
  window.addEventListener('resize', update);
  if (vv) {
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    update();
  }
  new ResizeObserver(scheduleFit).observe($('termWrap'));
}

/* ------------------------------------------------------------- connection */

function onStatus(s) {
  const dot = $('dot');
  const banner = $('banner');
  dot.classList.toggle('warn', s === 'connecting' || s === 'retrying');
  dot.classList.toggle('err', s === 'failed');
  let text = '';
  if (s === 'retrying') text = '重新連線中…';
  else if (s === 'failed') text = `${MSG_UNREACHABLE}｜重新連線中…`;
  banner.textContent = text;
  banner.classList.toggle('failed', s === 'failed');
  banner.classList.toggle('hidden', !text);
  scheduleFit();
}

function onCurrentRenamed(newName, newId) {
  if (!newName || state.current === null) return;
  const oldName = state.current;
  const oldId = state.currentId;
  state.current = newName;
  lsSet(LAST_KEY, newName);
  if (newId !== undefined) {
    state.currentId = newId || null;
    if (state.currentId) lsSet(LAST_ID_KEY, state.currentId);
    else lsDel(LAST_ID_KEY);
  }
  // A reconnect that found the name under another id: the old session is gone.
  if (oldId && newId && newId !== oldId) {
    const shown = $('notice').textContent;
    if (!noticeKept) setNotice(MSG_REPLACED);
    // A loss warning stays: both facts, kept as long as a new warning.
    else if (!shown.endsWith(MSG_REPLACED)) setNotice(`${shown}；${MSG_REPLACED}`, { keep: true });
  }
  setHeaderSession(newName);
  const item = (oldId ? state.sessions.find((s) => s.id === oldId) : null)
    || state.sessions.find((s) => s.name === oldName);
  if (item) {
    item.name = newName;
    if (newId !== undefined) item.id = newId || null;
    renderSessions();
  }
}

const conn = new Connection({
  api,
  getSize: () => (state.term ? { cols: state.term.cols, rows: state.term.rows } : { cols: 80, rows: 24 }),
  onData: (bytes) => state.term && state.term.write(bytes),
  onReset: () => state.term && state.term.reset(),
  onStatus,
  onAuthLost: () => showLogin(),
  onGone: (msg) => showListOrEmpty(msg),
  onScrollback: () => { if (state.current !== null) scrollView.openFromWheel(); },
  onSession: (name, id) => onCurrentRenamed(name, id),
  onSendLost: (name) => setNotice(msgSendLost(name), { keep: true }),
  onHold: (held) => {
    if (held) setNotice(MSG_SEND_WAIT, { ms: 0 });
    else if ($('notice').textContent === MSG_SEND_WAIT) setNotice('');
  },
});

function attach(name, id) {
  const sess = (id ? state.sessions.find((s) => s.id === id) : null)
    || state.sessions.find((s) => s.name === name);
  const resolvedId = id ?? (sess && sess.id ? sess.id : null);
  state.current = name;
  state.currentId = resolvedId;
  lsSet(LAST_KEY, name);
  if (resolvedId) lsSet(LAST_ID_KEY, resolvedId);
  else lsDel(LAST_ID_KEY);
  if (!noticeKept) setNotice('');
  setHeaderSession(name);
  updateEmpty();
  closeDrawer();
  viewMouseDown = false;
  swallowEscUp = false;
  scrollView.reset();
  wheelAcc.reset();
  touchScroller.cancel(false);
  ensureTerm();
  state.term.reset();
  doFit();
  conn.attach(name, resolvedId);
  focusTermIfDesktop();
}

function detachCurrent() {
  conn.detach();
  $('banner').classList.add('hidden');
  if (state.current !== null && lsGet(LAST_KEY) === state.current) lsDel(LAST_KEY);
  if (state.currentId !== null && lsGet(LAST_ID_KEY) === state.currentId) lsDel(LAST_ID_KEY);
  state.current = null;
  state.currentId = null;
  state.closing = null;
  state.renaming = null;
  viewMouseDown = false;
  swallowEscUp = false;
  wheelAcc.reset();
  touchScroller.cancel(false);
  if (state.term) state.term.reset();
  scrollView.reset();
  setHeaderSession(null);
  updateEmpty();
}

// Detach, refresh the list; show the drawer list or the empty state.
async function showListOrEmpty(msg) {
  detachCurrent();
  try {
    state.sessions = await api.sessions();
  } catch (e) {
    if (isAuthError(e)) return showLogin();
    state.sessions = [];
  }
  setHeaderSession(null);
  updateEmpty();
  if (msg && !noticeKept) setNotice(msg);
  if (state.sessions.length) openDrawer();
  else closeDrawer();
}

/* ------------------------------------------------------------------- boot */

async function boot() {
  clearTimeout(state.bootTimer);
  state.bootTimer = null;
  let me;
  let list;
  try {
    me = await api.me();
    list = await api.sessions();
  } catch (e) {
    if (isAuthError(e)) return showLogin();
    // Cannot reach the backend at all: keep retrying with backoff.
    showView('app');
    onStatus('failed');
    state.bootTimer = setTimeout(boot, backoffDelay(state.bootAttempt++));
    return;
  }
  state.bootAttempt = 0;
  $('pq').textContent = me && me.pq ? me.pq : '';
  $('micBtn').hidden = !voiceSupported(me);
  state.sessions = list;
  showView('app');
  ensureTerm();
  onStatus('connected');
  $('banner').classList.add('hidden');
  const wanted = pendingSession;
  pendingSession = null;
  if (wanted !== null) {
    const found = list.find((s) => s.name === wanted);
    if (found) {
      attach(found.name, found.id || null);
    } else {
      state.current = null;
      state.currentId = null;
      setHeaderSession(null);
      updateEmpty();
      setNotice(`找不到 session「${wanted}」`);
      openDrawer();
    }
    return;
  }
  const lastId = lsGet(LAST_ID_KEY);
  const last = lsGet(LAST_KEY);
  const found = (lastId ? list.find((s) => s.id === lastId) : null)
    || (last !== null ? list.find((s) => s.name === last) : null);
  if (found) {
    attach(found.name, found.id || null);
  } else {
    state.current = null;
    state.currentId = null;
    setHeaderSession(null);
    updateEmpty();
    if (list.length) openDrawer();
  }
}

/* ----------------------------------------------------------------- drawer */

function renderSessions() {
  if (dragState) {
    pendingRender = true;
    return;
  }
  pendingRender = false;
  const box = $('sessList');
  box.replaceChildren();
  if (!state.sessions.length) {
    const d = document.createElement('div');
    d.className = 'sess-empty';
    d.textContent = '目前沒有 session';
    box.appendChild(d);
    return;
  }
  for (const s of state.sessions) {
    const isCur = state.currentId && s.id ? s.id === state.currentId : s.name === state.current;
    const row = document.createElement('div');
    row.className = 'sess' + (isCur ? ' cur' : '');
    const handle = document.createElement('span');
    handle.className = 'handle';
    handle.title = '拖曳排序';
    handle.setAttribute('aria-label', '拖曳排序');
    handle.textContent = '≡';
    handle.addEventListener('click', (e) => e.stopPropagation());
    handle.addEventListener('pointerdown', (e) => startDrag(e, row, handle));
    const meta = document.createElement('div');
    meta.className = 'meta';
    const n = document.createElement('div');
    n.textContent = s.name;
    const info = document.createElement('div');
    info.textContent = `${s.windows} 視窗` + (s.others > 0 ? ` · 另有 ${s.others} 個裝置連線中` : '');
    meta.append(n, info);
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'rename';
    rename.title = '改名 session';
    rename.textContent = '改名';
    rename.addEventListener('click', (e) => { e.stopPropagation(); openRename(s); });
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'close';
    close.title = '關閉 session';
    close.textContent = '關閉';
    close.addEventListener('click', (e) => { e.stopPropagation(); askClose(s); });
    row.addEventListener('click', () => {
      if (isCur) closeDrawer();
      else attach(s.name, s.id || null);
    });
    row.append(handle, meta, rename, close);
    box.appendChild(row);
  }
}

function updateDragPosition(clientY) {
  if (!dragState) return;
  dragState.lastY = clientY;
  const rects = dragState.rows.map((el) => el.getBoundingClientRect());
  const idx = dropIndex(rects, clientY);
  dragState.to = idx;
  const { rows, dropLine } = dragState;
  if (!rows.length) return;
  let top;
  if (idx <= 0) top = rows[0].offsetTop;
  else if (idx >= rows.length) top = rows[rows.length - 1].offsetTop + rows[rows.length - 1].offsetHeight - 2;
  else top = rows[idx].offsetTop - 1;
  dropLine.style.top = `${top}px`;
}

function tickDragScroll() {
  if (!dragState) return;
  const box = $('sessList');
  const r = box.getBoundingClientRect();
  const y = dragState.lastY;
  let delta = 0;
  if (y < r.top + DRAG_EDGE_PX) {
    const ratio = Math.min(1, (r.top + DRAG_EDGE_PX - y) / DRAG_EDGE_PX);
    delta = -Math.ceil(DRAG_SCROLL_STEP * Math.max(0.25, ratio));
  } else if (y > r.bottom - DRAG_EDGE_PX) {
    const ratio = Math.min(1, (y - (r.bottom - DRAG_EDGE_PX)) / DRAG_EDGE_PX);
    delta = Math.ceil(DRAG_SCROLL_STEP * Math.max(0.25, ratio));
  }
  if (delta !== 0) {
    const before = box.scrollTop;
    box.scrollTop += delta;
    if (box.scrollTop !== before) updateDragPosition(dragState.lastY);
  }
  dragState.rafId = requestAnimationFrame(tickDragScroll);
}

function cleanupDrag() {
  const d = dragState;
  if (!d) return null;
  dragState = null;
  if (d.rafId) cancelAnimationFrame(d.rafId);
  d.row.classList.remove('dragging');
  d.dropLine.remove();
  d.handle.removeEventListener('pointermove', d.onMove);
  d.handle.removeEventListener('pointerup', d.onUp);
  d.handle.removeEventListener('pointercancel', d.onCancel);
  d.handle.removeEventListener('lostpointercapture', d.onCancel);
  try {
    if (d.handle.hasPointerCapture(d.pointerId)) d.handle.releasePointerCapture(d.pointerId);
  } catch { /* ignore */ }
  return d;
}

function cancelDrag() {
  const d = cleanupDrag();
  if (d && pendingRender) renderSessions();
}

async function finishDrag() {
  const d = cleanupDrag();
  if (!d) return;
  const next = moveItem(d.items, d.from, d.to);
  const changed = next.some((s, i) => s !== d.items[i]);
  if (!changed) {
    if (pendingRender) renderSessions();
    return;
  }
  const prev = state.sessions;
  state.sessions = next;
  renderSessions();
  if (!next.every((s) => s.id)) {
    state.sessions = prev;
    renderSessions();
    setNotice(MSG_OLD_SERVER);
    return;
  }
  const ids = next.map((s) => s.id);
  const seq = ++orderSaveSeq;
  try {
    await api.saveSessionOrder(ids);
  } catch (e) {
    if (isAuthError(e)) return showLogin();
    if (seq === orderSaveSeq) {
      const byId = new Map(state.sessions.map((s) => [s.id, s]));
      state.sessions = prev.map((s) => byId.get(s.id) || s);
      renderSessions();
    }
    setNotice('順序沒有儲存，請再試一次');
  }
}

function startDrag(e, row, handle) {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (dragState) return;
  e.preventDefault();
  e.stopPropagation();
  if (!state.sessions.every((x) => x.id)) {
    setNotice(MSG_OLD_SERVER);
    return;
  }
  const box = $('sessList');
  const rows = [...box.querySelectorAll('.sess')];
  const from = rows.indexOf(row);
  if (from < 0) return;
  const dropLine = document.createElement('div');
  dropLine.className = 'drop-line';
  box.appendChild(dropLine);
  row.classList.add('dragging');
  try { handle.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }

  const onMove = (ev) => {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    ev.preventDefault();
    updateDragPosition(ev.clientY);
  };
  const onUp = (ev) => {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    ev.preventDefault();
    updateDragPosition(ev.clientY);
    finishDrag();
  };
  const onCancel = (ev) => {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    cancelDrag();
  };

  dragState = {
    pointerId: e.pointerId,
    handle,
    row,
    rows,
    items: state.sessions.slice(),
    from,
    to: from,
    lastY: e.clientY,
    dropLine,
    rafId: 0,
    onMove,
    onUp,
    onCancel,
  };
  handle.addEventListener('pointermove', onMove);
  handle.addEventListener('pointerup', onUp);
  handle.addEventListener('pointercancel', onCancel);
  handle.addEventListener('lostpointercapture', onCancel);
  updateDragPosition(e.clientY);
  dragState.rafId = requestAnimationFrame(tickDragScroll);
}

async function refreshSessions() {
  try {
    const list = await api.sessions();
    if (!dragState) state.sessions = list;
  } catch (e) {
    if (isAuthError(e)) { showLogin(); return false; }
  }
  return true;
}

async function openDrawer() {
  updateFontControl();
  renderSessions();
  $('drawer').classList.remove('hidden');
  $('scrim').classList.remove('hidden');
  if (await refreshSessions()) {
    renderSessions();
    updateEmpty();
  }
}

function closeDrawer() {
  cancelDrag();
  $('drawer').classList.add('hidden');
  $('scrim').classList.add('hidden');
}

function openModal(id) { $(id).classList.remove('hidden'); }
function closeModal(id) { $(id).classList.add('hidden'); }

function openRename(sess) {
  if (!sess.id) {
    setNotice(MSG_OLD_SERVER);
    return;
  }
  state.renaming = { name: sess.name, id: sess.id };
  $('renameTitle').textContent = `改名 session「${sess.name}」`;
  $('renameName').value = sess.name;
  $('renameErr').classList.add('hidden');
  openModal('renameModal');
  $('renameName').focus();
  $('renameName').select();
}

async function doRename() {
  const target = state.renaming;
  if (!target) return;
  if (!target.id) {
    closeModal('renameModal');
    state.renaming = null;
    setNotice(MSG_OLD_SERVER);
    return;
  }
  const name = $('renameName').value.trim();
  const err = $('renameErr');
  const fail = (m) => { err.textContent = m; err.classList.remove('hidden'); };
  if (!NAME_RE.test(name)) return fail('名稱只能用英數、底線、連字號，最長 32 字');
  $('renameOk').disabled = true;
  try {
    const r = await api.renameSession(target.name, target.id, name);
    const newName = (r && r.name) || name;
    closeModal('renameModal');
    state.renaming = null;
    const item = state.sessions.find((s) => s.id === target.id)
      || state.sessions.find((s) => s.name === target.name);
    if (item) item.name = newName;
    const isCurrent = state.currentId === target.id || state.current === target.name;
    if (isCurrent) {
      conn.name = newName;
      onCurrentRenamed(newName);
    } else {
      renderSessions();
    }
  } catch (e) {
    if (isAuthError(e)) return showLogin();
    if (e && e.status === 400) {
      fail('名稱只能用英數、底線、連字號，最長 32 字');
    } else if (e && e.status === 409) {
      fail('已經有同名的 session');
    } else if (e && e.status === 404) {
      closeModal('renameModal');
      state.renaming = null;
      setNotice('這個 session 已經不存在');
      if (await refreshSessions()) {
        renderSessions();
        updateEmpty();
      }
    } else {
      fail(e && e.status ? `改名失敗（${e.status}）` : MSG_UNREACHABLE);
    }
  } finally {
    $('renameOk').disabled = false;
  }
}

function askClose(sess) {
  state.closing = { name: sess.name, id: sess.id || null };
  $('closeTitle').textContent = `關閉 session「${sess.name}」？`;
  openModal('closeModal');
}

async function doClose() {
  const target = state.closing;
  closeModal('closeModal');
  if (!target) return;
  state.closing = null;
  try {
    await api.deleteSession(target.name, target.id);
  } catch (e) {
    if (isAuthError(e)) return showLogin();
    if (e && e.status === 409) {
      if (await refreshSessions()) {
        renderSessions();
        updateEmpty();
      }
      setNotice('清單已經變動，沒有關閉任何 session，請再確認一次');
      return;
    }
    setNotice('關閉失敗，請稍後再試');
    return;
  }
  const wasCurrent = target.id && state.currentId
    ? state.currentId === target.id
    : target.name === state.current;
  if (wasCurrent) detachCurrent(); // never auto-create a replacement
  if (!(await refreshSessions())) return;
  setHeaderSession(state.current);
  updateEmpty();
  renderSessions();
  if (!state.sessions.length) closeDrawer(); // empty state (never auto-create)
}

/* ------------------------------------------------------------ new session */

function openNew() {
  closeDrawer();
  $('newName').value = '';
  $('newErr').classList.add('hidden');
  openModal('newModal');
  $('newName').focus();
}

async function createSession() {
  const name = $('newName').value.trim();
  const err = $('newErr');
  const fail = (m) => { err.textContent = m; err.classList.remove('hidden'); };
  if (name !== '' && !NAME_RE.test(name)) return fail('名稱只能用英數、底線、連字號，最長 32 字');
  $('newOk').disabled = true;
  try {
    const r = await api.createSession(name);
    closeModal('newModal');
    const id = r && r.id ? r.id : null;
    state.sessions = state.sessions.concat([{ id, name: r.name, windows: 1, others: 0 }]);
    attach(r.name, id);
  } catch (e) {
    if (isAuthError(e)) return showLogin();
    if (e && e.status === 400) fail('名稱不合法');
    else fail(e && e.status ? `建立失敗（${e.status}）` : MSG_UNREACHABLE);
  } finally {
    $('newOk').disabled = false;
  }
}

/* ---------------------------------------------------------------- history */

function openHistory() {
  if (state.current === null) { setNotice('請先選擇 session'); return; }
  scrollView.openFromButton();
}

/* ------------------------------------------------------------- fullscreen */

const fsEnabled = () => document.fullscreenEnabled || document.webkitFullscreenEnabled;
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function toggleFullscreen() {
  const el = document.documentElement;
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  } else if (el.requestFullscreen || el.webkitRequestFullscreen) {
    const p = (el.requestFullscreen || el.webkitRequestFullscreen).call(el);
    if (p && p.catch) p.catch(() => {});
  }
}

/* ----------------------------------------------------------------- wiring */

// Key-bar buttons never take focus (keeps the iOS keyboard open).
// The action fires on pointerup (pointercancel = the user started scrolling the bar, so no key).
function noFocus(el, handler) {
  el.addEventListener('pointerdown', (e) => e.preventDefault());
  el.addEventListener('mousedown', (e) => e.preventDefault());
  if (handler) el.addEventListener('pointerup', (e) => { e.preventDefault(); handler(e); });
}

function setupKeys() {
  for (const b of document.querySelectorAll('#keys button')) {
    noFocus(b, () => {
      const seq = keySequence(b.dataset.k);
      if (seq !== null) {
        scrollView.typed();
        conn.send(seq);
      }
    });
  }
}

function setupCompose() {
  const cin = $('cin');
  const grow = () => { cin.style.height = '38px'; cin.style.height = Math.min(cin.scrollHeight, 120) + 'px'; };
  const submit = () => {
    // Enter in the textarea is a plain newline; only the 送出 button gets here.
    const text = cin.value;
    if (text === '') {
      if (!conn.isOpen) {
        setNotice('尚未連線');
        return;
      }
      scrollView.typed();
      submitCompose('', (d) => conn.send(d), (t) => state.term && state.term.paste(t));
      return;
    }
    if (!conn.isOpen) {
      setNotice('尚未連線，文字已保留在輸入框');
      return;
    }
    scrollView.typed();
    copier.fromUser(text, 'send');
    submitCompose(text, (d) => conn.send(d), (t) => state.term && state.term.paste(t));
    cin.value = '';
    grow();
  };
  cin.addEventListener('input', grow);
  $('compose').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  noFocus($('sendBtn')); // keep focus in the textarea; click still submits the form
  $('micBtn').addEventListener('click', () => { voice.toggle(); });
  $('voiceRetry').addEventListener('click', () => { voice.retry(); });
  $('voiceSens').addEventListener('click', () => { voice.cycleSensitivity(); });
}

const voice = new VoiceController({
  recorderFactory: createBrowserRecorder,
  postAudio: (blob, signal, sens) => postAudio(voiceTranscribeUrl(sens), blob, undefined, signal),
  onState: (s) => {
    const btn = $('micBtn');
    const rec = s === 'recording';
    btn.classList.toggle('recording', rec);
    btn.disabled = false;
    btn.textContent = rec ? '■' : '🎤';
    const label = rec ? '停止錄音' : '語音輸入';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  },
  onStatus: (st) => {
    const bar = $('voiceStatus');
    const msg = $('voiceMsg');
    const retry = $('voiceRetry');
    const sensBtn = $('voiceSens');
    sensBtn.hidden = !(st && st.kind === 'recording');
    if (st && st.kind === 'recording') sensBtn.textContent = `靈敏度：${st.sensLabel}`;
    if (!st) {
      bar.hidden = true;
      msg.textContent = '';
      retry.hidden = true;
      bar.classList.remove('recording', 'error');
    } else {
      bar.hidden = false;
      msg.textContent = st.text;
      retry.hidden = !st.retry;
      bar.classList.toggle('recording', st.kind === 'recording');
      bar.classList.toggle('error', st.kind === 'error');
    }
    scheduleFit();
  },
  onTranscript: (text) => {
    const cin = $('cin');
    const oldLen = cin.value.length;
    const keepCaret = document.activeElement === cin
      && (cin.selectionStart !== oldLen || cin.selectionEnd !== oldLen);
    const selStart = cin.selectionStart;
    const selEnd = cin.selectionEnd;
    const selDir = cin.selectionDirection;
    cin.value = appendText(cin.value, text);
    if (keepCaret) {
      cin.setSelectionRange(selStart, selEnd, selDir);
    } else {
      const end = cin.value.length;
      cin.selectionStart = end;
      cin.selectionEnd = end;
    }
    cin.dispatchEvent(new Event('input'));
  },
  onAuthLost: () => showLogin(),
});

function setupLogin() {
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('loginBtn');
    btn.disabled = true;
    setLoginError('');
    try {
      const { status, data } = await api.login($('pw').value);
      if (status === 204) {
        $('pw').value = '';
        state.bootAttempt = 0;
        await boot();
        return;
      }
      if (status === 401) {
        const n = data && Number.isFinite(data.remaining) ? data.remaining : 0;
        setLoginError(`密碼錯誤（剩餘 ${n} 次）`);
      } else if (status === 429) {
        const s = data && Number(data.retry_after_s) > 0 ? Number(data.retry_after_s) : 60;
        setLoginError(`錯誤次數過多，請 ${Math.max(1, Math.ceil(s / 60))} 分鐘後再試`);
      } else {
        setLoginError(`登入失敗（${status}）`);
      }
    } catch {
      setLoginError(MSG_UNREACHABLE);
    }
    btn.disabled = false;
  });
}

function setupUi() {
  $('menuBtn').addEventListener('click', openDrawer);
  $('scrim').addEventListener('click', closeDrawer);
  $('themeBtn').addEventListener('click', toggleTheme);
  applyTheme(currentTheme, { doc: document }); // normally already done by theme-init.js
  updateThemeBtn();
  $('historyBtn').addEventListener('click', openHistory);
  // Pressing a button of the view never moves the focus (from a field or the terminal).
  for (const id of ['historyBtn', 'copyDoneBtn']) noFocus($(id));
  $('copyDoneBtn').addEventListener('click', () => scrollView.back());
  $('copyText').addEventListener('scroll', () => scrollView.scrolled(isAtBottom($('copyText'))), { passive: true });
  $('newBtn').addEventListener('click', openNew);
  $('emptyNew').addEventListener('click', openNew);
  $('emptyList').addEventListener('click', openDrawer);
  $('newCancel').addEventListener('click', () => closeModal('newModal'));
  $('newForm').addEventListener('submit', (e) => { e.preventDefault(); createSession(); });
  $('renameCancel').addEventListener('click', () => { state.renaming = null; closeModal('renameModal'); });
  $('renameForm').addEventListener('submit', (e) => { e.preventDefault(); doRename(); });
  $('closeCancel').addEventListener('click', () => { state.closing = null; closeModal('closeModal'); });
  $('closeOk').addEventListener('click', doClose);
  updateFontControl();
  $('fontDec').addEventListener('click', () => applyFontSize(currentFontSize - 1, true));
  $('fontInc').addEventListener('click', () => applyFontSize(currentFontSize + 1, true));
  const onShortDesktopChange = () => {
    const next = resolveFontSize(lsGet(FONT_KEY), shortDesktopMQ.matches);
    applyFontSize(next, false);
    scheduleFit();
  };
  if (shortDesktopMQ.addEventListener) shortDesktopMQ.addEventListener('change', onShortDesktopChange);
  else if (shortDesktopMQ.addListener) shortDesktopMQ.addListener(onShortDesktopChange);
  $('logoutBtn').addEventListener('click', async () => {
    voice.reset();
    try { await api.logout(); } catch { /* go to login regardless */ }
    showLogin();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('renameModal').classList.contains('hidden')) { state.renaming = null; closeModal('renameModal'); return; }
    if (!$('newModal').classList.contains('hidden')) { closeModal('newModal'); return; }
    if (!$('closeModal').classList.contains('hidden')) { state.closing = null; closeModal('closeModal'); return; }
    closeDrawer();
  });

  if (fsEnabled() && !isStandalone()) {
    const fs = $('fsBtn');
    fs.classList.remove('hidden');
    fs.addEventListener('click', toggleFullscreen);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wake();
  });
  window.addEventListener('online', wake);
  window.addEventListener('beforeunload', (e) => {
    if (!conn.sendPending) return;
    e.preventDefault();
    e.returnValue = ''; // older browsers
  });
}

function wake() {
  if (state.current !== null) conn.wake();
  else if (state.bootTimer && !$('app').classList.contains('hidden')) boot();
}

function renderCopyToast(view) {
  const el = $('copyToast');
  if (!view) {
    el.classList.add('hidden');
    $('copyToastMsg').textContent = '';
    $('copyToastBtn').classList.add('hidden');
    $('copyToastClose').classList.add('hidden');
    return;
  }
  $('copyToastMsg').textContent = view.text;
  $('copyToastBtn').classList.toggle('hidden', !view.button);
  $('copyToastClose').classList.toggle('hidden', !view.button);
  el.classList.remove('hidden');
}

const copier = new Copier({
  write: (text) => navigator.clipboard.writeText(text),
  isVisible: () => document.visibilityState === 'visible',
  hasFocus: () => document.hasFocus(),
  render: renderCopyToast,
});

function setupClipboard() {
  for (const ev of ['keydown', 'pointerdown', 'pointerup', 'paste']) {
    document.addEventListener(ev, () => copier.touch(), { capture: true, passive: true });
  }
  noFocus($('copyToast'));
  $('copyToastBtn').addEventListener('click', () => copier.retry());
  $('copyToastClose').addEventListener('click', () => copier.dismiss());

  let selSource = null;
  $('term').addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') selSource = 'term';
  });
  $('copyView').addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') {
      selSource = 'copyView';
      viewMouseDown = true;
    }
  });
  // What a press in the view started with, read before the browser blurs the field.
  let press = null;
  $('copyView').addEventListener('pointerdown', (e) => {
    press = { field: focusedField(), tap: e.pointerType === 'touch' && !hasViewSelection() };
  });
  document.addEventListener('pointercancel', () => {
    selSource = null;
    viewMouseDown = false;
    press = null;
  });
  window.addEventListener('blur', () => {
    selSource = null;
    viewMouseDown = false;
    press = null;
  });
  // A finger tap in the view gives the focus back to the field, else to the terminal
  // (keyboard, dictation); the view stays open. A scroll or a long press fires no click;
  // without a field, a tap on a selection only clears it. A mouse press ends at pointerup.
  $('copyView').addEventListener('click', (e) => {
    const p = press;
    press = null;
    if (!p || e.target.closest('button')) return;
    if (p.field || (p.tap && !hasViewSelection())) focusAfterPress(p.field);
  });
  document.addEventListener('pointerup', (e) => {
    if (e.pointerType === 'mouse') viewMouseDown = false;
    if (!selSource) return;
    const src = selSource;
    selSource = null;
    if (e.pointerType !== 'mouse') return;
    let field = null;
    if (src === 'copyView') {
      field = press && press.field;
      press = null;
    }
    setTimeout(() => {
      if (src === 'term') {
        const text = state.term ? state.term.getSelection() : '';
        if (text) copier.fromUser(text, 'select');
      } else {
        const text = hasViewSelection() ? window.getSelection().toString() : '';
        if (text) copier.fromUser(text, 'select');
        // Give the focus back after the copy; without a field the terminal gets it, so IME typing is not lost (P21).
        focusAfterPress(field);
      }
    }, 0);
  });
}

setupUi();
setupClipboard();
setupKeys();
setupCompose();
setupLogin();
setupViewport();
boot();
