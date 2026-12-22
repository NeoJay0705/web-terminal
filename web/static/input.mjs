// Pure input logic (no DOM access) so it can be tested with node.

// ---- key bar (C2): 14 keys, no modifiers ------------------------------------

export const KEY_ORDER = [
  'Esc', 'Tab', '↑', '↓', '←', '→', '⏎', '^C', '|', '~', '/', '-', 'PgUp', 'PgDn',
];

const SEQ = {
  Esc: '\x1b',
  Tab: '\t',
  '↑': '\x1b[A',
  '↓': '\x1b[B',
  '→': '\x1b[C',
  '←': '\x1b[D',
  '⏎': '\r',
  '^C': '\x03',
  '|': '|',
  '~': '~',
  '/': '/',
  '-': '-',
  PgUp: '\x1b[5~',
  PgDn: '\x1b[6~',
};

// Bytes for a key-bar key, or null for an unknown key.
export function keySequence(key) {
  return Object.hasOwn(SEQ, key) ? SEQ[key] : null;
}

// ---- compose box (C1) --------------------------------------------------------

// Empty string -> Enter (\r). Anything else (even newline-only / whitespace-only) -> paste, no Enter appended.
export function submitCompose(text, send, paste) {
  if (text === '') send('\r');
  else paste(text);
}

// ---- Shift+Enter (C5) --------------------------------------------------------

export function isShiftEnter(e) {
  return e.key === 'Enter' && !!e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey
    && !e.isComposing && e.keyCode !== 229;
}

// xterm custom key handler body: returns false (xterm ignores the event) for Shift+Enter;
// \n is sent once, on keydown only. All other events return true.
export function shiftEnterHandler(e, send) {
  if (!isShiftEnter(e)) return true;
  if (e.type === 'keydown') {
    e.preventDefault();
    send('\n');
  }
  return false;
}

// ---- Cmd+ArrowLeft/Right (R1) -----------------------------------------------

