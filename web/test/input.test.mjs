import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KEY_ORDER, keySequence, submitCompose, isShiftEnter, shiftEnterHandler, lineEdgeHandler,
  ScrollAccumulator, TouchScroller, feedWheel,
  WHEEL_MAX_N, WHEEL_INTERVAL_MS, TAP_THRESHOLD_PX,
  dropIndex, moveItem, FONT_MIN, FONT_MAX, defaultFontSize, parseFontSize, resolveFontSize, clampFontSize,
} from '../static/input.mjs';
import { backoffDelay } from '../static/connection.mjs';

// ---- key bar (14 keys, no modifiers) ---------------------------------------

const PLAIN = {
  Esc: '\x1b', Tab: '\t', '↑': '\x1b[A', '↓': '\x1b[B', '←': '\x1b[D', '→': '\x1b[C',
  '⏎': '\r', '^C': '\x03', '|': '|', '~': '~', '/': '/', '-': '-', PgUp: '\x1b[5~', PgDn: '\x1b[6~',
};

test('key bar order is exactly the specified 14 keys', () => {
  assert.deepEqual(KEY_ORDER, ['Esc', 'Tab', '↑', '↓', '←', '→', '⏎', '^C', '|', '~', '/', '-', 'PgUp', 'PgDn']);
  assert.equal(KEY_ORDER.length, 14);
  assert.deepEqual(Object.keys(PLAIN).sort(), [...KEY_ORDER].sort());
});

for (const [k, seq] of Object.entries(PLAIN)) {
  test(`key bar ${k} sequence`, () => {
    assert.equal(keySequence(k), seq);
  });
}

test('no Ctrl / Alt keys; unknown keys -> null', () => {
  assert.equal(KEY_ORDER.includes('Ctrl'), false);
  assert.equal(KEY_ORDER.includes('Alt'), false);
  assert.equal(keySequence('Ctrl'), null);
  assert.equal(keySequence('Alt'), null);
  assert.equal(keySequence('constructor'), null);
});

// ---- compose box ------------------------------------------------------------

function compose(text) {
  const sent = [];
  const pasted = [];
  submitCompose(text, (d) => sent.push(d), (t) => pasted.push(t));
  return { sent, pasted };
}

test('compose: empty string sends \\r only', () => {
  assert.deepEqual(compose(''), { sent: ['\r'], pasted: [] });
});

test('compose: single line is pasted, no Enter', () => {
  assert.deepEqual(compose('ls -la'), { sent: [], pasted: ['ls -la'] });
});

test('compose: multi-line goes to the paste path without trailing \\r', () => {
  const r = compose('line1\nline2');
  assert.deepEqual(r, { sent: [], pasted: ['line1\nline2'] });
  assert.ok(!r.pasted[0].endsWith('\r'));
});

test('compose: newline-only and whitespace-only are pasted, not Enter', () => {
  assert.deepEqual(compose('\n'), { sent: [], pasted: ['\n'] });
  assert.deepEqual(compose('\n\n'), { sent: [], pasted: ['\n\n'] });
  assert.deepEqual(compose(' '), { sent: [], pasted: [' '] });
  assert.deepEqual(compose(' \t\n '), { sent: [], pasted: [' \t\n '] });
});

test('compose: single CJK / ASCII char is pasted unchanged', () => {
  assert.deepEqual(compose('中'), { sent: [], pasted: ['中'] });
  assert.deepEqual(compose('c'), { sent: [], pasted: ['c'] });
});

// ---- Shift+Enter ------------------------------------------------------------

const ev = (o = {}) => ({
  type: 'keydown', key: 'Enter', keyCode: 13, shiftKey: true, ctrlKey: false, altKey: false,
  metaKey: false, isComposing: false, preventDefault() { this.prevented = (this.prevented || 0) + 1; }, ...o,
});

test('isShiftEnter: true only for Shift+Enter alone', () => {
  assert.equal(isShiftEnter(ev()), true);
  assert.equal(isShiftEnter(ev({ shiftKey: false })), false); // plain Enter
  assert.equal(isShiftEnter(ev({ ctrlKey: true })), false);
  assert.equal(isShiftEnter(ev({ altKey: true })), false);
  assert.equal(isShiftEnter(ev({ metaKey: true })), false);
  assert.equal(isShiftEnter(ev({ key: 'a' })), false);
  assert.equal(isShiftEnter(ev({ key: 'Tab' })), false);
});

