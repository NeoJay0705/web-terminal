import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHUNK_SIZE, LONG_SEND_BYTES, PING_INTERVAL_MS, PONG_TIMEOUT_MS, LONG_PONG_TIMEOUT_MS,
  chunkBytes, Connection, backoffDelay,
} from '../static/connection.mjs';

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../static');
const encoder = new TextEncoder();
const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });

function concatParts(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function makeFakeWSClass() {
  const instances = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.binaryType = '';
      this.closed = false;
      this.sent = [];
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      instances.push(this);
    }

    send(data) {
      this.sent.push(data);
    }

    close() {
      this.closed = true;
      this.readyState = 3;
    }

    triggerOpen() {
      this.readyState = 1;
      if (this.onopen) this.onopen();
    }

    triggerPong() {
      if (this.onmessage) this.onmessage({ data: '{"t":"pong"}' });
    }

    triggerClose(code = 1006) {
      this.readyState = 3;
      if (this.onclose) this.onclose({ code });
    }
  }
  return { FakeWebSocket, instances };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function makeConn(FakeWebSocket) {
  const statuses = [];
  const conn = new Connection({
    WebSocket: FakeWebSocket,
    location: { protocol: 'https:', host: 'box.tailnet.ts.net:8443' },
    api: {
      me: async () => ({ pq: '' }),
      sessions: async () => [{ name: 'work', windows: 1, others: 0 }],
    },
    getSize: () => ({ cols: 80, rows: 24 }),
    onData: () => {},
    onReset: () => {},
    onStatus: (s) => statuses.push(s),
    onAuthLost: () => { throw new Error('unexpected auth lost'); },
    onGone: () => { throw new Error('unexpected gone'); },
  });
  return { conn, statuses };
}

test('openSocket: adds the url-encoded id to /ws only when it is known', () => {
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const { conn } = makeConn(FakeWebSocket);
  const base = 'wss://box.tailnet.ts.net:8443/ws?session=work&cols=80&rows=24';
  conn.attach('work');
  conn.attach('work', '$3-1797920694');
  conn.detach();
  assert.deepEqual(instances.map((ws) => ws.url), [base, `${base}&id=%243-1797920694`]);
});

// ---- chunkBytes -------------------------------------------------------------

test('chunkBytes: exact sizes and empty input', () => {
  assert.equal(CHUNK_SIZE, 32768);
  assert.deepEqual(chunkBytes(new Uint8Array(0)), []);

  for (const len of [1, 63, 64, 65, 128, 32767, 32768, 32769, 65536]) {
    const input = new Uint8Array(len);
    for (let i = 0; i < len; i++) input[i] = 0x41 + (i % 26);
    const parts = chunkBytes(input, len <= 200 ? 64 : CHUNK_SIZE);
    const limit = len <= 200 ? 64 : CHUNK_SIZE;
    assert.ok(parts.every((p) => p.length > 0 && p.length <= limit));
    assert.deepEqual(concatParts(parts), input);
    if (len <= limit) assert.equal(parts.length, 1);
  }
});

test('chunkBytes: never cuts inside a multi-byte UTF-8 character', () => {
  // Test 2-byte, 3-byte (Chinese), and 4-byte (emoji) characters landing at every cut offset.
  for (const ch of ['é', '中', '😀']) {
    for (let pad = 0; pad < 8; pad++) {
      const text = 'a'.repeat(58 + pad) + ch.repeat(30);
      const bytes = encoder.encode(text);
      const parts = chunkBytes(bytes, 64);
      assert.ok(parts.length >= 2);
      for (const p of parts) {
        assert.ok(p.length > 0 && p.length <= 64);
        assert.doesNotThrow(() => fatalUtf8.decode(p));
      }
      assert.deepEqual(concatParts(parts), bytes);
      assert.equal(parts.map((p) => fatalUtf8.decode(p)).join(''), text);
    }
  }
});

test('chunkBytes: cuts before ESC when ESC lies in the last 16 bytes of a part', () => {
  // Bracketed paste end \x1b[201~ split across a 64-byte boundary.
  const payload = `${'a'.repeat(61)}\x1b[201~tail`;
  const bytes = encoder.encode(payload);
  const parts = chunkBytes(bytes, 64);
  assert.equal(parts.length, 2);
  assert.equal(fatalUtf8.decode(parts[0]), 'a'.repeat(61));
  assert.equal(fatalUtf8.decode(parts[1]), '\x1b[201~tail');
  assert.deepEqual(concatParts(parts), bytes);

  // ESC at exact offset size - 16 (index 48 in 64-byte chunk) triggers cut before ESC.
  const at16 = encoder.encode(`${'a'.repeat(48)}\x1b${'b'.repeat(30)}`);
  const parts16 = chunkBytes(at16, 64);
  assert.equal(parts16[0].length, 48);
  assert.equal(parts16[1][0], 0x1b);
  assert.deepEqual(concatParts(parts16), at16);

  // ESC at offset size - 17 (index 47 in 64-byte chunk) is outside the last 16 bytes -> no early cut.
  const at17 = encoder.encode(`${'a'.repeat(47)}\x1b${'b'.repeat(30)}`);
  const parts17 = chunkBytes(at17, 64);
  assert.equal(parts17[0].length, 64);
  assert.deepEqual(concatParts(parts17), at17);
});

