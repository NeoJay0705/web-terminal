import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCROLLBACK_QUIET_MS, ScrollView, viewKey } from '../static/scrollview.mjs';
import { api, ApiError } from '../static/api.mjs';
import { Connection } from '../static/connection.mjs';

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeHarness(overrides = {}) {
  let time = 10000;
  let selecting = false;
  let mouseDown = false;
  const loads = [];
  const events = [];

  const sv = new ScrollView({
    load: overrides.load || (() => {
      const d = deferred();
      loads.push(d);
      events.push(['load', loads.length]);
      return d.promise;
    }),
    showLoading: () => events.push(['showLoading']),
    show: (text) => events.push(['show', text]),
    hide: () => events.push(['hide']),
    scrollBy: (dir, lines) => events.push(['scrollBy', dir, lines]),
    sendWheel: (dir, n) => events.push(['sendWheel', dir, n]),
    focusTerm: () => events.push(['focusTerm']),
    onError: (err) => events.push(['onError', err]),
    onLoading: (loading) => events.push(['onLoading', loading]),
    hasSelection: () => selecting,
    isMouseDown: () => mouseDown,
    now: () => time,
  });

  return {
    sv,
    loads,
    events,
    advance: (ms) => { time += ms; },
    setSelecting: (v) => { selecting = v; },
    setMouseDown: (v) => { mouseDown = v; },
    clearEvents: () => { events.length = 0; },
  };
}

// ---- ScrollView: live state -------------------------------------------------

test('ScrollView live: forwards wheel, ignores scrolled/typed/back/reset, opens on wheel or button', async () => {
  const h = makeHarness();
  assert.equal(h.sv.state, 'live');
  assert.equal(h.sv.isActive, false);

  // Wheel in live forwards to server.
  h.sv.wheel('up', 3);
  h.sv.wheel('down', 2);
  assert.deepEqual(h.events, [['sendWheel', 'up', 3], ['sendWheel', 'down', 2]]);
  h.clearEvents();

  // Events that are no-ops in live.
  h.sv.scrolled(false);
  h.sv.scrolled(true);
  h.sv.typed();
  h.sv.back();
  h.sv.reset();
  assert.equal(h.sv.state, 'live');
  assert.deepEqual(h.events, []);

  // openFromWheel enters opening and loads without showLoading.
  h.sv.openFromWheel();
  assert.equal(h.sv.state, 'opening');
  assert.equal(h.sv.isActive, true);
  assert.deepEqual(h.events, [['onLoading', true], ['load', 1]]);
  h.clearEvents();

  // Reset returns to live cleanly; then openFromButton enters opening and calls showLoading immediately.
  h.sv.reset();
  assert.equal(h.sv.state, 'live');
  h.clearEvents();

  h.sv.openFromButton();
  assert.equal(h.sv.state, 'opening');
  assert.deepEqual(h.events, [['onLoading', true], ['showLoading'], ['load', 2]]);
});

// ---- ScrollView: opening state ----------------------------------------------

test('ScrollView opening: ignores openFromWheel/openFromButton/scrolled; collects wheel steps and scrolls on load', async () => {
  const h = makeHarness();
  h.sv.openFromWheel();
  h.clearEvents();

  // Ignored events in opening.
  h.sv.openFromWheel();
  h.sv.openFromButton();
  h.sv.scrolled(false);
  h.sv.scrolled(true);
  assert.equal(h.loads.length, 1);
  assert.equal(h.sv.state, 'opening');
  assert.deepEqual(h.events, []);

  // Wheel steps collected while opening are NOT sent to the server.
  h.sv.wheel('up', 4);
  h.sv.wheel('down', 1);
  h.sv.wheel('up', 2);
  assert.deepEqual(h.events, []);

  // Load finishes -> open, scroll up by collected net steps (5), focusTerm.
  h.loads[0].resolve('line 1\nline 2\n');
  await flushMicrotasks();
  assert.equal(h.sv.state, 'open');
  assert.deepEqual(h.events, [
    ['onLoading', false],
    ['show', 'line 1\nline 2\n'],
    ['scrollBy', 'up', 5],
    ['focusTerm'],
  ]);
});

