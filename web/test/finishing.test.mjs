// A long send that is still on its way when the page switches or loses the link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Connection, LONG_PONG_TIMEOUT_MS } from '../static/connection.mjs';

const LONG = () => new Uint8Array(70 * 1024).fill(0x61); // 3 parts, 3 pings

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const sockets = [];
  class WS {
    constructor(url) {
      Object.assign(this, { url, readyState: 0, closed: false, sent: [] });
      sockets.push(this);
    }

    send(d) { this.sent.push(d); }
    close() { this.closed = true; this.readyState = 3; }
    open() { this.readyState = 1; this.onopen?.(); }
    text(m) { this.onmessage?.({ data: JSON.stringify(m) }); }
    pong(n = 1) { for (let i = 0; i < n; i++) this.text({ t: 'pong' }); }
    drop(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  }
  const log = { lost: [], hold: [], data: 0, session: [], status: [], auth: 0, gone: 0, scrollback: 0 };
  const conn = new Connection({
    WebSocket: WS,
    location: { protocol: 'https:', host: 'box.tailnet.ts.net:8443' },
    api: { me: async () => ({}), sessions: async () => [] },
    getSize: () => ({ cols: 80, rows: 24 }),
    onData: () => { log.data++; },
    onReset: () => {},
    onStatus: (s) => log.status.push(s),
    onAuthLost: () => { log.auth++; },
    onGone: () => { log.gone++; },
    onScrollback: () => { log.scrollback++; },
    onSession: (name) => log.session.push(name),
    onSendLost: (name) => log.lost.push(name),
    onHold: (held) => log.hold.push(held),
  });
  const attach = (name, id) => {
    conn.attach(name, id);
    const ws = sockets.at(-1);
    ws.open();
    return ws;
  };
  return { conn, sockets, log, attach };
}

test('detach without a long send closes the socket synchronously', (t) => {
  const { conn, log, attach } = setup(t);
  const ws = attach('a');
  conn.send('typed');
  conn.ping(); // a heartbeat ping alone does not keep the socket
  conn.detach();
  assert.equal(ws.closed, true);
  assert.equal(conn.sendPending, false);
  assert.deepEqual(log.lost, []);
});

test('switching during a long send: the old socket stays, shows nothing, closes after the last pong', (t) => {
  const { conn, log, attach } = setup(t);
  const a = attach('a');
  conn.sendBytes(LONG());
  const b = attach('b');
  assert.equal(a.closed, false);
  assert.equal(conn.sendPending, true);
  const sent = a.sent.length;

  a.onmessage({ data: new ArrayBuffer(8) });
  a.text({ t: 'session', name: 'renamed' });
  a.text({ t: 'scrollback' });
  conn.send('to b');
  t.mock.timers.tick(20_000); // no heartbeat on the old socket
  assert.deepEqual([log.data, log.session, log.scrollback], [0, [], 0]);
  assert.equal(a.sent.length, sent);

  a.pong(2);
  assert.equal(a.closed, false);
  a.pong();
  assert.equal(a.closed, true);
  assert.equal(conn.sendPending, false);
  assert.equal(b.closed, false);
  assert.deepEqual(log.lost, []);
  conn.detach();
});

test('the old socket has 30 s from each pong; a timeout or a close reports the loss by name', (t) => {
  const { conn, log, attach } = setup(t);
  const a = attach('a');
  conn.sendBytes(LONG());
  attach('b');
  t.mock.timers.tick(LONG_PONG_TIMEOUT_MS - 1);
  a.pong();
  t.mock.timers.tick(LONG_PONG_TIMEOUT_MS - 1);
  assert.equal(a.closed, false);
  assert.deepEqual(log.lost, []);
  t.mock.timers.tick(1);
  assert.equal(a.closed, true);
  assert.deepEqual(log.lost, ['a']);

  const b = attach('b');
  conn.sendBytes(LONG());
  attach('c');
  b.drop();
  assert.deepEqual(log.lost, ['a', 'b']);
  assert.equal(conn.sendPending, false);
  conn.detach();
});