test('chunkBytes: always makes progress even with no valid cut point', () => {
  // All UTF-8 continuation bytes (0x80)
  const cont = new Uint8Array(200).fill(0x80);
  const contParts = chunkBytes(cont, 64);
  assert.ok(contParts.every((p) => p.length > 0 && p.length <= 64));
  assert.deepEqual(concatParts(contParts), cont);

  // All ESC bytes (0x1b)
  const escs = new Uint8Array(100).fill(0x1b);
  const escParts = chunkBytes(escs, 32);
  assert.ok(escParts.every((p) => p.length > 0 && p.length <= 32));
  assert.deepEqual(concatParts(escParts), escs);

  // Chunk size smaller than a single 3-byte UTF-8 character
  const cjk = encoder.encode('中文');
  const tinyParts = chunkBytes(cjk, 2);
  assert.ok(tinyParts.every((p) => p.length > 0 && p.length <= 2));
  assert.deepEqual(concatParts(tinyParts), cjk);
});

// ---- heartbeat & chunked send ----------------------------------------------

test('Connection: sends above 4 KiB emit one ping after each part (send and sendBytes)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const { conn } = makeConn(FakeWebSocket);

  conn.attach('work');
  instances[0].triggerOpen();

  // 70 KiB UTF-8 string -> 3 parts (32 KiB + 32 KiB + 6 KiB), each followed by one ping.
  const text = 'x'.repeat(70 * 1024);
  conn.send(text);
  const sent = instances[0].sent;
  assert.equal(sent.length, 6);
  for (let i = 0; i < 3; i++) {
    assert.ok(sent[i * 2] instanceof Uint8Array);
    assert.equal(sent[i * 2 + 1], '{"t":"ping"}');
  }
  assert.equal(conn.pendingPings, 3);
  assert.equal(fatalUtf8.decode(concatParts([sent[0], sent[2], sent[4]])), text);

  // sendBytes > 4 KiB (single 5 KiB part) -> 1 binary frame + 1 ping
  const base = sent.length;
  conn.sendBytes(new Uint8Array(LONG_SEND_BYTES + 1).fill(0x61));
  assert.equal(sent.length - base, 2);
  assert.ok(sent[base] instanceof Uint8Array);
  assert.equal(sent[base + 1], '{"t":"ping"}');
  assert.equal(conn.pendingPings, 4);

  conn.detach();
});

test('Connection heartbeat: late pong and pong every 29 s keep link alive; 10 s ping never shortens 30 s deadline', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const { conn } = makeConn(FakeWebSocket);

  conn.attach('work');
  const ws = instances[0];
  ws.triggerOpen();

  // Send 100 KiB -> 4 parts -> 4 pings, 30 s deadline.
  conn.sendBytes(new Uint8Array(100 * 1024).fill(0x62));
  assert.equal(conn.pendingPings, 4);

  // Advance 29 s: periodic 10 s pings fire at 10 s and 20 s, plus a short send at 12 s.
  // None of them may shorten the running 30 s deadline.
  t.mock.timers.tick(12_000);
  conn.send('hi');
  t.mock.timers.tick(17_000); // total 29 s since send, 9 s since 20 s ping (> 5 s!)
  assert.equal(ws.closed, false);
  assert.equal(conn.isOpen, true);

  // Deliver one pong every 29 s while pendingPings > 0 -> link stays alive across > 2 minutes.
  for (let round = 0; round < 5; round++) {
    ws.triggerPong(); // re-arms 30 s because more pings remain
    assert.ok(conn.pendingPings > 0);
    t.mock.timers.tick(29_000);
    assert.equal(ws.closed, false, `socket closed unexpectedly on round ${round}`);
  }

  // Drain all remaining pending pings -> deadline cleared.
  while (conn.pendingPings > 0) ws.triggerPong();
  assert.equal(conn.pongTimer, null);

  // Stray late pong at 0 pending pings is harmless.
  ws.triggerPong();
  assert.equal(conn.pendingPings, 0);
  assert.equal(conn.pongTimer, null);

  conn.detach();
});

