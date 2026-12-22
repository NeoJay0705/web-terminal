// WebSocket connection with heartbeat and reconnect (F9). No DOM access.

export const PING_INTERVAL_MS = 10000;
export const PONG_TIMEOUT_MS = 5000;
export const LONG_PONG_TIMEOUT_MS = 30000;
export const LONG_SEND_BYTES = 4096;
export const CHUNK_SIZE = 32768;
export const CONNECT_TIMEOUT_MS = 10000;

const ESC_GUARD = 16;

// Split bytes into chunks <= size without cutting inside a UTF-8 character or
// leaving an ESC byte within the last 16 bytes of a cut chunk. Always makes
// progress even when input contains no valid cut point.
export function chunkBytes(bytes, size = CHUNK_SIZE) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const step = Math.max(1, Math.floor(size) || CHUNK_SIZE);
  if (data.length === 0) return [];
  if (data.length <= step) return [data];
  const parts = [];
  let offset = 0;
  while (offset < data.length) {
    if (data.length - offset <= step) {
      parts.push(data.subarray(offset));
      break;
    }
    let end = offset + step;
    // Back up past UTF-8 continuation bytes (10xxxxxx) so multi-byte characters stay intact.
    let utfEnd = end;
    while (utfEnd > offset && (data[utfEnd] & 0xc0) === 0x80) {
      utfEnd--;
    }
    if (utfEnd > offset) end = utfEnd;
    // Keep escape sequences (such as ESC[201~) out of the trailing 16 bytes of a chunk.
    const escFloor = Math.max(offset + 1, end - ESC_GUARD);
    for (let i = end - 1; i >= escFloor; i--) {
      if (data[i] === 0x1b) {
        end = i;
        break;
      }
    }
    parts.push(data.subarray(offset, end));
    offset = end;
  }
  return parts;
}

// 1, 2, 4, 8, 15, 15 ... seconds
export function backoffDelay(attempt) {
  return Math.min(15, 2 ** attempt) * 1000;
}

const encoder = new TextEncoder();

function closeSocket(ws) {
  ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
  try {
    ws.close();
  } catch {
    /* ignore */
  }
}

// A detached socket that still has to deliver a long send. It shows nothing and
// sends nothing; it closes when every pong is back, or LONG_PONG_TIMEOUT_MS
// after the last one. onEnd(this, delivered, closeCode) is called once.
class Finishing {
  constructor(ws, name, id, pongs, onEnd) {
    Object.assign(this, { ws, name, id, pongs, onEnd, timer: null });
    ws.onopen = ws.onerror = null;
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let msg = null;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg || msg.t !== 'pong') return;
      if (--this.pongs > 0) this.arm();
      else this.end(true);
    };
    ws.onclose = (ev) => this.end(false, ev.code);
    this.arm();
  }

  arm() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.end(false), LONG_PONG_TIMEOUT_MS);
  }

  cancel() {
    clearTimeout(this.timer);
    closeSocket(this.ws);
  }

  end(delivered, code) {
    this.cancel();
    this.onEnd(this, delivered, code);
  }
}

// opts: api, getSize() -> {cols, rows}, onData(Uint8Array), onReset(),
//       onStatus('connecting'|'connected'|'retrying'|'failed'), onAuthLost(), onGone(msg),
//       onScrollback(), onSession(name, id),
//       onSendLost(name): a long send to that session may be incomplete,
//       onHold(held): attaching waits for an earlier long send to the same session
export class Connection {
  constructor(opts) {
    this.o = opts;
    this.name = null;
    this.id = null;
    this.active = false;
    this.ws = null;
    this.attempt = 0;
    this.failed = false; // last attempt could not connect at all
    this.timer = null;
    this.connectTimer = null;
    this.hb = null;
    this.pongTimer = null;
    this.pongIsLong = false;
    this.pendingPings = 0;
    this.longPongs = 0; // pongs still due before the last long send is delivered
    this.finishing = []; // detached sockets still delivering a long send
    this.held = false;
    this.run = 0;
  }

  get isOpen() {
    return !!this.ws && this.ws.readyState === 1;
  }

  // Is any long send still on its way?
  get sendPending() {
    return this.longPongs > 0 || this.finishing.length > 0;
  }

