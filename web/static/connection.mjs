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

// opts: api, getSize() -> {cols, rows}, onData(Uint8Array), onReset(),
//       onStatus('connecting'|'connected'|'retrying'|'failed'), onAuthLost(), onGone(msg),
//       onScrollback(), onSession(name, id)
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
    this.run = 0;
  }

  get isOpen() {
    return !!this.ws && this.ws.readyState === 1;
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
    this.active = false;
    this.name = null;
    this.id = null;
    this.run++;
    clearTimeout(this.timer);
    this.timer = null;
    this.stopHeartbeat();
    this.dropSocket();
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
      if (longSend) this.sendPing(LONG_PONG_TIMEOUT_MS);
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
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }

  openSocket() {
    this.dropSocket();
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
    this.stopHeartbeat();
    this.dropSocket();
    this.lost(true);
  }

  // visibilitychange (visible) / online: reconnect immediately if not open.
  wake() {
    if (!this.active) return;
    if (this.isOpen) {
      this.ping(); // verify a possibly half-dead socket
      return;
    }
    this.attempt = 0;
    this.reconnect();
  }
}
