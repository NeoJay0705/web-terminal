import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REQUEST_TIMEOUT_MS, ApiError, api, isAuthError, request,
} from '../static/api.mjs';
import {
  CONNECT_TIMEOUT_MS, PING_INTERVAL_MS, Connection, backoffDelay,
} from '../static/connection.mjs';

// ---- api.mjs request timeout ----------------------------------------------

test('REQUEST_TIMEOUT_MS is 10 s', () => {
  assert.equal(REQUEST_TIMEOUT_MS, 10000);
});

test('request() rejects as a network TypeError and aborts fetch on timeout', async () => {
  const origFetch = globalThis.fetch;
  let capturedSignal = null;
  globalThis.fetch = (_path, init) => {
    capturedSignal = init.signal;
    return new Promise(() => {}); // never resolves
  };
  try {
    await assert.rejects(
      () => request('GET', '/api/me', undefined, 25),
      (err) => {
        assert.ok(err instanceof TypeError, `expected TypeError, got ${err}`);
        assert.equal(err.status, undefined);
        assert.equal(isAuthError(err), false);
        assert.equal(err instanceof ApiError, false);
        return true;
      },
    );
    assert.ok(capturedSignal, 'expected AbortSignal to be passed to fetch');
    assert.equal(capturedSignal.aborted, true, 'expected fetch signal to be aborted on timeout');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('request() resolves normally when fetch finishes before timeout', async () => {
  const origFetch = globalThis.fetch;
  const fakeResp = { ok: true, status: 200, json: async () => ({ ok: true }) };
  globalThis.fetch = async () => fakeResp;
  try {
    const r = await request('GET', '/api/me', undefined, 5000);
    assert.equal(r, fakeResp);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('api.deleteSession treats 404 as success and throws ApiError on 500', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({ error: 'not found' }) });
    await api.deleteSession('gone');

    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) });
    await assert.rejects(
      () => api.deleteSession('fail'),
      (err) => err instanceof ApiError && err.status === 500 && !isAuthError(err),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---- connection.mjs connect timeout ---------------------------------------

function makeFakeWSClass() {
  const instances = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0; // CONNECTING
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
      this.readyState = 3; // CLOSED
    }

    triggerOpen() {
      this.readyState = 1; // OPEN
      if (this.onopen) this.onopen();
    }

    triggerClose(code = 1006) {
      this.readyState = 3; // CLOSED
      if (this.onclose) this.onclose({ code });
    }
  }
  return { FakeWebSocket, instances };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

test('CONNECT_TIMEOUT_MS is 10 s', () => {
  assert.equal(CONNECT_TIMEOUT_MS, 10000);
});

test('Connection drops CONNECTING socket on timeout and retries with backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const statuses = [];
  let meCalls = 0;
  let sessionsCalls = 0;

  const conn = new Connection({
    WebSocket: FakeWebSocket,
    location: { protocol: 'https:', host: 'box.tailnet.ts.net:8443' },
    api: {
      me: async () => { meCalls++; return { pq: '' }; },
      sessions: async () => { sessionsCalls++; return [{ name: 'work', windows: 1, others: 0 }]; },
    },
    getSize: () => ({ cols: 80, rows: 24 }),
    onData: () => {},
    onReset: () => {},
    onStatus: (s) => statuses.push(s),
    onAuthLost: () => { throw new Error('unexpected auth lost'); },
    onGone: () => { throw new Error('unexpected gone'); },
  });

  conn.attach('work');
  assert.equal(instances.length, 1);
  assert.equal(instances[0].url, 'wss://box.tailnet.ts.net:8443/ws?session=work&cols=80&rows=24');
  assert.deepEqual(statuses, ['connecting']);

  // Advance just before connect timeout: still waiting.
  t.mock.timers.tick(CONNECT_TIMEOUT_MS - 1);
  assert.equal(instances[0].closed, false);
  assert.equal(instances.length, 1);

  // Fire connect timeout: socket dropped, status -> failed, retry scheduled at backoffDelay(0) = 1s.
  t.mock.timers.tick(1);
  assert.equal(instances[0].closed, true);
  assert.equal(conn.ws, null);
  assert.equal(conn.failed, true);
  assert.equal(statuses[statuses.length - 1], 'failed');

  // Advance backoffDelay(0): reconnect() checks api.me() & api.sessions() then opens socket #2.
  t.mock.timers.tick(backoffDelay(0));
  await flushMicrotasks();
  assert.equal(meCalls, 1);
  assert.equal(sessionsCalls, 1);
  assert.equal(instances.length, 2);

  // Socket #2 also hangs for CONNECT_TIMEOUT_MS -> dropped and scheduled at backoffDelay(1) = 2s.
  t.mock.timers.tick(CONNECT_TIMEOUT_MS);
  assert.equal(instances[1].closed, true);
  assert.equal(instances.length, 2);

  t.mock.timers.tick(backoffDelay(1) - 1);
  await flushMicrotasks();
  assert.equal(instances.length, 2);

  t.mock.timers.tick(1);
  await flushMicrotasks();
  assert.equal(instances.length, 3);

  conn.detach();
});

test('Connection clears connect timeout on open', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const statuses = [];
  let resets = 0;

  const conn = new Connection({
    WebSocket: FakeWebSocket,
    location: { protocol: 'https:', host: 'box.tailnet.ts.net:8443' },
    api: { me: async () => ({}), sessions: async () => [] },
    getSize: () => ({ cols: 80, rows: 24 }),
    onData: () => {},
    onReset: () => { resets++; },
    onStatus: (s) => statuses.push(s),
    onAuthLost: () => {},
    onGone: () => {},
  });

  conn.attach('work');
  assert.ok(conn.connectTimer !== null);

  t.mock.timers.tick(500);
  instances[0].triggerOpen();
  assert.equal(conn.connectTimer, null);
  assert.equal(resets, 1);
  assert.deepEqual(statuses, ['connecting', 'connected']);

  // Advance past CONNECT_TIMEOUT_MS (keeping heartbeat alive with pong).
  t.mock.timers.tick(PING_INTERVAL_MS);
  instances[0].onmessage({ data: '{"t":"pong"}' });
  t.mock.timers.tick(CONNECT_TIMEOUT_MS);
  assert.equal(instances[0].closed, false);
  assert.equal(instances.length, 1);

  conn.detach();
});