  attach(name, id = null) {
    this.detach();
    this.name = name;
    this.id = id || null;
    this.active = true;
    this.attempt = 0;
    this.failed = false;
    this.o.onStatus('connecting');
    this.openSocket();
  }

  detach() {
    this.finishSocket(); // while name and id are still known
    this.active = false;
    this.name = null;
    this.id = null;
    this.run++;
    clearTimeout(this.timer);
    this.timer = null;
    this.stopHeartbeat();
    this.dropSocket();
    this.hold(false);
  }

  // Logout or lost login: close everything at once, without notices.
  shutdown() {
    this.longPongs = 0;
    for (const f of this.finishing) f.cancel();
    this.finishing = [];
    this.detach();
  }

  // Before a detach: keep the socket in the background while a long send is on it.
  finishSocket() {
    if (this.longPongs === 0) return;
    if (!this.isOpen) {
      this.reportLost();
      return;
    }
    this.finishing.push(new Finishing(
      this.ws, this.name, this.id, this.pendingPings,
      (f, delivered, code) => this.finished(f, delivered, code),
    ));
    this.ws = null;
    this.longPongs = 0;
  }

  finished(f, delivered, code) {
    this.finishing = this.finishing.filter((x) => x !== f);
    if (code === 4401) {
      this.o.onAuthLost();
      return;
    }
    if (!delivered && this.o.onSendLost) this.o.onSendLost(f.name);
    if (this.held && this.active && !this.ws) this.openSocket();
  }

  // The active socket is about to be discarded.
  reportLost() {
    if (this.longPongs === 0) return;
    this.longPongs = 0;
    if (this.o.onSendLost) this.o.onSendLost(this.name);
  }

  // Is an earlier long send to the current session still on its way?
  blocked() {
    return this.finishing.some((f) => (f.id && this.id ? f.id === this.id : f.name === this.name));
  }

  hold(held) {
    if (this.held === held) return;
    this.held = held;
    if (this.o.onHold) this.o.onHold(held);
  }

  send(data) {
    if (!this.isOpen) return;
    this.sendBytes(encoder.encode(data));
  }

  sendBytes(bytes) {
    if (!this.isOpen) return;
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (data.length === 0) return;
    const longSend = data.length > LONG_SEND_BYTES;
    for (const part of chunkBytes(data)) {
      this.ws.send(part);
      if (longSend) {
        this.sendPing(LONG_PONG_TIMEOUT_MS);
        this.longPongs = this.pendingPings;
      }
    }
  }

  sendResize(cols, rows) {
    if (this.isOpen) this.ws.send(JSON.stringify({ t: 'resize', cols, rows }));
  }

  // Live scroll (C6): dir 'up' (older content) | 'down', n 1..10. Dropped unless the socket is open.
  sendWheel(dir, n) {
    if (this.isOpen) this.ws.send(JSON.stringify({ t: 'wheel', dir, n }));
  }