test('ScrollView opening: wheel open with zero extra steps scrolls up at least 1 line; button open does not scroll', async () => {
  // Wheel open with no wheel steps during loading -> scrollBy('up', 1).
  const h1 = makeHarness();
  h1.sv.openFromWheel();
  h1.clearEvents();
  h1.loads[0].resolve('hist');
  await flushMicrotasks();
  assert.equal(h1.sv.state, 'open');
  assert.deepEqual(h1.events, [
    ['onLoading', false],
    ['show', 'hist'],
    ['scrollBy', 'up', 1],
    ['focusTerm'],
  ]);

  // Wheel open where down steps exceeded up steps -> still scrolls up at least 1 line.
  const h2 = makeHarness();
  h2.sv.openFromWheel();
  h2.sv.wheel('down', 10);
  h2.clearEvents();
  h2.loads[0].resolve('hist');
  await flushMicrotasks();
  assert.deepEqual(h2.events, [
    ['onLoading', false],
    ['show', 'hist'],
    ['scrollBy', 'up', 1],
    ['focusTerm'],
  ]);

  // Button open -> no scrollBy, stays at bottom.
  const h3 = makeHarness();
  h3.sv.openFromButton();
  h3.clearEvents();
  h3.loads[0].resolve('hist');
  await flushMicrotasks();
  assert.equal(h3.sv.state, 'open');
  assert.deepEqual(h3.events, [
    ['onLoading', false],
    ['show', 'hist'],
    ['focusTerm'],
  ]);
});

test('ScrollView opening: load error (async reject and sync throw) returns to live and invokes onError', async () => {
  const h = makeHarness();
  h.sv.openFromButton();
  h.clearEvents();
  const err = new ApiError(500, null);
  h.loads[0].reject(err);
  await flushMicrotasks();
  assert.equal(h.sv.state, 'live');
  assert.deepEqual(h.events, [
    ['onLoading', false],
    ['hide'],
    ['onError', err],
  ]);

  // Synchronous throw from load() is also handled cleanly.
  const syncErr = new Error('boom');
  const h2 = makeHarness({ load: () => { throw syncErr; } });
  h2.sv.openFromButton();
  assert.equal(h2.sv.state, 'live');
  assert.deepEqual(h2.events, [
    ['onLoading', true],
    ['showLoading'],
    ['onLoading', false],
    ['hide'],
    ['onError', syncErr],
  ]);
});

test('ScrollView opening: typed, back, and reset cancel load and return to live', async () => {
  for (const method of ['typed', 'back', 'reset']) {
    const h = makeHarness();
    h.sv.openFromButton();
    h.clearEvents();
    h.sv[method]();
    assert.equal(h.sv.state, 'live', `${method} returns to live`);
    assert.deepEqual(h.events, [['onLoading', false], ['hide']]);
    h.clearEvents();

    // Late resolve of cancelled load is dropped.
    h.loads[0].resolve('late');
    await flushMicrotasks();
    assert.equal(h.sv.state, 'live');
    assert.deepEqual(h.events, []);
  }
});

// ---- ScrollView: stale load counter -----------------------------------------

test('ScrollView stale load: older resolve/reject dropped while a newer load is opening or already open', async () => {
  const h = makeHarness();
  h.sv.openFromButton();
  h.sv.typed(); // cancels load #1
  h.sv.openFromButton(); // starts load #2
  h.clearEvents();

  // Stale #1 resolves while #2 is still opening -> ignored.
  h.loads[0].resolve('stale-1');
  await flushMicrotasks();
  assert.equal(h.sv.state, 'opening');
  assert.deepEqual(h.events, []);

  // #2 resolves -> enters open with #2's text.
  h.loads[1].resolve('fresh-2');
  await flushMicrotasks();
  assert.equal(h.sv.state, 'open');
  assert.deepEqual(h.events, [['onLoading', false], ['show', 'fresh-2'], ['focusTerm']]);

  // Another run: stale #3 rejects late while #4 is open -> no error, stays open.
  const h2 = makeHarness();
  h2.sv.openFromButton();
  h2.sv.back();
  h2.sv.openFromButton();
  h2.loads[1].resolve('fresh-4');
  await flushMicrotasks();
  h2.clearEvents();

  h2.loads[0].reject(new Error('late error'));
  await flushMicrotasks();
  assert.equal(h2.sv.state, 'open');
  assert.deepEqual(h2.events, []);
});

// ---- ScrollView: open state -------------------------------------------------

test('ScrollView open: ignores openFromWheel/openFromButton; wheel scrolls view without sending to server', async () => {
  const h = makeHarness();
  h.sv.openFromButton();
  h.loads[0].resolve('hist');
  await flushMicrotasks();
  h.clearEvents();

  h.sv.openFromWheel();
  h.sv.openFromButton();
  assert.equal(h.loads.length, 1);
  assert.deepEqual(h.events, []);

  h.sv.wheel('up', 3);
  h.sv.wheel('down', 2);
  assert.deepEqual(h.events, [['scrollBy', 'up', 3], ['scrollBy', 'down', 2]]);
  assert.equal(h.sv.state, 'open');
});