// xterm custom key handler body: Cmd (metaKey) only + ArrowLeft/ArrowRight
// sends Home (\x1b[H) / End (\x1b[F) once on keydown and hides keydown/keypress/keyup
// from xterm. Every other combination returns true.
export function lineEdgeHandler(e, send) {
  if (
    (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')
    || !e.metaKey || e.ctrlKey || e.altKey || e.shiftKey
    || e.isComposing || e.keyCode === 229
  ) {
    return true;
  }
  if (e.type === 'keydown') {
    e.preventDefault();
    send(e.key === 'ArrowLeft' ? '\x1b[H' : '\x1b[F');
  }
  return false;
}

// ---- live scrolling (C6) -----------------------------------------------------

export const WHEEL_MAX_N = 10;
export const WHEEL_INTERVAL_MS = 50;
export const TAP_THRESHOLD_PX = 10;

// Turns movement into wheel steps and sends {dir, n} at most once per intervalMs.
// 1 unit (cell) = 1 step. A direction change clears the sub-step remainder and any
// not-yet-sent steps of the old direction. Steps beyond maxN within one window are dropped.
// The first message after idle goes out at once; later ones wait for the window end
// (trailing flush). send(dir, n), now(), setTimer(fn, ms), clearTimer(id) are injectable.
export class ScrollAccumulator {
  constructor(send, opts = {}) {
    this.send = send;
    this.now = opts.now || (() => Date.now());
    this.setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer || ((id) => clearTimeout(id));
    this.maxN = opts.maxN || WHEEL_MAX_N;
    this.intervalMs = opts.intervalMs || WHEEL_INTERVAL_MS;
    this.dir = null; // direction of remainder / pending
    this.rem = 0; // movement not yet worth one step, in the caller's units
    this.pending = 0; // steps waiting for the window to end
    this.lastSent = -Infinity;
    this.timer = null;
  }

  // dir: 'up' | 'down'; amount > 0 and unit > 0 in the same unit (px, lines ...).
  feed(dir, amount, unit) {
    if ((dir !== 'up' && dir !== 'down') || !(amount > 0) || !(unit > 0)) return;
    if (dir !== this.dir) {
      this.dir = dir;
      this.rem = 0;
      this.pending = 0;
    }
    this.rem += amount;
    const steps = Math.floor(this.rem / unit);
    this.rem -= steps * unit;
    if (steps > 0) this.pending = Math.min(this.maxN, this.pending + steps);
    this.pump();
  }

  pump() {
    if (this.pending === 0) return;
    const wait = this.lastSent + this.intervalMs - this.now();
    if (wait <= 0) {
      this.flush();
    } else if (this.timer === null) {
      this.timer = this.setTimer(() => { this.timer = null; this.pump(); }, wait);
    }
  }

  flush() {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    const n = this.pending;
    this.pending = 0;
    this.lastSent = this.now();
    if (n > 0) this.send(this.dir, n);
  }

  // Start of a new gesture: forget the sub-step remainder only. dir and pending are kept so
  // pending steps still flush with a valid direction (feed() clears them on a direction change).
  resetRemainder() {
    this.rem = 0;
  }

  // Forget everything, including unsent steps.
  reset() {
    this.rem = 0;
    this.dir = null;
    this.pending = 0;
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }
}

// Wheel event -> accumulator. Returns true when the event contributed.
// deltaY < 0 = toward older content = 'up'. deltaMode 0 px (unit = cellHeight),
// 1 lines (unit = 1), 2 pages (rows steps per page; capped by the accumulator).
export function feedWheel(acc, e, cellHeight, rows) {
  if (e.ctrlKey || !e.deltaY) return false;
  const dir = e.deltaY < 0 ? 'up' : 'down';
  const d = Math.abs(e.deltaY);
  if (e.deltaMode === 1) acc.feed(dir, d, 1);
  else if (e.deltaMode === 2) acc.feed(dir, d * Math.max(1, rows || 1), 1);
  else acc.feed(dir, d, cellHeight);
  return true;
}

// Single-finger vertical swipe tracker. Finger moving down = 'up' (older content).
// Methods take the current touches.length and clientX/clientY (start/move). move() returns whether the
// caller should preventDefault (always, from the first move). Never prevents on start/end.
export class TouchScroller {
  constructor(acc, getCellHeight, tapPx = TAP_THRESHOLD_PX) {
    this.acc = acc;
    this.getCellHeight = getCellHeight;
    this.tapPx = tapPx;
    this.active = false;
    this.dead = false; // 2+ fingers seen: ignore until all fingers are lifted
    this.swiping = false;
    this.moved = false; // a swipe happened in the current/last gesture
    this.startX = 0;
    this.startY = 0;
    this.lastY = 0;
  }

  start(count, x, y) {
    if (count !== 1 || this.dead) {
      this.cancel(count > 1 || this.dead);
      return;
    }
    this.active = true;
    this.swiping = false;
    this.moved = false;
    this.startX = x;
    this.startY = y;
    this.lastY = y;
    this.acc.resetRemainder();
  }

  move(count, x, y) {
    if (count !== 1) this.cancel(true);
    if (!this.active) return true; // still preventDefault: #term never scrolls natively
    if (!this.swiping) {
      if (Math.hypot(x - this.startX, y - this.startY) < this.tapPx) return true;
      this.swiping = true;
      this.moved = true;
    }
    const dy = y - this.lastY;
    this.lastY = y;
    if (dy !== 0) this.acc.feed(dy > 0 ? 'up' : 'down', Math.abs(dy), this.getCellHeight());
    return true;
  }

  // remaining = touches.length after the event
  end(remaining) {
    this.active = false;
    this.swiping = false;
    if (remaining === 0) this.dead = false;
  }

  // dead: true while 2+ fingers remain (ignore until all lifted); false for a plain reset/touchcancel.
  cancel(dead = false) {
    this.active = false;
    this.swiping = false;
    this.dead = Boolean(dead);
    this.acc.resetRemainder();
  }

  // For the click that follows touchend: true (once) if the last gesture was a swipe.
  consumeSwiped() {
    const m = this.moved;
    this.moved = false;
    return m;
  }
}