  clearConnectTimer() {
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  dropSocket() {
    this.clearConnectTimer();
    const ws = this.ws;
    this.ws = null;
    if (ws) closeSocket(ws);
  }

  openSocket() {
    this.dropSocket();
    // A second client now could type into the middle of the unfinished text.
    if (this.blocked()) {
      this.hold(true);
      return;
    }
    const { cols, rows } = this.o.getSize();
    const loc = this.o.location || location;
    const WS = this.o.WebSocket || WebSocket;
    const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
    // With an id the server ignores the name, which another session may have taken.
    const id = this.id ? `&id=${encodeURIComponent(this.id)}` : '';
    const url = `${proto}//${loc.host}/ws?session=${encodeURIComponent(this.name)}&cols=${cols}&rows=${rows}${id}`;
    let ws;
    try {
      ws = new WS(url);
    } catch {
      this.lost(false);
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    let opened = false;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ws !== ws || ws.readyState !== 0) return;
      this.dropSocket();
      this.lost(false);
    }, CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.clearConnectTimer();
      opened = true;
      this.attempt = 0;
      this.failed = false;
      this.hold(false);
      this.o.onReset(); // tmux redraws the screen after attach
      this.o.onStatus('connected');
      this.startHeartbeat();
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        let msg = null;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (!msg) return;
        if (msg.t === 'pong') this.onPong();
        else if (msg.t === 'scrollback' && this.o.onScrollback) this.o.onScrollback();
        else if (msg.t === 'session' && typeof msg.name === 'string' && msg.name) {
          this.name = msg.name;
          if (this.o.onSession) this.o.onSession(msg.name);
        }
      } else {
        this.o.onData(new Uint8Array(ev.data));
      }
    };
    ws.onerror = () => {}; // onclose follows
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.clearConnectTimer();
      this.ws = null;
      this.reportLost();
      this.stopHeartbeat();
      if (ev.code === 4401) {
        this.detach();
        this.o.onAuthLost();
      } else if (ev.code === 4404) {
        this.detach();
        this.o.onGone('session 已結束');
      } else {
        this.lost(opened);
      }
    };
  }

  // Connection lost (or never established): schedule a backoff retry.
  lost(opened) {
    if (!this.active) return;
    this.hold(false); // no longer waiting for an earlier send
    if (!opened) this.failed = true;
    this.o.onStatus(this.failed ? 'failed' : 'retrying');
    this.schedule();
  }

  schedule() {
    if (!this.active || this.timer) return;
    const delay = backoffDelay(this.attempt++);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.reconnect();
    }, delay);
  }

  // Check login + session existence, then reattach.
  async reconnect() {
    if (!this.active) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.reportLost();
    this.stopHeartbeat();
    this.dropSocket();
    const run = ++this.run;
    this.o.onStatus(this.failed ? 'failed' : 'retrying');
    const name = this.name;
    const id = this.id;
    try {
      await this.o.api.me();
      if (run !== this.run) return;
      const list = await this.o.api.sessions();
      if (run !== this.run) return;
      const found = (id ? list.find((s) => s.id === id) : null)
        || list.find((s) => s.name === name);
      if (!found) {
        this.detach();
        this.o.onGone('session 已結束');
        return;
      }
      const nextId = found.id || null;
      const changed = found.name !== this.name || nextId !== this.id;
      this.name = found.name;
      this.id = nextId;
      if (changed && this.o.onSession) this.o.onSession(found.name, nextId);
    } catch (e) {
      if (run !== this.run) return;
      if (e && e.status === 401) {
        this.detach();
        this.o.onAuthLost();
        return;
      }
      this.failed = true;
      this.o.onStatus('failed');
      this.schedule();
      return;
    }
    this.openSocket();
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.hb = setInterval(() => this.ping(), PING_INTERVAL_MS);
  }

  stopHeartbeat() {
    clearInterval(this.hb);
    this.hb = null;
    this.pendingPings = 0;
    this.longPongs = 0;
    this.clearPong();
  }

  clearPong() {
    clearTimeout(this.pongTimer);
    this.pongTimer = null;
    this.pongIsLong = false;
  }

  armPong(ms) {
    clearTimeout(this.pongTimer);
    this.pongIsLong = ms === LONG_PONG_TIMEOUT_MS;
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      this.pongIsLong = false;
      this.dead();
    }, ms);
  }

  onPong() {
    if (this.pendingPings > 0) this.pendingPings--;
    if (this.longPongs > 0) this.longPongs--;
    if (this.pendingPings === 0) {
      this.clearPong();
    } else {
      this.armPong(LONG_PONG_TIMEOUT_MS);
    }
  }

  sendPing(timeoutMs) {
    if (!this.isOpen) return;
    try {
      this.ws.send('{"t":"ping"}');
    } catch {
      /* the pong timeout handles it */
    }
    this.pendingPings++;
    if (timeoutMs === LONG_PONG_TIMEOUT_MS) {
      if (!this.pongTimer || !this.pongIsLong) this.armPong(LONG_PONG_TIMEOUT_MS);
    } else if (!this.pongTimer) {
      this.armPong(PONG_TIMEOUT_MS);
    }
  }

  ping() {
    this.sendPing(PONG_TIMEOUT_MS);
  }

  // No pong in time: close and reconnect.
  dead() {
    if (!this.active) return;
    this.reportLost();
    this.stopHeartbeat();
    this.dropSocket();
    this.lost(true);
  }

  // visibilitychange (visible) / online: reconnect immediately if not open.
  wake() {
    if (!this.active || this.blocked()) return;
    if (this.isOpen) {
      this.ping(); // verify a possibly half-dead socket
      return;
    }
    this.attempt = 0;
    this.reconnect();
  }
}
