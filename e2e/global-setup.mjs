// Starts the REAL web-terminal binary with full isolation (design 5.1):
//   - unique tmux socket name + private TMUX_TMPDIR (the user's tmux is never touched)
//   - private XDG_CONFIG_HOME with a runtime-generated password
// and tears everything down afterwards (returned function).
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, openSync, readFileSync, existsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function canConnect(host, port) {
  return new Promise((resolve) => {
    const c = net.connect({ host, port });
    c.once('connect', () => { c.destroy(); resolve(true); });
    c.once('error', () => resolve(false));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default async function globalSetup() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'wt-e2e-'));
  const tmuxTmp = path.join(tmp, 'tmux');
  const config = path.join(tmp, 'config');
  const tmuxSocket = `wt-e2e-${randomBytes(6).toString('hex')}`;
  const password = randomBytes(12).toString('base64url'); // 16 chars
  let server = null;

  const cleanTmuxEnv = { ...process.env, TMUX_TMPDIR: tmuxTmp };
  delete cleanTmuxEnv.TMUX;
  delete cleanTmuxEnv.TMUX_PANE;

  const teardown = async () => {
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      for (let i = 0; i < 50 && server.exitCode === null; i++) await sleep(100);
      if (server.exitCode === null) server.kill('SIGKILL');
    }
    // Only ever our own test socket (-L) and private TMUX_TMPDIR.
    spawnSync('tmux', ['-L', tmuxSocket, 'kill-server'], { env: cleanTmuxEnv, stdio: 'ignore' });
    rmSync(tmp, { recursive: true, force: true });
  };

  try {
    execFileSync('mkdir', ['-p', tmuxTmp, config]);
    execFileSync('chmod', ['700', tmuxTmp, config]);

    let bin = process.env.WT_E2E_BIN;
    if (!bin) {
      bin = path.join(tmp, 'web-terminal');
      execFileSync('go', ['build', '-o', bin, './cmd/web-terminal'], { cwd: repoRoot, stdio: 'inherit' });
    }

    const baseEnv = { ...cleanTmuxEnv, XDG_CONFIG_HOME: config };
    const pw = spawnSync(bin, ['passwd'], { input: `${password}\n`, env: baseEnv, encoding: 'utf8' });
    if (pw.status !== 0) throw new Error(`passwd failed: ${pw.stderr}`);

    const status = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', maxBuffer: 64 << 20 }));
    const dns = String(status.Self.DNSName).replace(/\.$/, '');
    if (!dns) throw new Error('tailscale status: Self.DNSName is empty');

    const port = await freePort();
    const logPath = path.join(tmp, 'server.log');
    const logFd = openSync(logPath, 'w');
    server = spawn(bin, ['serve', '--port', String(port), '--tmux-socket', tmuxSocket], {
      env: baseEnv,
      stdio: ['ignore', logFd, logFd],
    });
    writeFileSync(path.join(tmp, 'server.pid'), String(server.pid));

    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      if (server.exitCode !== null) {
        throw new Error('server exited early: ' + readFileSync(logPath, 'utf8').replace(/\d+\.\d+\.\d+\.\d+|[0-9a-f:]*:[0-9a-f:]+/g, '<ip>'));
      }
      up = existsSync(logPath) && /listening on/.test(readFileSync(logPath, 'utf8')) && (await canConnect(dns, port));
      if (!up) await sleep(100);
    }
    if (!up) throw new Error('server did not start listening in time');

    process.env.WT_E2E_URL = `https://${dns}:${port}/`;
    process.env.WT_E2E_PASSWORD = password;
    process.env.WT_E2E_TMUX_SOCKET = tmuxSocket;
    process.env.WT_E2E_TMUX_TMPDIR = tmuxTmp;
  } catch (e) {
    await teardown();
    throw e;
  }
  return teardown;
}