test('isShiftEnter: false while composing / keyCode 229', () => {
  assert.equal(isShiftEnter(ev({ isComposing: true })), false);
  assert.equal(isShiftEnter(ev({ keyCode: 229 })), false);
});

test('Shift+Enter handler: keydown sends \\n once and prevents default; all three events return false', () => {
  const sent = [];
  const send = (d) => sent.push(d);
  const down = ev();
  assert.equal(shiftEnterHandler(down, send), false);
  assert.equal(down.prevented, 1);
  assert.equal(shiftEnterHandler(ev({ type: 'keypress' }), send), false);
  assert.equal(shiftEnterHandler(ev({ type: 'keyup' }), send), false);
  assert.deepEqual(sent, ['\n']);
});

test('Shift+Enter handler: other events return true and send nothing', () => {
  const sent = [];
  const send = (d) => sent.push(d);
  for (const e of [ev({ shiftKey: false }), ev({ key: 'a' }), ev({ ctrlKey: true }), ev({ isComposing: true }),
    ev({ keyCode: 229 }), ev({ shiftKey: false, type: 'keyup' })]) {
    assert.equal(shiftEnterHandler(e, send), true);
    assert.equal(e.prevented, undefined);
  }
  assert.deepEqual(sent, []);
});

// ---- Cmd+ArrowLeft/Right (R1) -----------------------------------------------

const edgeEv = (o = {}) => ({
  type: 'keydown', key: 'ArrowLeft', keyCode: 37, shiftKey: false, ctrlKey: false, altKey: false,
  metaKey: true, isComposing: false, preventDefault() { this.prevented = (this.prevented || 0) + 1; }, ...o,
});

test('lineEdgeHandler: Cmd+ArrowLeft and Cmd+ArrowRight send Home/End on keydown only and hide all event types', () => {
  for (const [key, seq] of [['ArrowLeft', '\x1b[H'], ['ArrowRight', '\x1b[F']]) {
    const sent = [];
    const send = (d) => sent.push(d);
    const down = edgeEv({ type: 'keydown', key });
    const press = edgeEv({ type: 'keypress', key });
    const up = edgeEv({ type: 'keyup', key });

    assert.equal(lineEdgeHandler(down, send), false);
    assert.equal(down.prevented, 1);
    assert.equal(lineEdgeHandler(press, send), false);
    assert.equal(press.prevented, undefined);
    assert.equal(lineEdgeHandler(up, send), false);
    assert.equal(up.prevented, undefined);
    assert.deepEqual(sent, [seq]);
  }
});

test('lineEdgeHandler: every other modifier combination and plain arrows return true and send nothing', () => {
  const sent = [];
  const send = (d) => sent.push(d);
  const bools = [false, true];
  for (const key of ['ArrowLeft', 'ArrowRight']) {
    for (const metaKey of bools) {
      for (const ctrlKey of bools) {
        for (const altKey of bools) {
          for (const shiftKey of bools) {
            if (metaKey && !ctrlKey && !altKey && !shiftKey) continue;
            for (const type of ['keydown', 'keypress', 'keyup']) {
              const e = edgeEv({ type, key, metaKey, ctrlKey, altKey, shiftKey });
              assert.equal(lineEdgeHandler(e, send), true, `expected true for ${type} ${key} m=${metaKey} c=${ctrlKey} a=${altKey} s=${shiftKey}`);
              assert.equal(e.prevented, undefined);
            }
          }
        }
      }
    }
  }
  for (const e of [
    edgeEv({ key: 'ArrowUp' }),
    edgeEv({ key: 'ArrowDown' }),
    edgeEv({ key: 'Home' }),
    edgeEv({ key: 'End' }),
    edgeEv({ key: 'a' }),
    edgeEv({ isComposing: true }),
    edgeEv({ keyCode: 229 }),
  ]) {
    assert.equal(lineEdgeHandler(e, send), true);
    assert.equal(e.prevented, undefined);
  }
  assert.deepEqual(sent, []);
});

