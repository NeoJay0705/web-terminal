// Scrolled history view state machine and key classifier (R2, R4). No DOM access.

export const SCROLLBACK_QUIET_MS = 300;

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);
const SCROLL_KEYS = new Set([
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'PageUp', 'PageDown', 'Home', 'End',
]);

// Classify a keyboard event while the scrolled view is opening or open.
// Evaluated in order:
// 1. Standalone modifiers or any Cmd combination except Cmd+ArrowLeft/Right -> 'ignore'
// 2. Navigation / scroll keys (arrows, PgUp/PgDn, Home/End, Cmd+ArrowLeft/Right) -> 'scroll'
// 3. Escape -> 'back'
// 4. Everything else (characters, Enter, Backspace, Tab, Ctrl combos, IME 229) -> 'typed'
export function viewKey(e) {
  if (!e) return 'ignore';
  if (e.isComposing || e.keyCode === 229) return 'typed';
  const key = e.key;
  const isCmdEdge = !!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
    && (key === 'ArrowLeft' || key === 'ArrowRight');
  if (MODIFIER_KEYS.has(key) || (e.metaKey && !isCmdEdge)) return 'ignore';
  if (isCmdEdge || (!e.ctrlKey && !e.altKey && SCROLL_KEYS.has(key))) return 'scroll';
  if (key === 'Escape' && !e.ctrlKey && !e.altKey) return 'back';
  return 'typed';
}

// States: 'live' | 'opening' | 'open'.
// opts: load() -> Promise<string>, show(text), showLoading(), hide(),
//       scrollBy(dir, lines), sendWheel(dir, n), focusTerm(), onError(err),
//       onLoading(loading), hasSelection() -> bool, isMouseDown() -> bool,
//       now() -> ms, quietMs.
export class ScrollView {
  constructor(opts = {}) {
    this.load = opts.load;
    this.show = opts.show || (() => {});
    this.showLoading = opts.showLoading || (() => {});
    this.hide = opts.hide || (() => {});
    this.scrollBy = opts.scrollBy || (() => {});
    this.sendWheel = opts.sendWheel || (() => {});
    this.focusTerm = opts.focusTerm || (() => {});
    this.onError = opts.onError || (() => {});
    this.onLoading = opts.onLoading || (() => {});
    this.hasSelection = opts.hasSelection || (() => false);
    this.isMouseDown = opts.isMouseDown || (() => false);
    this.now = opts.now || (() => Date.now());
    this.quietMs = opts.quietMs ?? SCROLLBACK_QUIET_MS;

    this.state = 'live';
    this.seq = 0;
    this.source = null; // 'wheel' | 'button' | null
    this.pendingSteps = 0;
    this.scrolledUp = false;
    this.quietUntil = 0;
  }

  get isActive() {
    return this.state !== 'live';
  }

  openFromWheel() {
    if (this.state !== 'live') return;
    if (this.quietUntil > 0) {
      if (this.now() < this.quietUntil) return;
      this.quietUntil = 0;
    }
    this._startLoad('wheel');
  }

  openFromButton() {
    if (this.state !== 'live') return;
    this.quietUntil = 0;
    this._startLoad('button');
  }

  wheel(dir, n) {
    if ((dir !== 'up' && dir !== 'down') || !(n > 0)) return;
    if (this.state === 'live') {
      if (this.quietUntil > 0) {
        const t = this.now();
        if (t < this.quietUntil) this.quietUntil = t + this.quietMs;
        else this.quietUntil = 0;
      }
      this.sendWheel(dir, n);
      return;
    }
    if (this.state === 'opening') {
      this.pendingSteps = Math.max(0, this.pendingSteps + (dir === 'up' ? n : -n));
      return;
    }
    this.scrollBy(dir, n);
  }

  scrolled(atBottom) {
    if (this.state !== 'open') return;
    if (!atBottom) {
      this.scrolledUp = true;
      return;
    }
    if (!this.scrolledUp || this.hasSelection() || this.isMouseDown()) return;
    this._close(true);
  }

  typed() {
    if (this.state === 'live') return;
    this._close(true);
  }

  back() {
    if (this.state === 'live') return;
    this._close(true);
  }

  reset() {
    this.quietUntil = 0;
    if (this.state === 'live') return;
    this._close(false);
  }

  _startLoad(source) {
    const seq = ++this.seq;
    this.state = 'opening';
    this.source = source;
    this.pendingSteps = 0;
    this.scrolledUp = false;
    this.onLoading(true);
    if (source === 'button') this.showLoading();

    let p;
    try {
      p = this.load();
    } catch (err) {
      this._onLoadError(seq, err);
      return;
    }
    Promise.resolve(p).then(
      (text) => this._onLoadSuccess(seq, text),
      (err) => this._onLoadError(seq, err),
    );
  }

  _onLoadSuccess(seq, text) {
    if (seq !== this.seq || this.state !== 'opening') return;
    const fromWheel = this.source === 'wheel';
    const steps = Math.max(1, this.pendingSteps);
    this.state = 'open';
    this.pendingSteps = 0;
    this.scrolledUp = false;
    this.onLoading(false);
    this.show(text);
    if (fromWheel) this.scrollBy('up', steps);
    this.focusTerm();
  }

  _onLoadError(seq, err) {
    if (seq !== this.seq || this.state !== 'opening') return;
    this.state = 'live';
    this.source = null;
    this.pendingSteps = 0;
    this.scrolledUp = false;
    this.quietUntil = this.now() + this.quietMs;
    this.onLoading(false);
    this.hide();
    this.onError(err);
  }

  _close(withQuiet) {
    const wasOpening = this.state === 'opening';
    this.seq++;
    this.state = 'live';
    this.source = null;
    this.pendingSteps = 0;
    this.scrolledUp = false;
    this.quietUntil = withQuiet ? this.now() + this.quietMs : 0;
    if (wasOpening) this.onLoading(false);
    this.hide();
  }
}