test('Connection clears connect timeout on detach and onclose', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const statuses = [];

  const conn = new Connection({
    WebSocket: FakeWebSocket,
    location: { protocol: 'https:', host: 'box.tailnet.ts.net:8443' },
    api: {
      me: async () => ({}),
      sessions: async () => [{ name: 'work', windows: 1, others: 0 }],
    },
    getSize: () => ({ cols: 80, rows: 24 }),
    onData: () => {},
    onReset: () => {},
    onStatus: (s) => statuses.push(s),
    onAuthLost: () => {},
    onGone: () => {},
  });

  // 1) onclose before timeout clears connectTimer cleanly.
  conn.attach('work');
  assert.ok(conn.connectTimer !== null);
  instances[0].triggerClose(1006);
  assert.equal(conn.connectTimer, null);
  assert.equal(statuses[statuses.length - 1], 'failed');

  // 2) detach while connecting clears connectTimer and prevents retry.
  conn.attach('work');
  assert.equal(instances.length, 2);
  assert.ok(conn.connectTimer !== null);
  conn.detach();
  assert.equal(conn.connectTimer, null);
  assert.equal(instances[1].closed, true);

  t.mock.timers.tick(CONNECT_TIMEOUT_MS * 3);
  assert.equal(instances.length, 2);
});

// ---- connection.mjs sendWheel (C6) -----------------------------------------

test('sendWheel sends the exact JSON text frame only when the socket is open', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { FakeWebSocket, instances } = makeFakeWSClass();
  const conn = new Connection({
    WebSocket: FakeWebSocket,
    location: { protocol: 'https:', host: 'box.tailnet.ts.net:8443' },
    api: { me: async () => ({}), sessions: async () => [] },
    getSize: () => ({ cols: 80, rows: 24 }),
    onData: () => {},
    onReset: () => {},
    onStatus: () => {},
    onAuthLost: () => {},
    onGone: () => {},
  });

  conn.sendWheel('up', 3); // no socket: dropped, no throw

  conn.attach('work');
  conn.sendWheel('up', 3); // CONNECTING: dropped
  assert.deepEqual(instances[0].sent, []);

  instances[0].triggerOpen();
  const base = instances[0].sent.length;
  conn.sendWheel('up', 3);
  conn.sendWheel('down', 10);
  const frames = instances[0].sent.slice(base);
  assert.deepEqual(frames, ['{"t":"wheel","dir":"up","n":3}', '{"t":"wheel","dir":"down","n":10}']);
  assert.ok(frames.every((f) => typeof f === 'string')); // text frames
  assert.deepEqual(JSON.parse(frames[0]), { t: 'wheel', dir: 'up', n: 3 });

  instances[0].triggerClose(1006); // CLOSED: dropped
  const after = instances[0].sent.length;
  conn.sendWheel('up', 1);
  assert.equal(instances[0].sent.length, after);

  conn.detach();
});
