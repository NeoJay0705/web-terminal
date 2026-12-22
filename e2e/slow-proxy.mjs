// Slow-link TCP proxy shared by the browser tests.
import { promises as dnsPromises } from 'node:dns';
import net from 'node:net';

// Small Node net TCP forwarding proxy for the slow-link test:
// - Binds 127.0.0.1:<serverPort> (free because web-terminal only listens on Tailscale IPs).
// - Forwards to <tailscaleIP>:<serverPort> so the browser still visits https://<dns>:<serverPort>/
//   with full Let's Encrypt TLS validation and exact Origin matching.
// - Once a TCP connection sends > 16 KiB client->server (the 1 MB upload), throttles client->server
//   to ~rateBps (100 KB/s) and delays server->client frames by pongDelayMs (6 s > 5 s).
// - cut() destroys the throttled connections, like a link that breaks.
export async function startSlowTcpProxy({ targetHost, port, rateBps = 100 * 1024, pongDelayMs = 6000 }) {
  const { address: targetIP } = await dnsPromises.lookup(targetHost);
  const sockets = new Set();
  const throttled = new Set();
  const server = net.createServer((client) => {
    sockets.add(client);
    const upstream = net.connect({ host: targetIP, port });
    sockets.add(upstream);

    let c2sBytes = 0;
    let slowActive = false;
    const c2sQueue = [];
    let c2sDraining = false;
    let c2sTimer = null;
    let endTimer = null;

    const s2cQueue = [];
    let s2cTimer = null;

    const cleanup = () => {
      clearTimeout(c2sTimer);
      clearTimeout(s2cTimer);
      clearInterval(endTimer);
      throttled.delete(client);
      sockets.delete(client);
      sockets.delete(upstream);
    };

    const drainC2S = () => {
      if (c2sDraining || c2sQueue.length === 0) return;
      if (upstream.destroyed) { c2sQueue.length = 0; return; }
      c2sDraining = true;
      const chunk = c2sQueue[0];
      const sliceSize = 4096;
      const part = chunk.length > sliceSize ? chunk.subarray(0, sliceSize) : chunk;
      if (chunk.length > sliceSize) c2sQueue[0] = chunk.subarray(sliceSize);
      else c2sQueue.shift();

      upstream.write(part);
      const waitMs = Math.max(5, Math.round((part.length / rateBps) * 1000));
      c2sTimer = setTimeout(() => {
        c2sDraining = false;
        if (c2sQueue.length === 0 && !client.destroyed) client.resume();
        drainC2S();
      }, waitMs);
    };

    const scheduleS2C = () => {
      if (s2cTimer || s2cQueue.length === 0) return;
      const delay = Math.max(0, s2cQueue[0].at - Date.now());
      s2cTimer = setTimeout(() => {
        s2cTimer = null;
        const now = Date.now();
        while (s2cQueue.length > 0 && s2cQueue[0].at <= now) {
          const item = s2cQueue.shift();
          if (!client.destroyed) client.write(item.buf);
        }
        scheduleS2C();
      }, delay);
    };

    client.on('data', (buf) => {
      c2sBytes += buf.length;
      if (!slowActive && c2sBytes > 16 * 1024) {
        slowActive = true;
        throttled.add(client);
      }
      if (!slowActive) {
        if (!upstream.destroyed) upstream.write(buf);
        return;
      }
      c2sQueue.push(buf);
      if (c2sQueue.length > 8) client.pause();
      drainC2S();
    });

    upstream.on('data', (buf) => {
      if (!slowActive) {
        if (!client.destroyed) client.write(buf);
        return;
      }
      s2cQueue.push({ buf, at: Date.now() + pongDelayMs });
      scheduleS2C();
    });

    client.on('end', () => {
      if (!slowActive) upstream.end();
      else {
        endTimer = setInterval(() => {
          if (c2sQueue.length === 0 && !c2sDraining) {
            clearInterval(endTimer);
            upstream.end();
          }
        }, 50);
      }
    });
    upstream.on('end', () => {
      if (s2cQueue.length === 0) client.end();
    });
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => { cleanup(); upstream.destroy(); });
    upstream.on('close', () => { cleanup(); client.destroy(); });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    cut: () => {
      for (const s of throttled) s.destroy();
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