test('ScrollView open: opened at bottom does not close; closes at bottom only after scrolling up; blocked by selection or mouse down', async () => {
  const h = makeHarness();
  h.sv.openFromButton();
  h.loads[0].resolve('hist');
  await flushMicrotasks();
  h.clearEvents();

  // At bottom initially -> scrolled(true) does NOT close.
  h.sv.scrolled(true);
  assert.equal(h.sv.state, 'open');
  assert.deepEqual(h.events, []);

  // Scroll up -> recorded.
  h.sv.scrolled(false);
  assert.equal(h.sv.state, 'open');

  // At bottom while selecting -> does NOT close.
  h.setSelecting(true);
  h.sv.scrolled(true);
  assert.equal(h.sv.state, 'open');
  assert.deepEqual(h.events, []);
  h.setSelecting(false);

  // At bottom while mouse button is down -> does NOT close.
  h.setMouseDown(true);
  h.sv.scrolled(true);
  assert.equal(h.sv.state, 'open');
  assert.deepEqual(h.events, []);
  h.setMouseDown(false);

  // At bottom now (scrolledUp=true, no selection, mouse up) -> closes!
  h.sv.scrolled(true);
  assert.equal(h.sv.state, 'live');
  assert.deepEqual(h.events, [['hide']]);
});

test('ScrollView open: typed, back, and reset close to live', async () => {
  for (const method of ['typed', 'back', 'reset']) {
    const h = makeHarness();
    h.sv.openFromButton();
    h.loads[0].resolve('hist');
    await flushMicrotasks();
    h.clearEvents();

    h.sv[method]();
    assert.equal(h.sv.state, 'live', `${method} closes from open`);
    assert.deepEqual(h.events, [['hide']]);
  }
});

// ---- ScrollView: 300 ms quiet rule ------------------------------------------

test('ScrollView 300 ms quiet rule: ignores scrollback until wheel has been quiet for 300 ms, extends on inertia, keeps Pi wheel working', async () => {
  assert.equal(SCROLLBACK_QUIET_MS, 300);
  const h = makeHarness();

  // Open then close via back() at t = 10000 -> quiet until 10300.
  h.sv.openFromWheel();
  h.loads[0].resolve('hist');
  await flushMicrotasks();
  h.sv.back();
  h.clearEvents();

  // Immediate and 299 ms later -> scrollback ignored.
  h.sv.openFromWheel();
  h.advance(299);
  h.sv.openFromWheel();
  assert.equal(h.sv.state, 'live');
  assert.equal(h.loads.length, 1);

  // Trackpad inertia wheel at +299 ms: STILL forwarded to server (Pi unaffected) and extends quiet by another 300 ms!
  h.sv.wheel('up', 2);
  assert.deepEqual(h.events, [['sendWheel', 'up', 2]]);
  h.clearEvents();

  // 1 ms later (t = 10300, original deadline) and 299 ms after inertia (t = 10598): STILL ignored.
  h.advance(1);
  h.sv.openFromWheel();
  h.advance(298);
  h.sv.openFromWheel();
  assert.equal(h.sv.state, 'live');
  assert.equal(h.loads.length, 1);

  // At +300 ms after last wheel (t = 10599): wheel is quiet for 300 ms -> openFromWheel works!
  h.advance(1);
  h.sv.wheel('up', 1);
  assert.deepEqual(h.events, [['sendWheel', 'up', 1]]);
  h.clearEvents();
  h.sv.openFromWheel();
  assert.equal(h.sv.state, 'opening');
  assert.equal(h.loads.length, 2);

  // Explicit button open is never blocked by the quiet window.
  h.sv.typed(); // arms quiet window again
  h.clearEvents();
  h.sv.openFromButton();
  assert.equal(h.sv.state, 'opening');
  assert.equal(h.loads.length, 3);

  // reset() clears the quiet window so a newly attached session can openFromWheel right away.
  h.sv.typed();
  h.sv.reset();
  h.clearEvents();
  h.sv.openFromWheel();
  assert.equal(h.sv.state, 'opening');
  assert.equal(h.loads.length, 4);
});

// ---- viewKey ----------------------------------------------------------------

test('viewKey: rule 1 (ignore) — standalone modifiers and Cmd combos except Cmd+Left/Right', () => {
  for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']) {
    assert.equal(viewKey({ key }), 'ignore', `standalone ${key}`);
  }
  assert.equal(viewKey({ key: 'Shift', shiftKey: true }), 'ignore');
  assert.equal(viewKey({ key: 'c', metaKey: true }), 'ignore', 'Cmd+C');
  assert.equal(viewKey({ key: 'v', metaKey: true }), 'ignore', 'Cmd+V');
  assert.equal(viewKey({ key: 'a', metaKey: true }), 'ignore', 'Cmd+A');
  assert.equal(viewKey({ key: 'r', metaKey: true }), 'ignore', 'Cmd+R');
  assert.equal(viewKey({ key: 'ArrowUp', metaKey: true }), 'ignore', 'Cmd+ArrowUp');
  assert.equal(viewKey({ key: 'ArrowDown', metaKey: true }), 'ignore', 'Cmd+ArrowDown');
  assert.equal(viewKey({ key: 'ArrowLeft', metaKey: true, shiftKey: true }), 'ignore', 'Cmd+Shift+ArrowLeft');
  assert.equal(viewKey({ key: 'Escape', metaKey: true }), 'ignore', 'Cmd+Escape');
});