// ---- scroll accumulator -----------------------------------------------------

function fakeClock() {
  const c = { t: 1000, timers: [], seq: 0 };
  c.now = () => c.t;
  c.setTimer = (fn, ms) => { const id = ++c.seq; c.timers.push({ id, at: c.t + ms, fn }); return id; };
  c.clearTimer = (id) => { c.timers = c.timers.filter((x) => x.id !== id); };
  c.advance = (ms) => {
    const end = c.t + ms;
    for (;;) {
      const next = c.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      c.timers = c.timers.filter((x) => x !== next);
      c.t = next.at;
      next.fn();
    }
    c.t = end;
  };
  return c;
}

function setup() {
  const clock = fakeClock();
  const out = [];
  const acc = new ScrollAccumulator((dir, n) => out.push([dir, n]), clock);
  return { clock, out, acc };
}

test('constants: cap 10, 50 ms, 10 px', () => {
  assert.equal(WHEEL_MAX_N, 10);
  assert.equal(WHEEL_INTERVAL_MS, 50);
  assert.equal(TAP_THRESHOLD_PX, 10);
});

test('accumulator: 1 cell = 1 step; remainder carries over', () => {
  const { acc, out, clock } = setup();
  acc.feed('down', 10, 16);
  assert.deepEqual(out, []);
  acc.feed('down', 10, 16); // 20 -> 1 step, 4 left
  assert.deepEqual(out, [['down', 1]]);
  clock.advance(60);
  acc.feed('down', 12, 16); // 4+12 = 16 -> 1 step
  assert.deepEqual(out, [['down', 1], ['down', 1]]);
  clock.advance(60);
  acc.feed('down', 48, 16);
  assert.deepEqual(out.at(-1), ['down', 3]);
});

test('accumulator: nothing sent for zero / negative / invalid input', () => {
  const { acc, out } = setup();
  acc.feed('up', 0, 16);
  acc.feed('up', -5, 16);
  acc.feed('up', 5, 0);
  acc.feed('left', 50, 16);
  assert.deepEqual(out, []);
});

test('accumulator: cap 10 per window, overflow dropped (not carried over)', () => {
  const { acc, out, clock } = setup();
  acc.feed('up', 1000, 1); // 1000 steps -> 10 now
  assert.deepEqual(out, [['up', 10]]);
  clock.advance(10);
  acc.feed('up', 7, 1);
  acc.feed('up', 7, 1); // pending capped at 10
  assert.deepEqual(out, [['up', 10]]);
  clock.advance(40); // window ends -> trailing flush of 10
  assert.deepEqual(out, [['up', 10], ['up', 10]]);
  clock.advance(500);
  assert.deepEqual(out, [['up', 10], ['up', 10]]); // nothing carried over
});

test('accumulator: at most one message per 50 ms, trailing flush after last movement', () => {
  const { acc, out, clock } = setup();
  acc.feed('down', 1, 1); // t0: immediate
  clock.advance(10);
  acc.feed('down', 1, 1); // t+10: held
  clock.advance(10);
  acc.feed('down', 1, 1); // t+20: held
  assert.deepEqual(out, [['down', 1]]);
  clock.advance(29); // t+49
  assert.deepEqual(out, [['down', 1]]);
  clock.advance(1); // t+50: trailing flush with both steps
  assert.deepEqual(out, [['down', 1], ['down', 2]]);
  clock.advance(1000);
  assert.deepEqual(out, [['down', 1], ['down', 2]]); // no extra messages, no inertia
  assert.equal(clock.timers.length, 0);
});

test('accumulator: after an idle window the next step goes out immediately', () => {
  const { acc, out, clock } = setup();
  acc.feed('up', 1, 1);
  clock.advance(WHEEL_INTERVAL_MS);
  acc.feed('up', 1, 1);
  assert.deepEqual(out, [['up', 1], ['up', 1]]);
});

