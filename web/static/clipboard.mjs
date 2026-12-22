// Pure OSC 52 parsing and clipboard-notice state (no DOM access) for node tests.

export const OSC52_MAX_B64 = 1048576; // 1 MiB of base64 characters
export const COPY_ACTIVE_MS = 5000;
export const COPY_SUCCESS_MS = 2000;

const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

// Count Unicode code points (an emoji counts as 1, not 2 UTF-16 code units).
export function charCount(text) {
  return Array.from(text).length;
}

// Parse the data payload of an OSC 52 sequence ("<selection>;<payload>").
// Returns decoded UTF-8 text, or null for read requests ("?"), empty payloads,
// payloads over 1 MiB of base64, invalid base64, or invalid UTF-8.
export function parseOsc52(data) {
  if (typeof data !== 'string') return null;
  const semi = data.indexOf(';');
  if (semi < 0) return null;
  const b64 = data.slice(semi + 1);
  if (b64 === '' || b64 === '?' || b64.length > OSC52_MAX_B64) return null;
  if (b64.length % 4 !== 0 || !B64_RE.test(b64)) return null;
  let bin;
  try {
    bin = atob(b64);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

// Clipboard write coordinator with 5 s user-activity gate for program-initiated
// copies (OSC 52) and one-click retry fallback when automatic writing is blocked.
// opts: write(text), render(view|null), now(), isVisible(), hasFocus(),
//       setTimer(fn, ms), clearTimer(id), activeMs, successMs.
export class Copier {
  constructor(opts = {}) {
    this.write = opts.write;
    this.render = opts.render || (() => {});
    this.now = opts.now || (() => Date.now());
    this.isVisible = opts.isVisible || (() => true);
    this.hasFocus = opts.hasFocus || (() => true);
    this.setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer || ((id) => clearTimeout(id));
    this.activeMs = opts.activeMs ?? COPY_ACTIVE_MS;
    this.successMs = opts.successMs ?? COPY_SUCCESS_MS;
    this.lastAction = -Infinity;
    this.seq = 0;
    this.pending = null;
    this.hideTimer = null;
  }

  touch() {
    this.lastAction = this.now();
  }

  canAutoWrite() {
    if (!this.isVisible() || !this.hasFocus()) return false;
    const elapsed = this.now() - this.lastAction;
    return elapsed >= 0 && elapsed <= this.activeMs;
  }

  clearHideTimer() {
    if (this.hideTimer !== null) {
      this.clearTimer(this.hideTimer);
      this.hideTimer = null;
    }
  }

  fromProgram(text) {
    if (!text) return;
    this.clearHideTimer();
    const seq = ++this.seq;
    this.pending = { text, kind: 'program', seq };
    if (this.canAutoWrite()) {
      this._attempt(seq, text, 'program', false);
    } else {
      this.render({ text: `尚未複製（${charCount(text)} 字）`, button: true });
    }
  }

  fromUser(text, kind = 'select') {
    if (!text) return;
    this.clearHideTimer();
    const seq = ++this.seq;
    this.pending = { text, kind, seq };
    this._attempt(seq, text, kind, false);
  }

  retry() {
    if (!this.pending) return;
    const { text } = this.pending;
    this.clearHideTimer();
    const seq = ++this.seq;
    this.pending = { text, kind: 'retry', seq };
    this._attempt(seq, text, 'retry', true);
  }

  dismiss() {
    this.clearHideTimer();
    this.seq++;
    this.pending = null;
    this.render(null);
  }

  _attempt(seq, text, kind, isRetry) {
    const onOk = () => {
      if (seq !== this.seq) return;
      this.pending = null;
      const msg = kind === 'send' ? '已複製並送出' : `已複製 ${charCount(text)} 字`;
      this.render({ text: msg, button: false });
      this.clearHideTimer();
      this.hideTimer = this.setTimer(() => {
        this.hideTimer = null;
        if (seq === this.seq) this.render(null);
      }, this.successMs);
    };

    const onFail = () => {
      if (seq !== this.seq) return;
      let msg;
      if (isRetry) msg = `瀏覽器不允許複製（${charCount(text)} 字）`;
      else if (kind === 'send') msg = '已送出，但沒有複製成功';
      else msg = `尚未複製（${charCount(text)} 字）`;
      this.render({ text: msg, button: true });
    };

    let res;
    try {
      res = this.write(text);
    } catch {
      onFail();
      return;
    }
    Promise.resolve(res).then(onOk, onFail);
  }
}