test('Connection heartbeat: no pong for 30 s closes the socket', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const { conn } = makeConn(FakeWebSocket);

  conn.attach('work');
  const ws = instances[0];
  ws.triggerOpen();

  conn.sendBytes(new Uint8Array(40 * 1024).fill(0x63)); // 2 parts -> 30 s deadline
  t.mock.timers.tick(LONG_PONG_TIMEOUT_MS - 1);
  assert.equal(ws.closed, false);

  // Even though 10 s and 20 s periodic pings fired, deadline expires at exactly 30 s.
  t.mock.timers.tick(1);
  assert.equal(ws.closed, true);
  assert.equal(conn.ws, null);
  assert.equal(conn.pendingPings, 0);

  conn.detach();
});

test('Connection heartbeat: short sends keep 5 s timeout and reconnect resets pending pings', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const { conn } = makeConn(FakeWebSocket);

  conn.attach('work');
  const ws1 = instances[0];
  ws1.triggerOpen();

  // Short send (<= 4 KiB) adds no extra ping.
  conn.sendBytes(new Uint8Array(LONG_SEND_BYTES).fill(0x64));
  assert.equal(ws1.sent.length, 1);
  assert.equal(conn.pendingPings, 0);

  // Periodic 10 s ping uses 5 s timeout.
  t.mock.timers.tick(PING_INTERVAL_MS);
  assert.equal(conn.pendingPings, 1);
  t.mock.timers.tick(PONG_TIMEOUT_MS - 1);
  assert.equal(ws1.closed, false);
  t.mock.timers.tick(1);
  assert.equal(ws1.closed, true);

  // Reconnect after backoffDelay(0) = 1 s.
  t.mock.timers.tick(backoffDelay(0));
  await flushMicrotasks();
  assert.equal(instances.length, 2);
  const ws2 = instances[1];
  ws2.triggerOpen();
  assert.equal(conn.pendingPings, 0);
  assert.equal(conn.pongTimer, null);

  // Start a long send on ws2, then force a drop before any pong arrives.
  conn.sendBytes(new Uint8Array(100 * 1024).fill(0x65));
  assert.equal(conn.pendingPings, 4);
  ws2.triggerClose(1006);
  assert.equal(conn.pendingPings, 0);
  assert.equal(conn.pongTimer, null);

  // After reconnect to ws3, old pings are gone and 5 s timeout applies again.
  t.mock.timers.tick(backoffDelay(0));
  await flushMicrotasks();
  assert.equal(instances.length, 3);
  const ws3 = instances[2];
  ws3.triggerOpen();
  assert.equal(conn.pendingPings, 0);

  t.mock.timers.tick(PING_INTERVAL_MS);
  assert.equal(conn.pendingPings, 1);
  t.mock.timers.tick(PONG_TIMEOUT_MS);
  assert.equal(ws3.closed, true);

  conn.detach();
});

test('connection.mjs does not use ws.bufferedAmount', () => {
  const src = fs.readFileSync(path.join(staticDir, 'connection.mjs'), 'utf8');
  assert.equal(src.includes('bufferedAmount'), false);
});

// ---- session rename message & reconnect by id / name (R5.2) -----------------

test('Connection: session message updates name and notifies page', () => {
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const renamed = [];
  const conn = new Connection({
    WebSocket: FakeWebSocket,
    location: { protocol: 'https:', host: 'box.tailnet.ts.net:8443' },
    api: {
      me: async () => ({ pq: '' }),
      sessions: async () => [{ id: '$1-1000', name: 'work', windows: 1, others: 0 }],
    },
    getSize: () => ({ cols: 80, rows: 24 }),
    onData: () => {},
    onReset: () => {},
    onStatus: () => {},
    onAuthLost: () => { throw new Error('unexpected auth lost'); },
    onGone: () => { throw new Error('unexpected gone'); },
    onSession: (name) => renamed.push(name),
  });

  conn.attach('work', '$1-1000');
  const ws = instances[0];
  ws.triggerOpen();
  assert.equal(conn.name, 'work');
  assert.equal(conn.id, '$1-1000');

  ws.onmessage({ data: JSON.stringify({ t: 'session', name: 'renamed-work' }) });
  assert.equal(conn.name, 'renamed-work');
  assert.deepEqual(renamed, ['renamed-work']);

  // Empty or non-string name is ignored.
  ws.onmessage({ data: JSON.stringify({ t: 'session', name: '' }) });
  ws.onmessage({ data: JSON.stringify({ t: 'session', name: 123 }) });
  assert.equal(conn.name, 'renamed-work');
  assert.deepEqual(renamed, ['renamed-work']);

  conn.detach();
});