test('accumulator: direction change clears the remainder', () => {
  const { acc, out, clock } = setup();
  acc.feed('down', 12, 16); // remainder 12 (down)
  acc.feed('up', 5, 16); // direction change: remainder dropped, 5 up
  assert.deepEqual(out, []);
  acc.feed('up', 11, 16); // 5+11 = 16 -> 1 up (would be 0 if 12 down leaked / carried)
  assert.deepEqual(out, [['up', 1]]);
  clock.advance(60);
  acc.feed('down', 4, 16); // 4 only, not 4 + earlier
  assert.deepEqual(out, [['up', 1]]);
});

test('accumulator: direction change drops unsent steps of the old direction', () => {
  const { acc, out, clock } = setup();
  acc.feed('down', 1, 1); // sent
  clock.advance(10);
  acc.feed('down', 3, 1); // pending 3 down
  acc.feed('up', 1, 1); // reverse: pending replaced
  clock.advance(100);
  assert.deepEqual(out, [['down', 1], ['up', 1]]);
});

test('accumulator: reset drops pending steps and timer', () => {
  const { acc, out, clock } = setup();
  acc.feed('up', 1, 1);
  clock.advance(10);
  acc.feed('up', 2, 1);
  acc.reset();
  clock.advance(500);
  assert.deepEqual(out, [['up', 1]]);
  assert.equal(clock.timers.length, 0);
});

test('accumulator: resetRemainder keeps dir; trailing flush sends a valid direction (R3-01a)', () => {
  const { acc, out, clock } = setup();
  acc.feed('down', 1, 1); // sent
  clock.advance(10);
  acc.feed('down', 2, 1); // pending 2
  acc.resetRemainder();
  clock.advance(100);
  assert.deepEqual(out, [['down', 1], ['down', 2]]);
  assert.ok(out.every(([d]) => d === 'up' || d === 'down'));
});

test('touch: new gesture start keeps pending steps and sends a valid direction (R3-01a)', () => {
  const { ts, out, clock } = touchSetup();
  ts.start(1, 0, 100);
  ts.move(1, 0, 116); // 1 step, sent
  clock.advance(10);
  ts.move(1, 0, 148); // pending 2
  ts.end(0);
  ts.start(1, 0, 0); // new gesture within the window
  clock.advance(100);
  assert.deepEqual(out, [['up', 1], ['up', 2]]);
});

test('accumulator: same-direction second swipe within 50 ms keeps earlier pending, capped at 10 (R3-01b)', () => {
  const { ts, out, clock } = touchSetup(1);
  ts.start(1, 0, 0);
  ts.move(1, 0, 10); // 10 steps, sent at once
  clock.advance(10);
  ts.move(1, 0, 13); // pending 3
  ts.end(0);
  ts.start(1, 0, 0); // second swipe, same direction
  clock.advance(5);
  ts.move(1, 0, 10); // +10 -> 13 capped at 10
  assert.deepEqual(out, [['up', 10]]);
  clock.advance(100);
  assert.deepEqual(out, [['up', 10], ['up', 10]]);
});

test('accumulator: same-direction pending sum below cap is sent in full (R3-01b)', () => {
  const { acc, out, clock } = setup();
  acc.feed('up', 1, 1);
  clock.advance(10);
  acc.feed('up', 2, 1);
  acc.resetRemainder();
  acc.feed('up', 3, 1);
  clock.advance(100);
  assert.deepEqual(out, [['up', 1], ['up', 5]]);
});

test('accumulator: opposite-direction swipe after resetRemainder still drops old pending (R3-01c)', () => {
  const { acc, out, clock } = setup();
  acc.feed('down', 1, 1);
  clock.advance(10);
  acc.feed('down', 3, 1); // pending 3 down
  acc.resetRemainder();
  acc.feed('up', 1, 1);
  clock.advance(100);
  assert.deepEqual(out, [['down', 1], ['up', 1]]);
});

// ---- wheel ------------------------------------------------------------------

const wheel = (o) => ({ deltaY: 0, deltaMode: 0, ctrlKey: false, ...o });

test('wheel: deltaY<0 = up, deltaY>0 = down; 1 cell of pixels = 1 step', () => {
  const { acc, out, clock } = setup();
  assert.equal(feedWheel(acc, wheel({ deltaY: -32 }), 16, 24), true);
  assert.deepEqual(out, [['up', 2]]);
  clock.advance(60);
  feedWheel(acc, wheel({ deltaY: 16 }), 16, 24);
  assert.deepEqual(out, [['up', 2], ['down', 1]]);
});

