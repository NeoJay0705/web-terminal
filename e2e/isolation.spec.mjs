// Checks the isolation set in global-setup.mjs; also part of real.config.mjs.
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const KEYS = ['HOME', 'HISTFILE', 'LESSHISTFILE'];

test('isolation: test tmux panes and the test server have a private HOME and HISTFILE=/dev/null', async () => {
  const home = process.env.WT_E2E_HOME;
  expect(home, 'global-setup must set a private HOME').toBeTruthy();
  expect(home, 'must differ from the home in the password database').not.toBe(os.userInfo().homedir);
  const want = [home, '/dev/null', '-'];

  const env = { ...process.env, TMUX_TMPDIR: process.env.WT_E2E_TMUX_TMPDIR };
  delete env.TMUX;
  delete env.TMUX_PANE;
  const tmux = (...args) => execFileSync('tmux', ['-L', process.env.WT_E2E_TMUX_SOCKET, ...args], { env, stdio: 'ignore' });

  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-e2e-iso-'));
  const out = path.join(dir, 'env');
  try {
    tmux('new-session', '-d', '-s', 'isolation', '--', 'sh', '-c',
      'printf \'%s\\n\' "$HOME" "$HISTFILE" "$LESSHISTFILE" >"$1.tmp" && mv "$1.tmp" "$1"; exec sleep 30', 'sh', out);
    await expect.poll(() => {
      try { return readFileSync(out, 'utf8').split('\n').slice(0, 3); } catch { return null; }
    }, { message: 'environment of a test tmux pane' }).toEqual(want);
  } finally {
    try { tmux('kill-session', '-t', '=isolation'); } catch { /* not started */ }
    rmSync(dir, { recursive: true, force: true });
  }

  // The server creates tmux sessions for the page, so it needs the same values.
  const serverEnv = readFileSync(`/proc/${process.env.WT_E2E_SERVER_PID}/environ`, 'utf8').split('\0');
  expect(KEYS.map((k) => serverEnv.find((kv) => kv.startsWith(`${k}=`))?.slice(k.length + 1)),
    'environment of the test server').toEqual(want);
});
