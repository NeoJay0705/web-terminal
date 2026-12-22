import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OSC52_MAX_B64, COPY_ACTIVE_MS, COPY_SUCCESS_MS,
  charCount, parseOsc52, Copier,
} from '../static/clipboard.mjs';

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../static');

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function fakeClock() {
  const c = { t: 10000, timers: [], seq: 0 };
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// ---- parseOsc52 -------------------------------------------------------------

test('parseOsc52: decodes Chinese and multi-line text across selection targets', () => {
  const text = '第一行：hello 世界\n第二行：表情 😀🎉\n第三行';
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  assert.equal(parseOsc52(`c;${b64}`), text);
  assert.equal(parseOsc52(`p;${b64}`), text);
  assert.equal(parseOsc52(`;${b64}`), text);
});

test('parseOsc52: returns null for read request "?", empty payload, or missing semicolon', () => {
  assert.equal(parseOsc52('c;?'), null);
  assert.equal(parseOsc52(';?'), null);
  assert.equal(parseOsc52('c;'), null);
  assert.equal(parseOsc52(';'), null);
  assert.equal(parseOsc52(''), null);
  assert.equal(parseOsc52('SGVsbG8='), null);
  assert.equal(parseOsc52(null), null);
});

test('parseOsc52: returns null for bad base64 and invalid UTF-8', () => {
  for (const bad of [
    'c;not!base64',
    'c;abc',
    'c;====',
    'c;ab=c',
    'c;SGVs bG8=',
    'c;SGVs\nbG8=',
    'c;A===',
  ]) {
    assert.equal(parseOsc52(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
  // Invalid UTF-8 byte sequences: 0xff 0xfe, truncated 3-byte sequence 0xe4 0xb8
  const badUtf1 = Buffer.from([0xff, 0xfe]).toString('base64');
  const badUtf2 = Buffer.from([0xe4, 0xb8]).toString('base64');
  assert.equal(parseOsc52(`c;${badUtf1}`), null);
  assert.equal(parseOsc52(`c;${badUtf2}`), null);
});

test('parseOsc52: accepts payload at exactly 1 MiB of base64 and rejects above 1 MiB', () => {
  assert.equal(OSC52_MAX_B64, 1048576);
  const exactBytes = (OSC52_MAX_B64 / 4) * 3; // 786432 ASCII bytes -> 1048576 base64 chars
  const exactText = 'A'.repeat(exactBytes);
  const exactB64 = Buffer.from(exactText, 'utf8').toString('base64');
  assert.equal(exactB64.length, OSC52_MAX_B64);
  assert.equal(parseOsc52(`c;${exactB64}`), exactText);

  const overText = 'A'.repeat(exactBytes + 1);
  const overB64 = Buffer.from(overText, 'utf8').toString('base64');
  assert.ok(overB64.length > OSC52_MAX_B64);
  assert.equal(parseOsc52(`c;${overB64}`), null);
  assert.equal(parseOsc52(`c;${'A'.repeat(OSC52_MAX_B64 + 1)}`), null);
});

// ---- Copier -----------------------------------------------------------------

test('Copier: fromProgram writes inside 5 s when visible and focused, and auto-hides after 2 s', async () => {
  const clock = fakeClock();
  const written = [];
  const views = [];
  const copier = new Copier({
    write: async (t) => { written.push(t); },
    render: (v) => views.push(v),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isVisible: () => true,
    hasFocus: () => true,
  });

  copier.touch();
  clock.advance(COPY_ACTIVE_MS); // exact 5 s boundary: still inside
  copier.fromProgram('你好世界');
  assert.deepEqual(written, ['你好世界']);
  await flushMicrotasks();
  assert.deepEqual(views.at(-1), { text: '已複製 4 字', button: false });

  clock.advance(COPY_SUCCESS_MS - 1);
  assert.deepEqual(views.at(-1), { text: '已複製 4 字', button: false });
  clock.advance(1);
  assert.equal(views.at(-1), null);
});

test('Copier: fromProgram does not auto-write outside 5 s, when hidden, or when unfocused', async () => {
  const clock = fakeClock();
  let visible = true;
  let focused = true;
  const written = [];
  const views = [];
  const copier = new Copier({
    write: async (t) => { written.push(t); },
    render: (v) => views.push(v),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isVisible: () => visible,
    hasFocus: () => focused,
  });

  // Never touched -> outside 5 s
  copier.fromProgram('abc');
  assert.deepEqual(written, []);
  assert.deepEqual(views.at(-1), { text: '尚未複製（3 字）', button: true });

  // Touched, then > 5 s elapsed
  copier.touch();
  clock.advance(COPY_ACTIVE_MS + 1);
  copier.fromProgram('abcd');
  assert.deepEqual(written, []);
  assert.deepEqual(views.at(-1), { text: '尚未複製（4 字）', button: true });

  // Within 5 s, but hidden
  copier.touch();
  visible = false;
  copier.fromProgram('hidden');
  assert.deepEqual(written, []);
  assert.deepEqual(views.at(-1), { text: '尚未複製（6 字）', button: true });

  // Within 5 s, visible, but unfocused
  visible = true;
  focused = false;
  copier.touch();
  copier.fromProgram('blur');
  assert.deepEqual(written, []);
  assert.deepEqual(views.at(-1), { text: '尚未複製（4 字）', button: true });
});

test('Copier: refused write, synchronous throw, button success and second failure', async () => {
  const clock = fakeClock();
  const views = [];
  let mode = 'reject';
  const written = [];
  const copier = new Copier({
    write: (t) => {
      written.push(t);
      if (mode === 'throw') throw new TypeError('no clipboard');
      if (mode === 'reject') return Promise.reject(new Error('NotAllowedError'));
      return Promise.resolve();
    },
    render: (v) => views.push(v),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  // 1) Refused write on send
  copier.fromUser('hello', 'send');
  await flushMicrotasks();
  assert.deepEqual(views.at(-1), { text: '已送出，但沒有複製成功', button: true });

  // Button retry fails again -> keeps button with 瀏覽器不允許複製
  copier.retry();
  await flushMicrotasks();
  assert.equal(views.at(-1).button, true);
  assert.ok(views.at(-1).text.includes('瀏覽器不允許複製'));

  // Button retry now succeeds -> 已複製 5 字, auto-hides after 2 s
  mode = 'ok';
  copier.retry();
  await flushMicrotasks();
  assert.deepEqual(views.at(-1), { text: '已複製 5 字', button: false });
  clock.advance(COPY_SUCCESS_MS);
  assert.equal(views.at(-1), null);

  // 2) Synchronous throw does not escape and shows button
  mode = 'throw';
  assert.doesNotThrow(() => copier.fromUser('sync-fail', 'select'));
  assert.deepEqual(views.at(-1), { text: '尚未複製（9 字）', button: true });
  // Retry also throws synchronously -> second failure notice
  assert.doesNotThrow(() => copier.retry());
  assert.equal(views.at(-1).button, true);
  assert.ok(views.at(-1).text.includes('瀏覽器不允許複製'));
  // Recover on next click
  mode = 'ok';
  copier.retry();
  await flushMicrotasks();
  assert.deepEqual(views.at(-1), { text: '已複製 9 字', button: false });
  assert.deepEqual(written, ['hello', 'hello', 'hello', 'sync-fail', 'sync-fail', 'sync-fail']);
});

test('Copier: newer copy wins over a late older result (resolve and reject)', async () => {
  const clock = fakeClock();
  const views = [];
  const calls = [];
  const copier = new Copier({
    write: (t) => {
      const d = deferred();
      calls.push({ t, d });
      return d.promise;
    },
    render: (v) => views.push(v),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  copier.fromUser('first', 'select');
  copier.fromUser('second-text', 'send');
  assert.equal(calls.length, 2);

  // Newer settles first
  calls[1].d.resolve();
  await flushMicrotasks();
  assert.deepEqual(views.at(-1), { text: '已複製並送出', button: false });

  // Older rejects late -> ignored
  calls[0].d.reject(new Error('late fail'));
  await flushMicrotasks();
  assert.deepEqual(views.at(-1), { text: '已複製並送出', button: false });

  // Another pair: newer fails, older resolves late -> failure must remain
  copier.fromUser('third', 'select');
  copier.fromUser('fourth', 'select');
  calls[3].d.reject(new Error('denied'));
  await flushMicrotasks();
  assert.deepEqual(views.at(-1), { text: '尚未複製（6 字）', button: true });
  calls[2].d.resolve();
  await flushMicrotasks();
  assert.deepEqual(views.at(-1), { text: '尚未複製（6 字）', button: true });
});

test('Copier: counts Unicode characters with emoji', async () => {
  const clock = fakeClock();
  const views = [];
  const copier = new Copier({
    write: async () => {},
    render: (v) => views.push(v),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const sample = '你好😀🌍a'; // UTF-16 length = 7, Unicode code points = 5
  assert.equal(sample.length, 7);
  assert.equal(charCount(sample), 5);
  copier.fromUser(sample, 'select');
  await flushMicrotasks();
  assert.deepEqual(views.at(-1), { text: '已複製 5 字', button: false });
});

// ---- Security check (R3.4 / R8) ---------------------------------------------

test('no file in web/static outside vendor/ contains clipboard.read', () => {
  const hits = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'vendor') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes('clipboard.read')) hits.push(path.relative(staticDir, full));
      }
    }
  }
  walk(staticDir);
  assert.deepEqual(hits, []);
});