test('wheel: sub-cell pixel deltas accumulate', () => {
  const { acc, out } = setup();
  feedWheel(acc, wheel({ deltaY: 5 }), 16, 24);
  feedWheel(acc, wheel({ deltaY: 5 }), 16, 24);
  assert.deepEqual(out, []);
  feedWheel(acc, wheel({ deltaY: 6 }), 16, 24);
  assert.deepEqual(out, [['down', 1]]);
});

test('wheel: lines mode 1 line = 1 step; pages mode = rows steps capped at 10', () => {
  let { acc, out } = setup();
  feedWheel(acc, wheel({ deltaY: -3, deltaMode: 1 }), 16, 24);
  assert.deepEqual(out, [['up', 3]]);
  ({ acc, out } = setup());
  feedWheel(acc, wheel({ deltaY: 1, deltaMode: 2 }), 16, 24);
  assert.deepEqual(out, [['down', 10]]);
  ({ acc, out } = setup());
  feedWheel(acc, wheel({ deltaY: 1, deltaMode: 2 }), 16, 4);
  assert.deepEqual(out, [['down', 4]]);
});

test('wheel: ctrlKey (pinch zoom) and zero deltaY are ignored', () => {
  const { acc, out } = setup();
  assert.equal(feedWheel(acc, wheel({ deltaY: -100, ctrlKey: true }), 16, 24), false);
  assert.equal(feedWheel(acc, wheel({ deltaY: 0 }), 16, 24), false);
  assert.deepEqual(out, []);
});

// ---- touch ------------------------------------------------------------------

function touchSetup(cell = 16) {
  const s = setup();
  const ts = new TouchScroller(s.acc, () => cell);
  return { ...s, ts };
}

test('touch: finger moving down = up (older), finger moving up = down', () => {
  let t = touchSetup();
  t.ts.start(1, 50, 100);
  assert.equal(t.ts.move(1, 50, 132), true);
  assert.deepEqual(t.out, [['up', 2]]);

  t = touchSetup();
  t.ts.start(1, 50, 100);
  t.ts.move(1, 50, 68);
  assert.deepEqual(t.out, [['down', 2]]);
});

test('touch: 1 cell = 1 step across successive moves (movement from the start counts)', () => {
  const { ts, out, clock } = touchSetup();
  ts.start(1, 0, 100);
  ts.move(1, 0, 108); // below threshold: nothing
  assert.deepEqual(out, []);
  ts.move(1, 0, 116); // crosses 10px; 16px total = 1 cell
  assert.deepEqual(out, [['up', 1]]);
  clock.advance(60);
  ts.move(1, 0, 148); // +32 = 2 steps
  assert.deepEqual(out, [['up', 1], ['up', 2]]);
});

test('touch: total movement < 10px is a tap and sends nothing', () => {
  const { ts, out, clock } = touchSetup(1); // cell 1px: any leak would show up
  ts.start(1, 100, 100);
  assert.equal(ts.move(1, 103, 106), true); // sqrt(45) < 10
  assert.equal(ts.move(1, 100, 109), true);
  ts.end(0);
  clock.advance(500);
  assert.deepEqual(out, []);
  assert.equal(ts.consumeSwiped(), false); // click -> focus must still happen
});

test('touch: reaching the 10px threshold starts a swipe', () => {
  const { ts, out } = touchSetup(1);
  ts.start(1, 100, 100);
  ts.move(1, 100, 109);
  assert.deepEqual(out, []);
  ts.move(1, 100, 110);
  assert.deepEqual(out, [['up', 10]]);
  ts.end(0);
  assert.equal(ts.consumeSwiped(), true);
  assert.equal(ts.consumeSwiped(), false);
});

test('touch: move always asks for preventDefault, from the first move', () => {
  const { ts } = touchSetup();
  ts.start(1, 0, 0);
  assert.equal(ts.move(1, 0, 1), true);
});

