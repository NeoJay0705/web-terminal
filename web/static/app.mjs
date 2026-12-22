import { Terminal } from './vendor/xterm.mjs';
import { FitAddon } from './vendor/addon-fit.mjs';
import { Unicode11Addon } from './vendor/addon-unicode11.mjs';
import { api, isAuthError, postAudio } from './api.mjs';
import { Connection, backoffDelay } from './connection.mjs';
import {
  ScrollAccumulator, TouchScroller, feedWheel, keySequence, lineEdgeHandler, shiftEnterHandler, submitCompose,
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
const MSG_UNREACHABLE = '無法連線（網路中斷或安全檢查未通過）';

const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };
const lsDel = (k) => { try { localStorage.removeItem(k); } catch { /* ignore */ } };

let currentTheme = loadTheme();

const state = {
  sessions: [],
  current: null,
  currentId: null,
  term: null,
  fit: null,
  closing: null,
  bootAttempt: 0,
  bootTimer: null,
};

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
  closeModal('closeModal');
  if (id === 'app') scheduleFit();
}

function showLogin(msg) {
  clearTimeout(state.bootTimer);
  voice.reset();
  copier.dismiss();
  $('micBtn').hidden = true;
  conn.detach();
  wheelAcc.reset();
  touchScroller.cancel(false);
  state.current = null;
  state.currentId = null;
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
function setNotice(msg) {
  clearTimeout(noticeTimer);
  $('notice').textContent = msg || '';
  $('notice').classList.toggle('hidden', !msg);
  if (msg) noticeTimer = setTimeout(() => setNotice(''), 6000);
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

/* --------------------------------------------------------------- terminal */

function ensureTerm() {
  if (state.term) return;
  const term = new Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    scrollback: 0, // history is tmux's; the 「歷史」 view reads it from the server
    fontSize: 13,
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
  return (term.options.fontSize || 13) * (term.options.lineHeight || 1);
}

const isFinePointer = () => matchMedia('(pointer: fine)').matches;
const focusTermIfDesktop = () => { if (isFinePointer() && state.term) state.term.focus(); };
const isAtBottom = (el) => el.scrollHeight - el.scrollTop - el.clientHeight <= 2;

function syncCopyTextFont() {
  const term = state.term;
  if (!term) return;
  const pre = $('copyText');
  pre.style.fontSize = `${term.options.fontSize || 13}px`;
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
    focusTermIfDesktop();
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
  focusTerm: focusTermIfDesktop,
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

const conn = new Connection({
  api,
  getSize: () => (state.term ? { cols: state.term.cols, rows: state.term.rows } : { cols: 80, rows: 24 }),
  onData: (bytes) => state.term && state.term.write(bytes),
  onReset: () => state.term && state.term.reset(),
  onStatus,
  onAuthLost: () => showLogin(),
  onGone: (msg) => showListOrEmpty(msg),
  onScrollback: () => { if (state.current !== null) scrollView.openFromWheel(); },
});

function attach(name, id) {
  const sess = state.sessions.find((s) => s.name === name);
  state.current = name;
  state.currentId = id ?? (sess && sess.id ? sess.id : null);
  lsSet(LAST_KEY, name);
  setNotice('');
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
  conn.attach(name);
  focusTermIfDesktop();
}

function detachCurrent() {
  conn.detach();
  $('banner').classList.add('hidden');
  if (state.current !== null && lsGet(LAST_KEY) === state.current) lsDel(LAST_KEY);
  state.current = null;
  state.currentId = null;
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
  if (msg) setNotice(msg);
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
    if (list.some((s) => s.name === wanted)) {
      attach(wanted);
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
  const last = lsGet(LAST_KEY);
  if (last !== null && list.some((s) => s.name === last)) {
    attach(last);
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
    const row = document.createElement('div');
    row.className = 'sess' + (s.name === state.current ? ' cur' : '');
    const meta = document.createElement('div');
    meta.className = 'meta';
    const n = document.createElement('div');
    n.textContent = s.name;
    const info = document.createElement('div');
    info.textContent = `${s.windows} 視窗` + (s.others > 0 ? ` · 另有 ${s.others} 個裝置連線中` : '');
    meta.append(n, info);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'close';
    close.title = '關閉 session';
    close.textContent = '關閉';
    close.addEventListener('click', (e) => { e.stopPropagation(); askClose(s.name); });
    row.addEventListener('click', () => {
      if (s.name === state.current) closeDrawer();
      else attach(s.name, s.id || null);
    });
    row.append(meta, close);
    box.appendChild(row);
  }
}

async function refreshSessions() {
  try {
    state.sessions = await api.sessions();
  } catch (e) {
    if (isAuthError(e)) { showLogin(); return false; }
  }
  return true;
}

async function openDrawer() {
  renderSessions();
  $('drawer').classList.remove('hidden');
  $('scrim').classList.remove('hidden');
  if (await refreshSessions()) {
    renderSessions();
    updateEmpty();
  }
}

function closeDrawer() {
  $('drawer').classList.add('hidden');
  $('scrim').classList.add('hidden');
}

function openModal(id) { $(id).classList.remove('hidden'); }
function closeModal(id) { $(id).classList.add('hidden'); }

function askClose(name) {
  state.closing = name;
  $('closeTitle').textContent = `關閉 session「${name}」？`;
  openModal('closeModal');
}

async function doClose() {
  const name = state.closing;
  closeModal('closeModal');
  if (name === null) return;
  state.closing = null;
  try {
    await api.deleteSession(name);
  } catch (e) {
    if (isAuthError(e)) return showLogin();
    setNotice('關閉失敗，請稍後再試');
    return;
  }
  const wasCurrent = name === state.current;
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
  $('copyDoneBtn').addEventListener('click', () => scrollView.back());
  $('copyText').addEventListener('scroll', () => scrollView.scrolled(isAtBottom($('copyText'))), { passive: true });
  $('newBtn').addEventListener('click', openNew);
  $('emptyNew').addEventListener('click', openNew);
  $('emptyList').addEventListener('click', openDrawer);
  $('newCancel').addEventListener('click', () => closeModal('newModal'));
  $('newForm').addEventListener('submit', (e) => { e.preventDefault(); createSession(); });
  $('closeCancel').addEventListener('click', () => closeModal('closeModal'));
  $('closeOk').addEventListener('click', doClose);
  $('logoutBtn').addEventListener('click', async () => {
    voice.reset();
    try { await api.logout(); } catch { /* go to login regardless */ }
    showLogin();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closeModal('newModal');
    closeModal('closeModal');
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
  document.addEventListener('pointercancel', () => {
    selSource = null;
    viewMouseDown = false;
  });
  window.addEventListener('blur', () => {
    selSource = null;
    viewMouseDown = false;
  });
  document.addEventListener('pointerup', (e) => {
    if (e.pointerType === 'mouse') viewMouseDown = false;
    if (!selSource) return;
    const src = selSource;
    selSource = null;
    if (e.pointerType !== 'mouse') return;
    setTimeout(() => {
      if (src === 'term') {
        const text = state.term ? state.term.getSelection() : '';
        if (text) copier.fromUser(text, 'select');
      } else {
        const text = hasViewSelection() ? window.getSelection().toString() : '';
        if (text) copier.fromUser(text, 'select');
        // Always return focus to the terminal after a mouse release in the view so IME typing is not lost (P21).
        if (state.term) state.term.focus();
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