test('viewKey: rule 2 (scroll) — arrows, PgUp/PgDn, Home/End, Cmd+ArrowLeft/Right', () => {
  for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']) {
    assert.equal(viewKey({ key }), 'scroll', key);
  }
  assert.equal(viewKey({ key: 'ArrowLeft', metaKey: true }), 'scroll', 'Cmd+ArrowLeft');
  assert.equal(viewKey({ key: 'ArrowRight', metaKey: true }), 'scroll', 'Cmd+ArrowRight');
});

test('viewKey: rule 3 (back) — Escape', () => {
  assert.equal(viewKey({ key: 'Escape' }), 'back');
});

test('viewKey: rule 4 (typed) — text, Enter, Backspace, Tab, Ctrl combos, IME keyCode 229', () => {
  assert.equal(viewKey({ key: 'a' }), 'typed');
  assert.equal(viewKey({ key: '中' }), 'typed');
  assert.equal(viewKey({ key: ' ' }), 'typed');
  assert.equal(viewKey({ key: 'Enter' }), 'typed');
  assert.equal(viewKey({ key: 'Enter', shiftKey: true }), 'typed');
  assert.equal(viewKey({ key: 'Backspace' }), 'typed');
  assert.equal(viewKey({ key: 'Tab' }), 'typed');
  assert.equal(viewKey({ key: 'c', ctrlKey: true }), 'typed', 'Ctrl+C');
  assert.equal(viewKey({ key: 'u', ctrlKey: true }), 'typed', 'Ctrl+U');
  assert.equal(viewKey({ key: 'ArrowLeft', ctrlKey: true }), 'typed', 'Ctrl+ArrowLeft');
  assert.equal(viewKey({ key: 'Process', keyCode: 229 }), 'typed', 'IME keyCode 229');
  assert.equal(viewKey({ key: 'ArrowDown', keyCode: 229 }), 'typed', 'IME keyCode 229 on arrow');
  assert.equal(viewKey({ key: 'a', isComposing: true }), 'typed', 'isComposing');
});

// ---- connection.mjs onScrollback & api.mjs history --------------------------

test('Connection: invokes onScrollback on {"t":"scrollback"} and ignores unknown text messages', () => {
  const instances = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.binaryType = '';
      this.onopen = this.onmessage = this.onclose = this.onerror = null;
      instances.push(this);
    }
    send() {}
    close() { this.readyState = 3; }
  }
  let scrollbacks = 0;
  const conn = new Connection({
    WebSocket: FakeWS,
    location: { protocol: 'https:', host: 'box.tailnet.ts.net:8443' },
    api: { me: async () => ({}), sessions: async () => [] },
    getSize: () => ({ cols: 80, rows: 24 }),
    onData: () => {},
    onReset: () => {},
    onStatus: () => {},
    onAuthLost: () => {},
    onGone: () => {},
    onScrollback: () => { scrollbacks++; },
  });
  conn.attach('work');
  const ws = instances[0];
  ws.onmessage({ data: '{"t":"scrollback"}' });
  assert.equal(scrollbacks, 1);

  // Unknown and malformed messages are ignored without error.
  ws.onmessage({ data: '{"t":"unknown","x":1}' });
  ws.onmessage({ data: '{"t":"session","name":"renamed"}' });
  ws.onmessage({ data: 'not-json' });
  ws.onmessage({ data: 'null' });
  assert.equal(scrollbacks, 1);
  conn.detach();
});

test('api.history: uses POST with ?id= when id is present and GET without id (old server)', async () => {
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (path, init) => {
    calls.push({ method: init.method, path, body: init.body });
    return { ok: true, status: 200, text: async () => 'history-body' };
  };
  try {
    const t1 = await api.history('work', '$3-1797920694');
    assert.equal(t1, 'history-body');
    assert.deepEqual(calls[0], {
      method: 'POST',
      path: '/api/sessions/work/history?id=%243-1797920694',
      body: undefined,
    });

    const t2 = await api.history('work', null);
    assert.equal(t2, 'history-body');
    assert.deepEqual(calls[1], {
      method: 'GET',
      path: '/api/sessions/work/history',
      body: undefined,
    });

    const t3 = await api.history('work');
    assert.equal(t3, 'history-body');
    assert.deepEqual(calls[2], {
      method: 'GET',
      path: '/api/sessions/work/history',
      body: undefined,
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});