test('touch: second finger resets the gesture; no scroll until all fingers lifted', () => {
  const { ts, out, clock } = touchSetup();
  ts.start(1, 0, 100);
  ts.start(2, 0, 100); // second finger
  ts.move(2, 0, 200);
  ts.end(1); // one finger lifted, one remains
  ts.move(1, 0, 300);
  clock.advance(100);
  assert.deepEqual(out, []);
  ts.end(0);
  ts.start(1, 0, 100); // fresh gesture works
  ts.move(1, 0, 132);
  assert.deepEqual(out, [['up', 2]]);
});

test('touch: touchcancel resets the gesture', () => {
  const { ts, out } = touchSetup();
  ts.start(1, 0, 100);
  ts.move(1, 0, 120); // 1 step, 4px remainder
  ts.cancel(false);
  ts.move(1, 0, 400); // no active gesture
  assert.deepEqual(out, [['up', 1]]);
  ts.start(1, 0, 0); // new gesture, remainder cleared
  ts.move(1, 0, 12); // 12px = 0 steps if remainder was cleared (4+12 would be 1)
  assert.deepEqual(out, [['up', 1]]);
});

test('touch: touchcancel after a 2-finger touch does not leave the scroller dead (R3-02)', () => {
  const { ts, out } = touchSetup();
  ts.start(1, 0, 100);
  ts.start(2, 0, 100);
  ts.cancel(false); // touchcancel, no fingers remain
  ts.start(1, 0, 100);
  ts.move(1, 0, 132);
  assert.deepEqual(out, [['up', 2]]);
});

test('touch: touchcancel with fingers remaining keeps multi-touch protection (R3-02)', () => {
  const { ts, out, clock } = touchSetup();
  ts.start(1, 0, 100);
  ts.start(2, 0, 100);
  ts.cancel(true); // touchcancel while 2+ fingers remain
  ts.end(1);
  ts.start(1, 0, 100); // dead until all lifted
  ts.move(1, 0, 200);
  clock.advance(100);
  assert.deepEqual(out, []);
  ts.end(0);
  ts.start(1, 0, 100);
  ts.move(1, 0, 132);
  assert.deepEqual(out, [['up', 2]]);
});

test('touch: direction reversal in one gesture clears the remainder', () => {
  const { ts, out } = touchSetup();
  ts.start(1, 0, 100);
  ts.move(1, 0, 112); // swiping, 12px down remainder
  ts.move(1, 0, 105); // 7px up: remainder reset -> 7
  ts.move(1, 0, 98); // 7 more up = 14 < 16
  assert.deepEqual(out, []);
});

// ---- reconnect backoff ------------------------------------------------------

test('backoff 1,2,4,8 s then capped at 15 s', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 20].map(backoffDelay), [1000, 2000, 4000, 8000, 15000, 15000, 15000]);
});

// ---- session list drag reorder (R5.1) ---------------------------------------

test('dropIndex: above first, below last, upper/middle/lower of a row, one row, empty', () => {
  const rects = [
    { top: 100, bottom: 150 }, // mid 125
    { top: 150, bottom: 200 }, // mid 175
    { top: 200, bottom: 250 }, // mid 225
  ];
  assert.equal(dropIndex(rects, 0), 0); // above first
  assert.equal(dropIndex(rects, 99), 0);
  assert.equal(dropIndex(rects, 124), 0); // upper half of row 0
  assert.equal(dropIndex(rects, 125), 1); // exact middle of row 0 -> after row 0
  assert.equal(dropIndex(rects, 149), 1);
  assert.equal(dropIndex(rects, 174), 1); // upper half of row 1
  assert.equal(dropIndex(rects, 175), 2); // exact middle of row 1 -> after row 1
  assert.equal(dropIndex(rects, 224), 2); // upper half of row 2
  assert.equal(dropIndex(rects, 225), 3); // exact middle of row 2 -> below last
  assert.equal(dropIndex(rects, 500), 3); // below last

  // One row
  const one = [{ top: 40, bottom: 100 }]; // mid 70
  assert.equal(dropIndex(one, 10), 0);
  assert.equal(dropIndex(one, 69), 0);
  assert.equal(dropIndex(one, 70), 1);
  assert.equal(dropIndex(one, 150), 1);

  // Empty list & top+height fallback
  assert.equal(dropIndex([], 50), 0);
  assert.equal(dropIndex([{ top: 10, height: 40 }], 29), 0);
  assert.equal(dropIndex([{ top: 10, height: 40 }], 30), 1);
});

