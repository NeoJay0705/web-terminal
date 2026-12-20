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

// Synthetic "speech" for Chrome's fake microphone: 48 kHz mono 16-bit PCM, ~3 s,
// syllable-like bursts (AM 3 Hz) of a 300 Hz + 1200 Hz mix at about -20 dBFS RMS.
// Generated at setup time; no recording, nothing stored in the repo.
function fakeMicWav() {
  const rate = 48000;
  const n = rate * 3;
  const pcm = Buffer.alloc(44 + n * 2);
  pcm.write('RIFF', 0, 'latin1');
  pcm.writeUInt32LE(36 + n * 2, 4);
  pcm.write('WAVEfmt ', 8, 'latin1');
  pcm.writeUInt32LE(16, 16);
  pcm.writeUInt16LE(1, 20);
  pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(rate, 24);
  pcm.writeUInt32LE(rate * 2, 28);
  pcm.writeUInt16LE(2, 32);
  pcm.writeUInt16LE(16, 34);
  pcm.write('data', 36, 'latin1');
  pcm.writeUInt32LE(n * 2, 40);
  const amp = 0.22 * 32767 * 0.9; // measured RMS of the whole clip is about -20 dBFS (peak about -11)
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 3 * t);
    const v = (Math.sin(2 * Math.PI * 300 * t) + Math.sin(2 * Math.PI * 1200 * t)) * 0.5 * (0.6 + 0.8 * env);
    pcm.writeInt16LE(Math.round(v * amp), 44 + i * 2);
  }
  return pcm;
}

// Synthetic "speech" with pauses for long-voice segmentation e2e (VV15):
// 48 kHz mono 16-bit PCM, repeating 4.0 s of speech bursts + 0.8 s of digital silence
// (Chrome loops the file continuously).
function fakeMicGappedWav() {
  const rate = 48000;
  const speechN = rate * 4; // 4.0 s speech
  const gapN = Math.round(rate * 0.8); // 0.8 s digital silence
  const n = speechN + gapN;
  const pcm = Buffer.alloc(44 + n * 2);
  pcm.write('RIFF', 0, 'latin1');
  pcm.writeUInt32LE(36 + n * 2, 4);
  pcm.write('WAVEfmt ', 8, 'latin1');
  pcm.writeUInt32LE(16, 16);
  pcm.writeUInt16LE(1, 20);
  pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(rate, 24);
  pcm.writeUInt32LE(rate * 2, 28);
  pcm.writeUInt16LE(2, 32);
  pcm.writeUInt16LE(16, 34);
  pcm.write('data', 36, 'latin1');
  pcm.writeUInt32LE(n * 2, 40);
  const amp = 0.22 * 32767 * 0.9;
  for (let i = 0; i < speechN; i++) {
    const t = i / rate;
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 3 * t);
    const v = (Math.sin(2 * Math.PI * 300 * t) + Math.sin(2 * Math.PI * 1200 * t)) * 0.5 * (0.6 + 0.8 * env);
    pcm.writeInt16LE(Math.round(v * amp), 44 + i * 2);
  }
  // Remaining gapN samples are already zero (digital silence).
  return pcm;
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

    const micWav = path.join(tmp, 'fake-mic.wav');
    writeFileSync(micWav, fakeMicWav());
    const micGappedWav = path.join(tmp, 'fake-mic-gapped.wav');
    writeFileSync(micGappedWav, fakeMicGappedWav());
    const fakeAgy = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agy.mjs'); // executable in the repo
    const cleanLog = path.join(tmp, 'fake-agy-clean.log');
    const eventsLog = path.join(tmp, 'fake-agy-events.log');
    writeFileSync(cleanLog, '');
    writeFileSync(eventsLog, '');

    const status = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', maxBuffer: 64 << 20 }));
    const dns = String(status.Self.DNSName).replace(/\.$/, '');
    if (!dns) throw new Error('tailscale status: Self.DNSName is empty');

    const port = await freePort();
    const logPath = path.join(tmp, 'server.log');
    const logFd = openSync(logPath, 'w');
    server = spawn(bin, ['serve', '--port', String(port), '--tmux-socket', tmuxSocket, '--agy', fakeAgy], {
      env: { ...baseEnv, WT_FAKE_AGY_CLEAN_LOG: cleanLog, WT_FAKE_AGY_EVENTS: eventsLog },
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
    process.env.WT_E2E_FAKE_MIC_WAV = micWav;
    process.env.WT_E2E_FAKE_MIC_GAPPED_WAV = micGappedWav;
    process.env.WT_E2E_FAKE_AGY_CLEAN_LOG = cleanLog;
    process.env.WT_E2E_FAKE_AGY_EVENTS = eventsLog;
  } catch (e) {
    await teardown();
    throw e;
  }
  return teardown;
}
