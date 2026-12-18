// WebSocket connection with heartbeat and reconnect (F9). No DOM access.

export const PING_INTERVAL_MS = 10000;
export const PONG_TIMEOUT_MS = 5000;
export const CONNECT_TIMEOUT_MS = 10000;

// 1, 2, 4, 8, 15, 15 ... seconds
export function backoffDelay(attempt) {
  return Math.min(15, 2 ** attempt) * 1000;
}

const encoder = new TextEncoder();

// opts: api, getSize() -> {cols, rows}, onData(Uint8Array), onReset(),
//       onStatus('connecting'|'connected'|'retrying'|'failed'), onAuthLost(), onGone(msg)
export class Connection {
  constructor(opts) {
    this.o = opts;
    this.name = null;
    this.active = false;
    this.ws = null;
    this.attempt = 0;
    this.failed = false; // last attempt could not connect at all
    this.timer = null;
    this.connectTimer = null;
    this.hb = null;
    this.pongTimer = null;
    this.run = 0;
  }

  get isOpen() {
    return !!this.ws && this.ws.readyState === 1;
  }

  attach(name) {
    this.detach();
    this.name = name;
    this.active = true;
    this.attempt = 0;
    this.failed = false;
    this.o.onStatus('connecting');
    this.openSocket();
  }

  detach() {
    this.active = false;
    this.name = null;
    this.run++;
    clearTimeout(this.timer);
    this.timer = null;
    this.stopHeartbeat();
    this.dropSocket();
  }

  send(data) {
    if (this.isOpen) this.ws.send(encoder.encode(data));
  }

  sendBytes(bytes) {
    if (this.isOpen) this.ws.send(bytes);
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
    const url = `${proto}//${loc.host}/ws?session=${encodeURIComponent(this.name)}&cols=${cols}&rows=${rows}`;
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
        if (msg && msg.t === 'pong') this.clearPong();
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
    try {
      await this.o.api.me();
      if (run !== this.run) return;
      const list = await this.o.api.sessions();
      if (run !== this.run) return;
      if (!list.some((s) => s.name === name)) {
        this.detach();
        this.o.onGone('session 已結束');
        return;
      }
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
    this.clearPong();
  }

  clearPong() {
    clearTimeout(this.pongTimer);
    this.pongTimer = null;
  }

  ping() {
    if (!this.isOpen) return;
    try {
      this.ws.send('{"t":"ping"}');
    } catch {
      /* the pong timeout handles it */
    }
    if (!this.pongTimer) {
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        this.dead();
      }, PONG_TIMEOUT_MS);
    }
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