test('moveItem: moves items across insertion slots without mutating input', () => {
  const orig = ['a', 'b', 'c', 'd'];

  // Move down
  assert.deepEqual(moveItem(orig, 0, 2), ['b', 'a', 'c', 'd']);
  assert.deepEqual(moveItem(orig, 0, 4), ['b', 'c', 'd', 'a']);
  assert.deepEqual(moveItem(orig, 1, 4), ['a', 'c', 'd', 'b']);

  // Move up
  assert.deepEqual(moveItem(orig, 3, 0), ['d', 'a', 'b', 'c']);
  assert.deepEqual(moveItem(orig, 3, 2), ['a', 'b', 'd', 'c']);
  assert.deepEqual(moveItem(orig, 2, 1), ['a', 'c', 'b', 'd']);

  // No-op slots (immediately before or after the item itself)
  assert.deepEqual(moveItem(orig, 1, 1), ['a', 'b', 'c', 'd']);
  assert.deepEqual(moveItem(orig, 1, 2), ['a', 'b', 'c', 'd']);
  assert.deepEqual(moveItem(orig, 0, 0), ['a', 'b', 'c', 'd']);
  assert.deepEqual(moveItem(orig, 0, 1), ['a', 'b', 'c', 'd']);
  assert.deepEqual(moveItem(orig, 3, 3), ['a', 'b', 'c', 'd']);
  assert.deepEqual(moveItem(orig, 3, 4), ['a', 'b', 'c', 'd']);

  // Out-of-range / non-integer / single-item
  assert.deepEqual(moveItem(orig, -1, 2), ['a', 'b', 'c', 'd']);
  assert.deepEqual(moveItem(orig, 4, 0), ['a', 'b', 'c', 'd']);
  assert.deepEqual(moveItem(orig, 0, 99), ['b', 'c', 'd', 'a']);
  assert.deepEqual(moveItem(['only'], 0, 0), ['only']);
  assert.deepEqual(moveItem(['only'], 0, 1), ['only']);

  // Input array was never mutated
  assert.deepEqual(orig, ['a', 'b', 'c', 'd']);
});

// ---- font size rules (R7) ---------------------------------------------------

test('font size: defaults, stored values, invalid stored values, and 9..20 limits', () => {
  assert.equal(FONT_MIN, 9);
  assert.equal(FONT_MAX, 20);

  // Defaults
  assert.equal(defaultFontSize(true), 12);
  assert.equal(defaultFontSize(false), 13);
  assert.equal(resolveFontSize(null, true), 12);
  assert.equal(resolveFontSize(null, false), 13);

  // Valid stored wins over media query
  assert.equal(resolveFontSize('9', true), 9);
  assert.equal(resolveFontSize('9', false), 9);
  assert.equal(resolveFontSize('12', false), 12);
  assert.equal(resolveFontSize('13', true), 13);
  assert.equal(resolveFontSize('16', true), 16);
  assert.equal(resolveFontSize('20', true), 20);
  assert.equal(resolveFontSize('20', false), 20);

  // Invalid stored falls back to default
  for (const bad of [null, undefined, '', ' ', 'abc', '8', '21', '0', '-12', '12.5', '12px', ' 12 ', NaN, Infinity]) {
    assert.equal(parseFontSize(bad), null, `expected null for ${JSON.stringify(bad)}`);
    assert.equal(resolveFontSize(bad, true), 12, `short default for ${JSON.stringify(bad)}`);
    assert.equal(resolveFontSize(bad, false), 13, `tall default for ${JSON.stringify(bad)}`);
  }

  // Limits
  assert.equal(clampFontSize(8), 9);
  assert.equal(clampFontSize(9), 9);
  assert.equal(clampFontSize(15), 15);
  assert.equal(clampFontSize(20), 20);
  assert.equal(clampFontSize(21), 20);
  assert.equal(clampFontSize(100), 20);
});