test('Connection: reconnect finds session by id after a rename and notifies page', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const renamed = [];
  let sessionList = [{ id: '$3-1700', name: 'alpha', windows: 1, others: 0 }];

  const conn = new Connection({
    WebSocket: FakeWebSocket,
    location: { protocol: 'https:', host: 'box.tailnet.ts.net:8443' },
    api: {
      me: async () => ({ pq: '' }),
      sessions: async () => sessionList,
    },
    getSize: () => ({ cols: 80, rows: 24 }),
    onData: () => {},
    onReset: () => {},
    onStatus: () => {},
    onAuthLost: () => { throw new Error('unexpected auth lost'); },
    onGone: () => { throw new Error('unexpected gone'); },
    onSession: (name) => renamed.push(name),
  });

  conn.attach('alpha', '$3-1700');
  const ws1 = instances[0];
  assert.ok(ws1.url.includes('session=alpha'));
  ws1.triggerOpen();

  // Disconnect, then rename in tmux (and even reuse the old name for a different session).
  ws1.triggerClose(1006);
  sessionList = [
    { id: '$9-2000', name: 'alpha', windows: 1, others: 0 },
    { id: '$3-1700', name: 'beta', windows: 1, others: 0 },
  ];

  t.mock.timers.tick(backoffDelay(0));
  await flushMicrotasks();

  assert.equal(instances.length, 2);
  assert.ok(instances[1].url.includes('session=beta'), `expected session=beta in ${instances[1].url}`);
  assert.equal(conn.name, 'beta');
  assert.equal(conn.id, '$3-1700');
  assert.deepEqual(renamed, ['beta']);

  conn.detach();
});

test('Connection: reconnect falls back to name when id is absent (old server)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const renamed = [];
  const gone = [];
  let sessionList = [{ name: 'legacy', windows: 1, others: 0 }];

  const conn = new Connection({
    WebSocket: FakeWebSocket,
    location: { protocol: 'https:', host: 'box.tailnet.ts.net:8443' },
    api: {
      me: async () => ({ pq: '' }),
      sessions: async () => sessionList,
    },
    getSize: () => ({ cols: 80, rows: 24 }),
    onData: () => {},
    onReset: () => {},
    onStatus: () => {},
    onAuthLost: () => { throw new Error('unexpected auth lost'); },
    onGone: (m) => gone.push(m),
    onSession: (name) => renamed.push(name),
  });

  conn.attach('legacy');
  const ws1 = instances[0];
  ws1.triggerOpen();
  ws1.triggerClose(1006);

  t.mock.timers.tick(backoffDelay(0));
  await flushMicrotasks();

  assert.equal(instances.length, 2);
  assert.ok(instances[1].url.includes('session=legacy'));
  assert.equal(conn.name, 'legacy');
  assert.equal(conn.id, null);
  assert.deepEqual(renamed, []);
  assert.deepEqual(gone, []);

  // If the session disappears completely, onGone is called.
  instances[1].triggerOpen();
  instances[1].triggerClose(1006);
  sessionList = [];
  t.mock.timers.tick(backoffDelay(0));
  await flushMicrotasks();
  assert.equal(instances.length, 2);
  assert.deepEqual(gone, ['session 已結束']);

  conn.detach();
});

test('Connection: reconnect finding the same name with a new id reports both name and new id', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const updates = [];
  let sessionList = [{ id: '$1-1000', name: 's3', windows: 1, others: 0 }];

  const conn = new Connection({
    WebSocket: FakeWebSocket,
    location: { protocol: 'https:', host: 'box.tailnet.ts.net:8443' },
    api: {
      me: async () => ({ pq: '' }),
      sessions: async () => sessionList,
    },
    getSize: () => ({ cols: 80, rows: 24 }),
    onData: () => {},
    onReset: () => {},
    onStatus: () => {},
    onAuthLost: () => { throw new Error('unexpected auth lost'); },
    onGone: () => { throw new Error('unexpected gone'); },
    onSession: (name, id) => updates.push({ name, id }),
  });

  conn.attach('s3', '$1-1000');
  const ws1 = instances[0];
  ws1.triggerOpen();

  // WS session message only carries name -> id argument is undefined so caller keeps current id.
  ws1.onmessage({ data: JSON.stringify({ t: 'session', name: 's3' }) });
  assert.deepEqual(updates, [{ name: 's3', id: undefined }]);
  assert.equal(conn.id, '$1-1000');

  // Disconnect; session s3 is recreated in tmux with a new id.
  ws1.triggerClose(1006);
  sessionList = [{ id: '$2-2000', name: 's3', windows: 1, others: 0 }];

  t.mock.timers.tick(backoffDelay(0));
  await flushMicrotasks();

  assert.equal(instances.length, 2);
  assert.ok(instances[1].url.includes('session=s3'));
  assert.equal(conn.name, 's3');
  assert.equal(conn.id, '$2-2000');
  assert.deepEqual(updates, [
    { name: 's3', id: undefined },
    { name: 's3', id: '$2-2000' },
  ]);

  conn.detach();
});