test('the active socket breaking or dying during a long send reports the loss; otherwise not', (t) => {
  const { conn, log, attach } = setup(t);
  attach('a').drop();
  assert.deepEqual(log.lost, []);

  const b = attach('b');
  conn.sendBytes(LONG());
  b.pong(3); // all delivered
  b.drop();
  assert.deepEqual(log.lost, []);

  const c = attach('c');
  conn.sendBytes(LONG());
  conn.ping(); // a later heartbeat ping does not make the send longer
  c.pong(3);
  assert.equal(conn.sendPending, false);
  conn.sendBytes(LONG());
  c.drop();
  assert.deepEqual(log.lost, ['c']);

  attach('d');
  conn.sendBytes(LONG());
  t.mock.timers.tick(LONG_PONG_TIMEOUT_MS); // declared dead
  assert.deepEqual(log.lost, ['c', 'd']);

  const e = attach('e');
  conn.sendBytes(LONG());
  e.readyState = 2; // closing, close event not yet delivered
  attach('f');
  assert.deepEqual(log.lost, ['c', 'd', 'e']);

  const f = conn.ws;
  conn.sendBytes(LONG());
  f.drop(4404);
  assert.deepEqual(log.lost, ['c', 'd', 'e', 'f']);
  conn.detach();
});

test('switching back waits for the old socket, by id when known', (t) => {
  const { conn, sockets, log, attach } = setup(t);
  const a = attach('a', '$1');
  conn.sendBytes(LONG());
  attach('b', '$2');

  conn.attach('a-renamed', '$1');
  assert.equal(sockets.length, 2);
  assert.equal(log.status.at(-1), 'connecting');
  assert.deepEqual(log.hold, [true]);
  conn.wake(); // back to the foreground: still no second socket
  conn.send('dropped');
  assert.equal(sockets.length, 2);

  a.pong(3);
  assert.equal(sockets.length, 3);
  assert.match(sockets[2].url, /id=%241/);
  sockets[2].open();
  assert.deepEqual(log.hold, [true, false]);
  assert.equal(log.status.at(-1), 'connected');
  conn.detach();
});

test('switching back after a failed old socket connects; another id of the same name does not wait', (t) => {
  const { conn, sockets, log, attach } = setup(t);
  const a = attach('a');
  conn.sendBytes(LONG());
  attach('b');
  conn.attach('a'); // no ids: compared by name
  assert.equal(sockets.length, 2);
  a.drop();
  assert.deepEqual(log.lost, ['a']);
  assert.equal(sockets.length, 3);
  sockets[2].open();

  conn.attach('a', '$1');
  sockets[3].open();
  conn.sendBytes(LONG());
  conn.attach('a', '$9'); // a new session that took the name
  assert.equal(sockets.length, 5);
  conn.shutdown();
});

test('going to a third session cancels the waiting attach', (t) => {
  const { conn, sockets, log, attach } = setup(t);
  const a = attach('a');
  conn.sendBytes(LONG());
  attach('b');
  conn.attach('a');
  attach('c');
  assert.deepEqual(log.hold, [true, false]);
  a.pong(3);
  assert.equal(sockets.length, 3);
  assert.equal(conn.name, 'c');
  conn.detach();
});

test('shutdown (logout) closes every socket at once without a notice; a 4401 on an old socket is a lost login', (t) => {
  const { conn, log, attach } = setup(t);
  const a = attach('a');
  conn.sendBytes(LONG());
  const b = attach('b');
  conn.sendBytes(LONG());
  conn.shutdown();
  assert.deepEqual([a.closed, b.closed, conn.sendPending], [true, true, false]);
  t.mock.timers.tick(LONG_PONG_TIMEOUT_MS * 2);
  assert.deepEqual(log.lost, []);

  const c = attach('c');
  conn.sendBytes(LONG());
  attach('d');
  c.drop(4401);
  assert.equal(log.auth, 1);
  conn.shutdown();
});
