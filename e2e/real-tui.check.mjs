// T6a repeatable browser tests against real Pi and real agy (and bash/less/vim).
// Run via: cd e2e && npx playwright test -c real.config.mjs
// Never matched by default playwright.config.mjs (*.spec.mjs).
import { test, expect } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const URL_ = () => process.env.WT_E2E_URL;
const PASSWORD = () => process.env.WT_E2E_PASSWORD;
const SOCK = () => process.env.WT_E2E_TMUX_SOCKET;
const TMUX_TMPDIR = () => process.env.WT_E2E_TMUX_TMPDIR;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findInPath(cmd) {
  const r = spawnSync('sh', ['-c', 'command -v "$1"', '_', cmd], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const p = (r.stdout || '').trim();
  return p || null;
}

const PI_BIN = findInPath('pi');
const AGY_BIN = findInPath('agy');
const VIM_BIN = findInPath('vim');
const HAS_PI = Boolean(PI_BIN);
const HAS_AGY = Boolean(AGY_BIN);
const HAS_VIM = Boolean(VIM_BIN);

function hasDejaVuSansMono() {
  try {
    const out = execFileSync('fc-list', [':', 'family'], { encoding: 'utf8' });
    return out.split('\n').some((l) => l.split(',').some((f) => f.trim() === 'DejaVu Sans Mono'));
  } catch {
    return false;
  }
}

function cleanTmuxEnv() {
  const env = { ...process.env, TMUX_TMPDIR: TMUX_TMPDIR() };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

function tmux(...args) {
  return execFileSync('tmux', ['-L', SOCK(), ...args], {
    env: cleanTmuxEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 << 20,
  });
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rparen = stat.lastIndexOf(')');
    if (rparen >= 0 && stat[rparen + 2] === 'Z') return false;
  } catch {
    return false;
  }
  return true;
}

function panePidsFor(...listPanesArgs) {
  if (!SOCK() || !TMUX_TMPDIR()) return [];
  const r = spawnSync('tmux', ['-L', SOCK(), 'list-panes', ...listPanesArgs, '-F', '#{pane_pid}'], {
    env: cleanTmuxEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (r.status !== 0 || !r.stdout) return [];
  return r.stdout.split('\n').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 1);
}

function collectDescendantPids(rootPids) {
  const roots = rootPids.filter((p) => Number.isInteger(p) && p > 1 && p !== process.pid);
  if (roots.length === 0) return [];
  const childrenByParent = new Map();
  const r = spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.status === 0 && r.stdout) {
    for (const line of r.stdout.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
      childrenByParent.get(ppid).push(pid);
    }
  }
  const collected = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (collected.has(cur) || cur <= 1 || cur === process.pid) continue;
    collected.add(cur);
    for (const ch of childrenByParent.get(cur) || []) {
      if (!collected.has(ch)) queue.push(ch);
    }
  }
  return [...collected];
}

function waitOrKillPidsSync(pids, timeoutMs = 5000) {
  if (!pids.length) return;
  let alive = pids.filter(isPidAlive);
  const deadline = Date.now() + timeoutMs;
  while (alive.length > 0 && Date.now() < deadline) {
    sleepSync(50);
    alive = alive.filter(isPidAlive);
  }
  if (alive.length > 0) {
    for (const pid of alive) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    const killDeadline = Date.now() + 1000;
    while (alive.length > 0 && Date.now() < killDeadline) {
      sleepSync(50);
      alive = alive.filter(isPidAlive);
    }
  }
}

function killSessionSafe(name) {
  const pids = collectDescendantPids(panePidsFor('-s', '-t', `=${name}`));
  try { tmux('kill-session', '-t', `=${name}`); } catch { /* already gone */ }
  waitOrKillPidsSync(pids, 5000);
}

function windowSizeOf(sess) {
  return tmux('display-message', '-p', '-t', `=${sess}:`, '#{window_width} #{window_height}').trim();
}

function windowOptOf(sess, opt) {
  return tmux('show-options', '-wqv', '-t', `=${sess}:`, opt).trim();
}

function oneLine(v) {
  return String(v).replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

function record(expectText, actualText) {
  console.log(`EXPECT ${oneLine(expectText)} | ACTUAL ${oneLine(actualText)}`);
}

const rowsOf = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#term .xterm-rows > div')].map((r) => r.textContent.replace(/\u00a0/g, ' ').trimEnd()));

const rowCountOf = (page) => page.evaluate(() =>
  document.querySelectorAll('#term .xterm-rows > div').length);

const cursorRow = (page) => page.evaluate(() => {
  const c = document.querySelector('#term .xterm-rows .xterm-cursor');
  return c && c.parentElement ? c.parentElement.textContent.replace(/\u00a0/g, ' ').trimEnd() : '';
});

async function termCenter(page) {
  const box = await page.locator('#term').boundingBox();
  expect(box, '#term bounding box').not.toBeNull();
  return { box, x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
}

function watch(page, allowed = []) {
  const bad = [];
  page.on('pageerror', (e) => bad.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (/Failed to load resource: the server responded with a status of (401|429)/.test(t)) return;
    if (allowed.some((re) => re.test(t))) return;
    bad.push(`console.error: ${t}`);
  });
  return bad;
}

const CSP_HOOK = () => {
  document.addEventListener('securitypolicyviolation', (e) => {
    console.error(`CSPVIOLATION ${e.violatedDirective} ${e.blockedURI}`);
  });
};

async function loginAndAttach(page, sessionName) {
  await page.goto(`${URL_()}?session=${encodeURIComponent(sessionName)}`);
  await page.locator('#login:not(.hidden), #app:not(.hidden)').waitFor({ state: 'visible' });
  if (await page.locator('#login').isVisible()) {
    await page.locator('#pw').fill(PASSWORD());
    await page.locator('#loginBtn').click();
  }
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#sessName')).toHaveText(sessionName);
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
}

async function routeDejaVuFont(page) {
  await page.route('**/app.mjs', async (route) => {
    const res = await route.fetch();
    const body = (await res.text()).replace(
      'ui-monospace, "SF Mono"',
      '"DejaVu Sans Mono", ui-monospace, "SF Mono"',
    );
    await route.fulfill({ response: res, body });
  });
}

// Read system clipboard by pasting (Ctrl+V) into a separate page of the same browser.
async function createClipboardReader(browser) {
  const ctx = await browser.newContext({ viewport: { width: 640, height: 320 } });
  const clipPage = await ctx.newPage();
  await clipPage.setContent('<!doctype html><textarea id="p" style="width:600px;height:280px"></textarea>');
  return {
    async read(returnPage) {
      await clipPage.bringToFront();
      const ta = clipPage.locator('#p');
      await ta.fill('');
      await ta.click();
      await clipPage.keyboard.press('Control+v');
      await sleep(80);
      const val = await ta.inputValue();
      if (returnPage) await returnPage.bringToFront();
      return val;
    },
    async close() {
      await ctx.close().catch(() => {});
    },
  };
}

async function clearClipboard(page, clipReader) {
  await page.bringToFront();
  await page.evaluate(() => navigator.clipboard.writeText(''));
  const check = await clipReader.read(page);
  expect(check, 'clipboard cleared before copy').toBe('');
}

// Generate a Pi v3 JSONL conversation file with N turns.
// Every turn k has unique start/end markers, wrapping Chinese prose, a toolCall/toolResult,
// and selected turns include a Markdown table and fenced code block.
function writePiConversation(filePath, workDir, turns, opts = {}) {
  const baseMs = Date.now() - turns * 1000;
  const iso = new Date(baseMs).toISOString();
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: randomUUID(),
      timestamp: iso,
      cwd: workDir,
    }),
  ];
  let parentId = null;
  let seq = 1;
  const padWidth = turns >= 100 ? 4 : 3;
  const tag = (k) => String(k).padStart(padWidth, '0');
  const usage = {
    input: 100,
    output: 50,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 150,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const addMsg = (message, dtMs) => {
    const id = (seq++).toString(16).padStart(8, '0');
    lines.push(JSON.stringify({
      type: 'message',
      id,
      parentId,
      timestamp: new Date(baseMs + dtMs).toISOString(),
      message,
    }));
    parentId = id;
  };

  const concise = Boolean(opts.concise);
  const tableTurns = new Set(opts.tableTurns || []);
  const codeTurns = new Set(opts.codeTurns || []);

  for (let k = 1; k <= turns; k++) {
    const t = tag(k);
    const ts = k * 10;
    const wrapProse = concise
      ? `第 ${t} 輪中文摘要，驗證長對話歷史沒有缺漏。`
      : `第 ${t} 輪中文折行測試段落：這是一段較長的繁體中文說明文字，用來確認在終端機視窗寬度內自動換行之後，無論捲動、複製或開啟歷史都能保持完整且不殘留捲軸符號。`;

    addMsg({
      role: 'user',
      content: `TURN_${t}_START ${wrapProse}`,
      timestamp: baseMs + ts,
    }, ts);

    addMsg({
      role: 'assistant',
      content: [
        { type: 'text', text: `處理第 ${t} 輪指令。` },
        { type: 'toolCall', id: `call_${k}`, name: 'bash', arguments: { command: 'seq 1 30' } },
      ],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-opus-5-6',
      usage,
      stopReason: 'toolUse',
      timestamp: baseMs + ts + 1,
    }, ts + 1);

    addMsg({
      role: 'toolResult',
      toolCallId: `call_${k}`,
      toolName: 'bash',
      content: [{ type: 'text', text: '1\n2\n3\n' }],
      isError: false,
      timestamp: baseMs + ts + 2,
    }, ts + 2);

    let finalText;
    if (k === turns && opts.lastAssistantText) {
      finalText = opts.lastAssistantText;
    } else {
      const parts = [concise ? `第 ${t} 輪回覆完成。` : `${wrapProse}\n第 ${t} 輪第二行中文內容。`];
      if (tableTurns.has(k)) {
        parts.push(
          '| 項目 | 狀態 | 備註 |\n'
          + '|---|---|---|\n'
          + '| 捲動 | 完成 | 中文測試 |\n'
          + '| 複製 | 完成 | 框線完整 |',
        );
      }
      if (codeTurns.has(k)) {
        parts.push('```js\nfunction checkTurn() { return "ok"; }\n```');
      }
      parts.push(`TURN_${t}_END`);
      finalText = parts.join('\n\n');
    }

    addMsg({
      role: 'assistant',
      content: [{ type: 'text', text: finalText }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-opus-5-6',
      usage,
      stopReason: 'stop',
      timestamp: baseMs + ts + 3,
    }, ts + 3);
  }

  writeFileSync(filePath, `${lines.join('\n')}\n`, { mode: 0o600 });
}

// State shared across serial tests in this file.
let tmpDir = null;
let piDir = null;
let piSessDir = null;
let piWorkDir = null;
let agyBinCopy = null;
let agyHomeDir = null;
let agyWorkDir = null;
let scriptsDir = null;
let filesDir = null;

let userLoginPath = null; // the only use of the user's real home (HOME is private here)
let userLoginBefore = null;
let cleanedUp = false;

function cleanupAllSync() {
  if (cleanedUp) return;
  cleanedUp = true;
  // Stop ONLY the test tmux server through its own test socket.
  if (SOCK() && TMUX_TMPDIR()) {
    const pids = collectDescendantPids(panePidsFor('-a'));
    spawnSync('tmux', ['-L', SOCK(), 'kill-server'], { env: cleanTmuxEnv(), stdio: 'ignore' });
    waitOrKillPidsSync(pids, 5000);
  }
  if (tmpDir && existsSync(tmpDir)) {
    // rmSync recursive does not follow symlinks, so user's login file is untouched.
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    cleanupAllSync();
    process.exit(128 + (sig === 'SIGINT' ? 2 : 15));
  });
}

function startPiSession(sessName, sessFile, readyMarker, cols = 120, rows = 28) {
  const startScript = path.join(scriptsDir, `start-${sessName}.sh`);
  const script = `#!/usr/bin/env bash
for v in $(compgen -v PI_); do unset "$v"; done
unset DISPLAY WAYLAND_DISPLAY
export PI_CODING_AGENT_DIR=${JSON.stringify(piDir)}
export PI_CODING_AGENT_SESSION_DIR=${JSON.stringify(piSessDir)}
export PI_OFFLINE=1
export PI_SKIP_VERSION_CHECK=1
export PI_CLIPBOARD_OSC52=1
export ANTHROPIC_API_KEY=dummy
export OPENAI_API_KEY=dummy
cd ${JSON.stringify(piWorkDir)}
exec pi --no-extensions --no-mcp --no-skills --no-context-files --session ${JSON.stringify(sessFile)}
`;
  writeFileSync(startScript, script, { mode: 0o700 });
  tmux('new-session', '-d', '-s', sessName, '-x', String(cols), '-y', String(rows), '--', startScript);

  const deadline = Date.now() + 25_000;
  let lastInfo = '';
  while (Date.now() < deadline) {
    lastInfo = tmux('display-message', '-p', '-t', `=${sessName}:`, '#{alternate_on} #{mouse_sgr_flag} #{pane_current_command}').trim();
    const scr = tmux('capture-pane', '-p', '-t', `=${sessName}:`);
    if (lastInfo === '1 1 pi' && scr.includes(readyMarker)) {
      return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
  throw new Error(`Pi session ${sessName} did not become ready (info="${lastInfo}", marker="${readyMarker}")`);
}

function startAgySession(sessName, cols = 120, rows = 28) {
  const startScript = path.join(scriptsDir, `start-${sessName}.sh`);
  const script = `#!/usr/bin/env bash
for v in $(compgen -v PI_); do unset "$v"; done
export HOME=${JSON.stringify(agyHomeDir)}
cd ${JSON.stringify(agyWorkDir)}
exec ${JSON.stringify(agyBinCopy)} --no-server
`;
  writeFileSync(startScript, script, { mode: 0o700 });
  tmux('new-session', '-d', '-s', sessName, '-x', String(cols), '-y', String(rows), '--', startScript);

  const deadline = Date.now() + 30_000;
  let handledTheme = false;
  let handledTerms = false;
  let handledTrust = false;
  while (Date.now() < deadline) {
    const info = tmux('display-message', '-p', '-t', `=${sessName}:`, '#{alternate_on} #{mouse_sgr_flag} #{pane_current_command}').trim();
    const scr = tmux('capture-pane', '-p', '-t', `=${sessName}:`);
    if (info.startsWith('0 0') && scr.includes('? for shortcuts')) {
      return;
    }
    if (!handledTheme && scr.includes('Choose your color scheme')) {
      tmux('send-keys', '-t', `=${sessName}:`, 'Enter');
      handledTheme = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      continue;
    }
    if (!handledTerms && scr.includes('[Done]')) {
      // Uncheck optional telemetry toggle, move to [Done], confirm.
      tmux('send-keys', '-t', `=${sessName}:`, 'Enter');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      tmux('send-keys', '-t', `=${sessName}:`, 'Down');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      tmux('send-keys', '-t', `=${sessName}:`, 'Right');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      tmux('send-keys', '-t', `=${sessName}:`, 'Enter');
      handledTerms = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      continue;
    }
    if (!handledTrust && scr.includes('Do you trust')) {
      tmux('send-keys', '-t', `=${sessName}:`, 'Enter');
      handledTrust = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      continue;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  throw new Error(`agy session ${sessName} did not reach main prompt in time`);
}

function startBashSession(sessName, cols = 120, rows = 28) {
  tmux('new-session', '-d', '-s', sessName, '-x', String(cols), '-y', String(rows), '--', 'bash', '--norc', '--noprofile');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const scr = tmux('capture-pane', '-p', '-t', `=${sessName}:`);
    if (scr.trim().length > 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

test.describe('Real TUI checks (Pi, agy, bash)', () => {
  test.describe.configure({ mode: 'serial' });
  if (!HAS_PI) console.log('SKIP real-tui.check.mjs (Pi tests): pi is not on PATH');
  if (!HAS_AGY) console.log('SKIP real-tui.check.mjs (agy tests): agy is not on PATH');

  test.beforeAll(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wt-real-'));
    chmodSync(tmpDir, 0o700);
    piDir = path.join(tmpDir, 'pi');
    piSessDir = path.join(tmpDir, 'pisess');
    piWorkDir = path.join(tmpDir, 'piwork');
    const binDir = path.join(tmpDir, 'bin');
    agyHomeDir = path.join(tmpDir, 'agyhome');
    agyWorkDir = path.join(tmpDir, 'agywork');
    scriptsDir = path.join(tmpDir, 'scripts');
    filesDir = path.join(tmpDir, 'files');

    for (const d of [piDir, piSessDir, piWorkDir, binDir, agyHomeDir, agyWorkDir, scriptsDir, filesDir]) {
      mkdirSync(d, { mode: 0o700 });
    }

    if (HAS_PI) {
      const piVersion = execFileSync(PI_BIN, ['--version'], { encoding: 'utf8' }).trim();
      writeFileSync(path.join(piDir, 'settings.json'), JSON.stringify({
        lastChangelogVersion: piVersion,
        theme: 'light',
        defaultProvider: 'anthropic',
        defaultModel: 'claude-opus-5-6',
        quietStartup: true,
        tuiMode: 'fullscreen',
        fullscreenWheelScrollLines: 2,
        fullscreenCopyOnSelect: true,
        fullscreenScrollbar: 'always',
        fullscreenExitOutput: 'transcript',
        extensions: [],
        packages: [],
      }), { mode: 0o600 });
      writeFileSync(path.join(piDir, 'auth.json'), '{}', { mode: 0o600 });
    }

    if (HAS_AGY) {
      const realAgy = realpathSync(AGY_BIN);
      agyBinCopy = path.join(binDir, 'agy');
      copyFileSync(realAgy, agyBinCopy);
      chmodSync(agyBinCopy, 0o700);

      const agyCliDir = path.join(agyHomeDir, '.gemini', 'antigravity-cli');
      mkdirSync(agyCliDir, { recursive: true, mode: 0o700 });
      userLoginPath = path.join(process.env.WT_E2E_REAL_HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      if (existsSync(userLoginPath)) {
        // Record only size and mtime; never read the login file.
        userLoginBefore = statSync(userLoginPath);
        symlinkSync(userLoginPath, path.join(agyCliDir, 'antigravity-oauth-token'));
      }
    }
  });

  test.afterAll(() => {
    cleanupAllSync();
    const tmpStillExists = existsSync(tmpDir);
    sleepSync(1000);
    const tmpReappeared = existsSync(tmpDir);
    record(
      'Teardown: private temp directory removed and does not reappear within 1 s',
      `exists=${tmpStillExists} after1s=${tmpReappeared}`,
    );
    if (tmpReappeared) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
    expect(tmpStillExists, 'temp directory must be gone after teardown').toBe(false);
    expect(tmpReappeared, 'temp directory must not reappear within 1 s').toBe(false);

    if (userLoginBefore) {
      const after = statSync(userLoginPath);
      record(
        'Teardown: user agy login file intact (stat only)',
        `exists=true size=${after.size} mtime=${after.mtime.toISOString()}`,
      );
      expect(after.size).toBe(userLoginBefore.size);
    }
  });

  test('1. R1: Cmd+Left and Cmd+Right move to line start/end in real Pi, agy, and bash without changing URL', async ({ browser }) => {
    test.skip(!HAS_PI, 'pi is not on PATH');
    test.skip(!HAS_AGY, 'agy is not on PATH');

    const piSess = 'real-r1-pi';
    const agySess = 'real-r1-agy';
    const bashSess = 'real-r1-bash';

    const sessFile = path.join(piSessDir, 'r1.jsonl');
    writePiConversation(sessFile, piWorkDir, 3);
    startPiSession(piSess, sessFile, 'TURN_003_END');
    startAgySession(agySess);
    startBashSession(bashSess);

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(CSP_HOOK);
    const page = await context.newPage();
    const bad = watch(page);

    try {
      const want = '<S>hello 世界 abc<E>';

      async function checkProgram(label, sessName, clearKey) {
        await loginAndAttach(page, sessName);
        await expect.poll(async () => (await rowsOf(page)).some((r) => r.trim() !== '')).toBe(true);
        const urlBefore = page.url();

        await page.locator('#term').click();
        await page.keyboard.insertText('hello 世界 abc');
        await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('hello 世界 abc'))).toBe(true);

        await page.keyboard.press('Meta+ArrowLeft');
        await page.keyboard.insertText('<S>');
        await page.keyboard.press('Meta+ArrowRight');
        await page.keyboard.insertText('<E>');

        await expect.poll(
          async () => (await rowsOf(page)).some((r) => r.includes(want)),
          { timeout: 10_000 },
        ).toBe(true);

        const matchedRow = (await rowsOf(page)).find((r) => r.includes(want)) || '';
        const urlAfter = page.url();
        record(`R1 ${label}: input line contains ${want}`, matchedRow.trim());
        record(`R1 ${label}: page URL unchanged`, urlAfter === urlBefore ? 'unchanged' : `changed(${urlAfter})`);
        expect(matchedRow).toContain(want);
        expect(urlAfter).toBe(urlBefore);

        // Clear input without sending.
        await page.keyboard.press(clearKey);
        await sleep(150);
      }

      await checkProgram('Pi', piSess, 'Control+c');
      await checkProgram('agy', agySess, 'Control+u');
      await checkProgram('bash', bashSess, 'Control+u');

      expect(bad).toEqual([]);
    } finally {
      await context.close();
      killSessionSafe(piSess);
      killSessionSafe(agySess);
      killSessionSafe(bashSess);
    }
  });

  test('2. R2: agy and bash wheel scroll, typing/IME/selection+IME while scrolled, touch swipe; Pi wheel stays inside Pi', async ({ browser }) => {
    test.skip(!HAS_PI, 'pi is not on PATH');
    test.skip(!HAS_AGY, 'agy is not on PATH');

    const agySess = 'real-r2-agy';
    const bashSess = 'real-r2-bash';
    const piSess = 'real-r2-pi';

    startAgySession(agySess);
    // Produce >1 screen of output in agy using !seq 1 90 only (never calls a model).
    tmux('send-keys', '-t', `=${agySess}:`, '-l', '!seq 1 90');
    await sleep(200);
    tmux('send-keys', '-t', `=${agySess}:`, 'Enter');
    await expect.poll(
      () => tmux('capture-pane', '-p', '-t', `=${agySess}:`),
      { timeout: 15_000 },
    ).toMatch(/^\s*89\s*$/m);
    if (tmux('capture-pane', '-p', '-t', `=${agySess}:`).includes('ctrl+o to expand')) {
      tmux('send-keys', '-t', `=${agySess}:`, 'C-o');
      await expect.poll(() => Number(tmux('display-message', '-p', '-t', `=${agySess}:`, '#{history_size}').trim()), { timeout: 10_000 }).toBeGreaterThan(30);
    }

    startBashSession(bashSess);
    tmux('send-keys', '-t', `=${bashSess}:`, 'for i in $(seq -w 1 90); do echo "BASH-R2-$i"; done; echo BASH_R2_DONE', 'Enter');
    await expect.poll(() => tmux('capture-pane', '-p', '-t', `=${bashSess}:`)).toContain('BASH_R2_DONE');

    const piSessFile = path.join(piSessDir, 'r2-pi.jsonl');
    writePiConversation(piSessFile, piWorkDir, 20, { concise: true });
    startPiSession(piSess, piSessFile, 'TURN_020_END');

    const ctxDesk = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['clipboard-write', 'clipboard-read'],
    });
    await ctxDesk.addInitScript(CSP_HOOK);
    const page = await ctxDesk.newPage();
    const bad = watch(page);
    const cdp = await ctxDesk.newCDPSession(page);

    const ctxTouch = await browser.newContext({
      viewport: { width: 412, height: 800 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2.625,
    });
    await ctxTouch.addInitScript(CSP_HOOK);
    const tPage = await ctxTouch.newPage();
    const badTouch = watch(tPage);
    const cdpTouch = await ctxTouch.newCDPSession(tPage);

    try {
      async function verifyScrollAndType(label, sessName, firstLineRe, firstLineDesc, clearKey) {
        await loginAndAttach(page, sessName);
        await expect.poll(async () => (await rowsOf(page)).some((r) => r.trim() !== '')).toBe(true);
        const { x, y } = await termCenter(page);

        const openByWheel = async () => {
          await sleep(380);
          await page.mouse.move(x, y);
          await page.mouse.wheel(0, -120);
          await expect(page.locator('#copyView')).toBeVisible();
        };

        // 1. Wheel up and reach first line.
        await openByWheel();
        await page.keyboard.press('Home');
        await expect.poll(() => page.evaluate(() => document.getElementById('copyText').scrollTop)).toBe(0);
        const measuredScrollTop = await page.evaluate(() => document.getElementById('copyText').scrollTop);
        const histText = await page.locator('#copyText').textContent();
        const hasFirst = firstLineRe.test(histText);
        record(`R2 ${label}: wheel opens view and scrolls to ${firstLineDesc}`, `visible=${hasFirst} scrollTop=${measuredScrollTop}`);
        expect(measuredScrollTop).toBe(0);
        expect(hasFirst).toBe(true);

        // 2a. Type abc中文 with keyboard while scrolled.
        await page.keyboard.type('abc');
        await expect(page.locator('#copyView')).toBeHidden();
        await page.keyboard.type('中文');
        await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('abc中文'))).toBe(true);
        const rowKeys = (await rowsOf(page)).find((r) => r.includes('abc中文')) || '';
        const closedKeys = await page.locator('#copyView').isHidden();
        record(`R2 ${label} keyboard while scrolled: input=abc中文 viewClosed=true`, `row="${rowKeys.trim()}" viewClosed=${closedKeys}`);
        expect(rowKeys).toContain('abc中文');
        expect(closedKeys).toBe(true);
        await page.keyboard.press(clearKey);
        await sleep(150);

        // 2b. Type abc中文 with CDP IME composition while scrolled.
        await openByWheel();
        await cdp.send('Input.imeSetComposition', { text: 'abcㄓ', selectionStart: 4, selectionEnd: 4 });
        await expect(page.locator('#copyView')).toBeHidden();
        await cdp.send('Input.insertText', { text: 'abc中文' });
        await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('abc中文'))).toBe(true);
        const rowIme = (await rowsOf(page)).find((r) => r.includes('abc中文')) || '';
        const closedIme = await page.locator('#copyView').isHidden();
        record(`R2 ${label} IME composition while scrolled: input=abc中文 viewClosed=true`, `row="${rowIme.trim()}" viewClosed=${closedIme}`);
        expect(rowIme).toContain('abc中文');
        expect(closedIme).toBe(true);
        await page.keyboard.press(clearKey);
        await sleep(150);

        // 2c. Mouse selection inside scrolled view, then IME composition abc中文 without clicking terminal.
        await openByWheel();
        await page.evaluate(() => navigator.clipboard.writeText(''));
        const box = await page.locator('#copyText').boundingBox();
        await page.mouse.move(box.x + 12, box.y + 14);
        await page.mouse.down();
        await page.mouse.move(box.x + 220, box.y + 42, { steps: 5 });
        await page.mouse.up();
        await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.matches('#term .xterm-helper-textarea')))).toBe(true);
        await expect(page.locator('#copyView')).toBeVisible();
        await cdp.send('Input.imeSetComposition', { text: 'abcㄓ', selectionStart: 4, selectionEnd: 4 });
        await cdp.send('Input.insertText', { text: 'abc中文' });
        await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('abc中文'))).toBe(true);
        const rowSel = (await rowsOf(page)).find((r) => r.includes('abc中文')) || '';
        const closedSel = await page.locator('#copyView').isHidden();
        record(`R2 ${label} after mouse selection: input=abc中文 viewClosed=true`, `row="${rowSel.trim()}" viewClosed=${closedSel}`);
        expect(rowSel).toContain('abc中文');
        expect(closedSel).toBe(true);
        await page.keyboard.press(clearKey);
        await sleep(150);

        // 2d. Touch context: one-finger downward swipe opens view; 「回到最新」 closes it.
        await loginAndAttach(tPage, sessName);
        await expect.poll(async () => (await rowsOf(tPage)).some((r) => r.trim() !== '')).toBe(true);
        const tTerm = await termCenter(tPage);
        const yStart = Math.round(tTerm.box.y + 40);
        const yEnd = Math.round(tTerm.box.y + tTerm.box.height * 0.7);
        await cdpTouch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tTerm.x, y: yStart, id: 1 }] });
        for (let i = 1; i <= 8; i++) {
          const ty = Math.round(yStart + ((yEnd - yStart) * i) / 8);
          await cdpTouch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tTerm.x, y: ty, id: 1 }] });
          await sleep(25);
        }
        await cdpTouch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await expect(tPage.locator('#copyView')).toBeVisible();
        const touchOpened = await tPage.locator('#copyView').isVisible();
        await tPage.locator('#copyDoneBtn').tap();
        await expect(tPage.locator('#copyView')).toBeHidden();
        const touchClosed = await tPage.locator('#copyView').isHidden();
        record(`R2 ${label} touch: swipe opens view and 「回到最新」 closes it`, `opened=${touchOpened} closed=${touchClosed}`);
        expect(touchOpened).toBe(true);
        expect(touchClosed).toBe(true);
      }

      await verifyScrollAndType('agy', agySess, /!\s*seq 1 90[\s\S]*\b1\b/, 'first line (! seq 1 90 / 1)', 'Control+u');
      await verifyScrollAndType('bash', bashSess, /BASH-R2-01/, 'first line (BASH-R2-01)', 'Control+u');

      // 3. Pi: wheel scrolls inside Pi and page scrolled view does NOT open.
      await loginAndAttach(page, piSess);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('TURN_020_END'))).toBe(true);
      const piRowsBefore = await rowsOf(page);
      const piCenter = await termCenter(page);
      await page.mouse.move(piCenter.x, piCenter.y);
      for (let i = 0; i < 6; i++) {
        await page.mouse.wheel(0, -120);
        await sleep(80);
      }
      await expect.poll(async () => (await rowsOf(page)).join('\n') !== piRowsBefore.join('\n')).toBe(true);
      const piRowsAfter = await rowsOf(page);
      const viewHidden = await page.locator('#copyView').isHidden();
      const piScrolled = piRowsAfter.join('\n') !== piRowsBefore.join('\n');
      record('R2 Pi: wheel scrolls inside Pi and page view stays closed', `piScrolled=${piScrolled} copyViewHidden=${viewHidden}`);
      expect(piScrolled).toBe(true);
      expect(viewHidden).toBe(true);

      expect(bad).toEqual([]);
      expect(badTouch).toEqual([]);
    } finally {
      await ctxDesk.close();
      await ctxTouch.close();
      killSessionSafe(agySess);
      killSessionSafe(bashSess);
      killSessionSafe(piSess);
    }
  });

  test('3. R3: Pi drag, Ctrl+X, /copy; agy mouse selection; unchanged row count; touch 「點一下複製」', async ({ browser }) => {
    test.skip(!HAS_PI, 'pi is not on PATH');
    test.skip(!HAS_AGY, 'agy is not on PATH');

    const piSess = 'real-r3-pi';
    const agySess = 'real-r3-agy';
    const line1 = '甲行中文：清晨微風吹過山谷。';
    const line2 = '乙行中文：多行複製逐字驗證。';
    const line3 = '丙行中文：結尾標記完成。';
    const fullPassage = `${line1}\n${line2}\n${line3}`;
    // Pi indents transcript lines by 1 space; dragging from line1 col 1 through line2 includes line2's 1-space margin.
    const dragPassage = `${line1}\n ${line2}`;

    const sessFile = path.join(piSessDir, 'r3.jsonl');
    writePiConversation(sessFile, piWorkDir, 3, { lastAssistantText: fullPassage });
    startPiSession(piSess, sessFile, line3);
    // Enable clipboard forwarding on the TEST tmux socket only (now that the server is running).
    tmux('set', '-s', 'set-clipboard', 'on');
    startAgySession(agySess);

    const clipReader = await createClipboardReader(browser);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['clipboard-write', 'clipboard-read'],
    });
    await context.addInitScript(CSP_HOOK);
    const page = await context.newPage();
    const bad = watch(page);

    const ctxTouch = await browser.newContext({
      viewport: { width: 412, height: 800 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2.625,
      permissions: ['clipboard-write', 'clipboard-read'],
    });
    await ctxTouch.addInitScript(CSP_HOOK);
    const tPage = await ctxTouch.newPage();
    const badTouch = watch(tPage);

    try {
      await loginAndAttach(page, piSess);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes(line3))).toBe(true);

      const rowsBefore = await rowCountOf(page);

      // 3a. Pi copy by dragging across line1 and line2.
      await clearClipboard(page, clipReader);
      const dragCoords = await page.evaluate(({ l1, l2 }) => {
        const rows = [...document.querySelectorAll('#term .xterm-rows > div')];
        const r1 = rows.find((el) => el.textContent.replace(/\u00a0/g, ' ').includes(l1));
        const r2 = rows.find((el) => el.textContent.replace(/\u00a0/g, ' ').includes(l2));
        if (!r1 || !r2) return null;
        const b1 = r1.getBoundingClientRect();
        const b2 = r2.getBoundingClientRect();
        const scr = document.querySelector('#term .xterm-screen').getBoundingClientRect();
        const cols = Math.max(80, r1.textContent.length);
        const cw = scr.width / cols;
        // Measure start column of l1 (skip leading space) and end column of l2 (each CJK char = 2 cells).
        const t1 = r1.textContent.replace(/\u00a0/g, ' ');
        const t2 = r2.textContent.replace(/\u00a0/g, ' ');
        const startCol = t1.indexOf(l1);
        const displayWidth = (s) => [...s].reduce((acc, ch) => acc + (ch.codePointAt(0) > 0x2e7f ? 2 : 1), 0);
        const endCol = t2.indexOf(l2) + displayWidth(l2);
        return {
          x1: b1.left + startCol * cw + 2,
          y1: b1.top + b1.height / 2,
          x2: b2.left + (endCol - 1) * cw + cw / 2,
          y2: b2.top + b2.height / 2,
        };
      }, { l1: line1, l2: line2 });
      expect(dragCoords, 'Pi drag row coordinates').not.toBeNull();

      await page.mouse.move(dragCoords.x1, dragCoords.y1);
      await page.mouse.down();
      await page.mouse.move(dragCoords.x2, dragCoords.y2, { steps: 10 });
      await page.mouse.up();

      await expect(page.locator('#copyToast')).toBeVisible();
      const rowsDuringDrag = await rowCountOf(page);
      const gotDrag = await clipReader.read(page);
      await expect(page.locator('#copyToast')).toBeHidden({ timeout: 6000 });
      const rowsAfterDrag = await rowCountOf(page);
      record(`R3 Pi drag: exact clipboard (${dragPassage})`, gotDrag);
      record(`R3 Pi drag rows unchanged: ${rowsBefore}/${rowsBefore}/${rowsBefore}`, `${rowsBefore}/${rowsDuringDrag}/${rowsAfterDrag}`);
      expect(gotDrag).toBe(dragPassage);
      expect(rowsDuringDrag).toBe(rowsBefore);
      expect(rowsAfterDrag).toBe(rowsBefore);

      // 3b. Pi copy with Ctrl+X (app.message.copy copies selection when copyOnSelect is off, or last assistant message when on).
      await clearClipboard(page, clipReader);
      await page.locator('#term').click();
      await page.keyboard.press('Control+x');
      await expect(page.locator('#copyToast')).toBeVisible();
      const rowsDuringCtrlX = await rowCountOf(page);
      const gotCtrlX = await clipReader.read(page);
      await expect(page.locator('#copyToast')).toBeHidden({ timeout: 6000 });
      const rowsAfterCtrlX = await rowCountOf(page);
      record(`R3 Pi Ctrl+X: exact clipboard (${fullPassage})`, gotCtrlX);
      record(`R3 Pi Ctrl+X rows unchanged: ${rowsBefore}/${rowsBefore}/${rowsBefore}`, `${rowsBefore}/${rowsDuringCtrlX}/${rowsAfterCtrlX}`);
      expect(gotCtrlX).toBe(fullPassage);
      expect(rowsDuringCtrlX).toBe(rowsBefore);
      expect(rowsAfterCtrlX).toBe(rowsBefore);

      // 3c. Pi copy with /copy.
      await clearClipboard(page, clipReader);
      await page.locator('#term').click();
      await page.keyboard.insertText('/copy');
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.trim().startsWith('/copy'))).toBe(true);
      await sleep(100);
      await page.keyboard.press('Enter');
      await expect(page.locator('#copyToast')).toBeVisible();
      const rowsDuringCmd = await rowCountOf(page);
      const gotCmd = await clipReader.read(page);
      await expect(page.locator('#copyToast')).toBeHidden({ timeout: 6000 });
      const rowsAfterCmd = await rowCountOf(page);
      record(`R3 Pi /copy: exact clipboard (${fullPassage})`, gotCmd);
      record(`R3 Pi /copy rows unchanged: ${rowsBefore}/${rowsBefore}/${rowsBefore}`, `${rowsBefore}/${rowsDuringCmd}/${rowsAfterCmd}`);
      expect(gotCmd).toBe(fullPassage);
      expect(rowsDuringCmd).toBe(rowsBefore);
      expect(rowsAfterCmd).toBe(rowsBefore);

      // 3d. agy mouse selection in page.
      await loginAndAttach(page, agySess);
      const agyL1 = 'agy首行：繁體中文選取';
      const agyL2 = 'agy次行：滑鼠複製驗證';
      // Split arguments so the exact target strings only appear in command output, not the command line.
      tmux('send-keys', '-t', `=${agySess}:`, '-l', `!printf 'agy首行：%s\\nagy次行：%s\\n' '繁體中文選取' '滑鼠複製驗證'`);
      await sleep(200);
      tmux('send-keys', '-t', `=${agySess}:`, 'Enter');
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes(agyL2)), { timeout: 15_000 }).toBe(true);

      await clearClipboard(page, clipReader);
      const agyRowsBefore = await rowCountOf(page);
      const agyCoords = await page.evaluate(({ l1, l2 }) => {
        const findSpanBox = (rowEl, substr) => {
          const walker = document.createTreeWalker(rowEl, NodeFilter.SHOW_TEXT);
          const nodes = [];
          let full = '';
          let n;
          while ((n = walker.nextNode())) {
            const norm = n.nodeValue.replace(/\u00a0/g, ' ');
            nodes.push({ node: n, start: full.length, len: norm.length });
            full += norm;
          }
          const idx = full.indexOf(substr);
          if (idx < 0) return null;
          const endIdx = idx + substr.length;
          const locate = (pos) => {
            for (const item of nodes) {
              if (pos <= item.start + item.len) return { node: item.node, offset: pos - item.start };
            }
            const last = nodes[nodes.length - 1];
            return { node: last.node, offset: last.len };
          };
          const a = locate(idx);
          const b = locate(endIdx);
          const range = document.createRange();
          range.setStart(a.node, a.offset);
          range.setEnd(b.node, b.offset);
          return { rect: range.getBoundingClientRect(), prefix: full.slice(0, idx) };
        };
        const rows = [...document.querySelectorAll('#term .xterm-rows > div')];
        const r1 = rows.find((el) => el.textContent.replace(/\u00a0/g, ' ').includes(l1));
        const r2 = rows.find((el) => el.textContent.replace(/\u00a0/g, ' ').includes(l2));
        if (!r1 || !r2) return null;
        const s1 = findSpanBox(r1, l1);
        const s2 = findSpanBox(r2, l2);
        if (!s1 || !s2) return null;
        return {
          x1: s1.rect.left + 1,
          y1: s1.rect.top + s1.rect.height / 2,
          x2: s2.rect.right + 1,
          y2: s2.rect.top + s2.rect.height / 2,
          expected: `${l1}\n${s2.prefix}${l2}`,
        };
      }, { l1: agyL1, l2: agyL2 });
      expect(agyCoords, 'agy selection coordinates').not.toBeNull();
      const agyWant = agyCoords.expected;

      await page.mouse.move(agyCoords.x1, agyCoords.y1);
      await page.mouse.down();
      await page.mouse.move(agyCoords.x2, agyCoords.y2, { steps: 10 });
      await page.mouse.up();

      await expect(page.locator('#copyToast')).toBeVisible();
      const agyRowsDuring = await rowCountOf(page);
      const gotAgy = await clipReader.read(page);
      await expect(page.locator('#copyToast')).toBeHidden({ timeout: 6000 });
      const agyRowsAfter = await rowCountOf(page);
      record(`R3 agy mouse selection: exact clipboard (${agyWant})`, gotAgy);
      record(`R3 agy rows unchanged: ${agyRowsBefore}/${agyRowsBefore}/${agyRowsBefore}`, `${agyRowsBefore}/${agyRowsDuring}/${agyRowsAfter}`);
      expect(gotAgy).toBe(agyWant);
      expect(agyRowsDuring).toBe(agyRowsBefore);
      expect(agyRowsAfter).toBe(agyRowsBefore);

      // 3e. Touch context: when automatic OSC 52 writing is not possible (no recent user activation),
      // 「點一下複製」 appears, row count is unchanged, and tapping it puts the exact text on the clipboard.
      await loginAndAttach(tPage, piSess);
      await expect.poll(async () => (await rowsOf(tPage)).some((r) => r.includes(line3))).toBe(true);
      await clearClipboard(page, clipReader);
      const touchRowsBefore = await rowCountOf(tPage);

      // Wait >5 s so touch page has no recent user activation when OSC 52 arrives from Pi.
      await sleep(5300);
      tmux('send-keys', '-t', `=${piSess}:`, '-l', '/copy');
      await sleep(150);
      tmux('send-keys', '-t', `=${piSess}:`, 'Enter');

      await expect(tPage.locator('#copyToast')).toBeVisible();
      await expect(tPage.locator('#copyToastBtn')).toBeVisible();
      const btnText = (await tPage.locator('#copyToastBtn').textContent()).trim();
      const touchRowsDuring = await rowCountOf(tPage);
      record('R3 touch fallback: button shows 點一下複製 and rows unchanged', `btn="${btnText}" rows=${touchRowsBefore}->${touchRowsDuring}`);
      expect(btnText).toBe('點一下複製');
      expect(touchRowsDuring).toBe(touchRowsBefore);

      await tPage.bringToFront();
      await tPage.locator('#copyToastBtn').tap();
      await expect(tPage.locator('#copyToastMsg')).toContainText('已複製');
      const gotTouchTap = await clipReader.read(tPage);
      await expect(tPage.locator('#copyToast')).toBeHidden({ timeout: 6000 });
      const touchRowsAfter = await rowCountOf(tPage);
      record(`R3 touch tap copy: exact clipboard (${fullPassage})`, gotTouchTap);
      record(`R3 touch rows unchanged: ${touchRowsBefore}/${touchRowsBefore}/${touchRowsBefore}`, `${touchRowsBefore}/${touchRowsDuring}/${touchRowsAfter}`);
      expect(gotTouchTap).toBe(fullPassage);
      expect(touchRowsAfter).toBe(touchRowsBefore);

      expect(bad).toEqual([]);
      expect(badTouch).toEqual([]);
    } finally {
      await context.close();
      await ctxTouch.close();
      await clipReader.close();
      killSessionSafe(piSess);
      killSessionSafe(agySess);
    }
  });

  test('4. R4: Pi 60 turns + draft history, Pi 600 turns during live ! command, less (and vim if installed) unchanged size', async ({ browser }) => {
    test.skip(!HAS_PI, 'pi is not on PATH');

    const pi60Sess = 'real-r4-pi60';
    const pi600Sess = 'real-r4-pi600';
    const lessSess = 'real-r4-less';
    const vimSess = 'real-r4-vim';

    const sess60 = path.join(piSessDir, 'r4-60.jsonl');
    writePiConversation(sess60, piWorkDir, 60, {
      tableTurns: [15, 35, 55, 60],
      codeTurns: [10, 30, 50, 60],
    });
    startPiSession(pi60Sess, sess60, 'TURN_060_END');

    const clipReader = await createClipboardReader(browser);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['clipboard-write', 'clipboard-read'],
    });
    await context.addInitScript(CSP_HOOK);
    const page = await context.newPage();
    const bad = watch(page);

    try {
      // 4a. Pi with 60 turns and an unsent draft.
      await loginAndAttach(page, pi60Sess);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('TURN_060_END'))).toBe(true);

      const draft = 'DRAFT_R4_中文草稿_KEEP';
      await page.locator('#term').click();
      await page.keyboard.insertText(draft);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes(draft))).toBe(true);

      const sizeBefore60 = windowSizeOf(pi60Sess);
      const wsOptBefore60 = windowOptOf(pi60Sess, 'window-size');

      await page.locator('#historyBtn').click();
      await expect(page.locator('#copyView')).toBeVisible();
      await expect.poll(async () => {
        const t = await page.locator('#copyText').textContent();
        return t && t !== '讀取中…' && t.includes('TURN_060_END');
      }, { timeout: 15_000 }).toBe(true);

      await page.keyboard.press('Home');
      await expect.poll(() => page.evaluate(() => document.getElementById('copyText').scrollTop)).toBe(0);
      const hist60 = await page.locator('#copyText').textContent();

      const missingTurns = [];
      for (let k = 1; k <= 60; k++) {
        const t = String(k).padStart(3, '0');
        if (!hist60.includes(`TURN_${t}_START`) || !hist60.includes(`TURN_${t}_END`)) missingTurns.push(k);
      }
      record('R4 Pi 60 turns: turns 1..60 all present', `missing=${missingTurns.length} (${missingTurns.join(',') || 'none'})`);
      expect(missingTurns).toEqual([]);

      // Check scrollbar runes removed (no ┃ or █ at any line end, and non-table lines do not end with │).
      const histLines = hist60.split('\n');
      const trailingThumb = histLines.filter((l) => /[┃█]$/.test(l));
      const nonTableBarEnd = histLines.filter((l) => l.endsWith('│') && !/^\s*│/.test(l));
      record('R4 Pi 60 turns: no scrollbar chars at line ends', `thumbEnd=${trailingThumb.length} nonTableBarEnd=${nonTableBarEnd.length}`);
      expect(trailingThumb.length).toBe(0);
      expect(nonTableBarEnd.length).toBe(0);

      // Check table frame is complete (top border, data rows with borders, bottom border).
      const hasTableTop = /┌─+┬─+┬─+┐/.test(hist60);
      const hasTableRow1 = /│\s*捲動\s*│\s*完成\s*│\s*中文測試\s*│/.test(hist60);
      const hasTableRow2 = /│\s*複製\s*│\s*完成\s*│\s*框線完整\s*│/.test(hist60);
      const hasTableBottom = /└─+┴─+┴─+┘/.test(hist60);
      const tableComplete = hasTableTop && hasTableRow1 && hasTableRow2 && hasTableBottom;
      record('R4 Pi 60 turns: table frame complete', `top=${hasTableTop} row1=${hasTableRow1} row2=${hasTableRow2} bottom=${hasTableBottom}`);
      expect(tableComplete).toBe(true);

      // Select Chinese multi-line text inside #copyText and compare clipboard via separate paste page.
      await clearClipboard(page, clipReader);
      const box = await page.locator('#copyText').boundingBox();
      await page.mouse.move(box.x + 12, box.y + 10);
      await page.mouse.down();
      await page.mouse.move(box.x + 480, box.y + 85, { steps: 8 });
      // Read the exact selected text before mouse.up() (pointerup copies and returns focus to #term, clearing highlight).
      const selectedInDom = await page.evaluate(() => window.getSelection().toString());
      await page.mouse.up();
      await expect(page.locator('#copyToast')).toBeVisible();
      const pastedHist = await clipReader.read(page);
      const hasChineseAndNewline = /[\u4e00-\u9fff]/.test(pastedHist) && pastedHist.includes('\n');
      record('R4 Pi 60 turns history selection: clipboard equals selected Chinese multi-line text', `equal=${pastedHist === selectedInDom} chineseMultiLine=${hasChineseAndNewline} len=${pastedHist.length}`);
      expect(selectedInDom.length).toBeGreaterThan(20);
      expect(pastedHist).toBe(selectedInDom);
      expect(hasChineseAndNewline).toBe(true);

      await page.locator('#copyDoneBtn').click();
      await expect(page.locator('#copyView')).toBeHidden();

      const sizeAfter60 = windowSizeOf(pi60Sess);
      const wsOptAfter60 = windowOptOf(pi60Sess, 'window-size');
      const wtHistAfter60 = windowOptOf(pi60Sess, '@wt_hist');
      const draftStillPresent = (await rowsOf(page)).some((r) => r.includes(draft));
      record(
        `R4 Pi 60 turns restore: size=${sizeBefore60} window-size="${wsOptBefore60}" @wt_hist="" draft=true`,
        `size=${sizeAfter60} window-size="${wsOptAfter60}" @wt_hist="${wtHistAfter60}" draft=${draftStillPresent}`,
      );
      expect(sizeAfter60).toBe(sizeBefore60);
      expect(wsOptAfter60).toBe(wsOptBefore60);
      expect(wtHistAfter60).toBe('');
      expect(draftStillPresent).toBe(true);

      // Clear draft without sending before killing session.
      await page.locator('#term').click();
      await page.keyboard.press('Control+c');
      killSessionSafe(pi60Sess);

      // 4b. Pi with 600 turns while !for i in $(seq 1 40); do echo $i; sleep 0.2; done runs.
      const sess600 = path.join(piSessDir, 'r4-600.jsonl');
      writePiConversation(sess600, piWorkDir, 600, { concise: true });
      startPiSession(pi600Sess, sess600, 'TURN_0600_END');

      await loginAndAttach(page, pi600Sess);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('TURN_0600_END'))).toBe(true);
      const sizeBefore600 = windowSizeOf(pi600Sess);
      const wsOptBefore600 = windowOptOf(pi600Sess, 'window-size');

      // Run shell command via ! (no model call) and request 「歷史」 while output streams.
      tmux('send-keys', '-t', `=${pi600Sess}:`, '-l', '!for i in $(seq 1 40); do echo $i; sleep 0.2; done');
      await sleep(150);
      tmux('send-keys', '-t', `=${pi600Sess}:`, 'Enter');
      await sleep(700);

      await page.locator('#historyBtn').click();
      await expect(page.locator('#copyView')).toBeVisible();
      await expect.poll(async () => {
        const t = await page.locator('#copyText').textContent();
        return t && t !== '讀取中…' && t.includes('TURN_0600_END');
      }, { timeout: 15_000 }).toBe(true);
      const hist600 = await page.locator('#copyText').textContent();

      const foundTurns = [...new Set([...hist600.matchAll(/TURN_(\d{4})_END/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
      const minT = foundTurns[0] ?? 0;
      const maxT = foundTurns[foundTurns.length - 1] ?? 0;
      const gaps = [];
      for (let k = minT; k <= maxT; k++) {
        if (!foundTurns.includes(k)) gaps.push(k);
      }
      record('R4 Pi 600 turns live ! output: newest turns up to 600 with no gap', `range=${minT}..${maxT} count=${foundTurns.length} gaps=${gaps.length}`);
      expect(maxT).toBe(600);
      expect(foundTurns.length).toBeGreaterThanOrEqual(20);
      expect(gaps).toEqual([]);

      await page.locator('#copyDoneBtn').click();
      await expect(page.locator('#copyView')).toBeHidden();
      const sizeAfter600 = windowSizeOf(pi600Sess);
      const wsOptAfter600 = windowOptOf(pi600Sess, 'window-size');
      const wtHistAfter600 = windowOptOf(pi600Sess, '@wt_hist');
      record(
        `R4 Pi 600 turns restore: size=${sizeBefore600} window-size="${wsOptBefore600}" @wt_hist=""`,
        `size=${sizeAfter600} window-size="${wsOptAfter600}" @wt_hist="${wtHistAfter600}"`,
      );
      expect(sizeAfter600).toBe(sizeBefore600);
      expect(wsOptAfter600).toBe(wsOptBefore600);
      expect(wtHistAfter600).toBe('');
      killSessionSafe(pi600Sess);

      // 4c. less receives no size change on 「歷史」.
      const lessFile = path.join(filesDir, 'less-sample.txt');
      writeFileSync(lessFile, `${Array.from({ length: 100 }, (_, i) => `LESS-R4-${String(i + 1).padStart(3, '0')}`).join('\n')}\n`);
      tmux('new-session', '-d', '-s', lessSess, '-x', '120', '-y', '28', '--', 'less', lessFile);
      await expect.poll(() => tmux('display-message', '-p', '-t', `=${lessSess}:`, '#{alternate_on} #{pane_current_command}').trim()).toBe('1 less');

      await loginAndAttach(page, lessSess);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LESS-R4-001'))).toBe(true);
      const lessSizeBefore = windowSizeOf(lessSess);
      let lessSizeChanged = false;
      let pollingLess = true;
      const pollLess = (async () => {
        while (pollingLess) {
          if (windowSizeOf(lessSess) !== lessSizeBefore) lessSizeChanged = true;
          await sleep(15);
        }
      })();
      await page.locator('#historyBtn').click();
      await expect(page.locator('#copyView')).toBeVisible();
      await expect(page.locator('#copyText')).toContainText('LESS-R4-001');
      await sleep(150);
      pollingLess = false;
      await pollLess;
      const lessSizeAfter = windowSizeOf(lessSess);
      record(`R4 less: no window size change (before=${lessSizeBefore})`, `changed=${lessSizeChanged} after=${lessSizeAfter}`);
      expect(lessSizeChanged).toBe(false);
      expect(lessSizeAfter).toBe(lessSizeBefore);
      await page.locator('#copyDoneBtn').click();
      killSessionSafe(lessSess);

      // 4d. vim (if installed) receives no size change on 「歷史」.
      if (HAS_VIM) {
        tmux('new-session', '-d', '-s', vimSess, '-x', '120', '-y', '28', '--', VIM_BIN, '-u', 'NONE', '-N', lessFile);
        await expect.poll(() => tmux('display-message', '-p', '-t', `=${vimSess}:`, '#{alternate_on}').trim()).toBe('1');
        await loginAndAttach(page, vimSess);
        await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LESS-R4-001'))).toBe(true);
        const vimSizeBefore = windowSizeOf(vimSess);
        let vimSizeChanged = false;
        let pollingVim = true;
        const pollVim = (async () => {
          while (pollingVim) {
            if (windowSizeOf(vimSess) !== vimSizeBefore) vimSizeChanged = true;
            await sleep(15);
          }
        })();
        await page.locator('#historyBtn').click();
        await expect(page.locator('#copyView')).toBeVisible();
        await expect(page.locator('#copyText')).toContainText('LESS-R4-001');
        await sleep(150);
        pollingVim = false;
        await pollVim;
        const vimSizeAfter = windowSizeOf(vimSess);
        record(`R4 vim: no window size change (before=${vimSizeBefore})`, `changed=${vimSizeChanged} after=${vimSizeAfter}`);
        expect(vimSizeChanged).toBe(false);
        expect(vimSizeAfter).toBe(vimSizeBefore);
        await page.locator('#copyDoneBtn').click();
        killSessionSafe(vimSess);
      } else {
        record('R4 vim: no window size change (if installed)', 'skipped (vim is not installed)');
      }

      expect(bad).toEqual([]);
    } finally {
      await context.close();
      await clipReader.close();
      killSessionSafe(pi60Sess);
      killSessionSafe(pi600Sess);
      killSessionSafe(lessSess);
      killSessionSafe(vimSess);
    }
  });

  test('5. R6: send special text and 70 KB text via 「送出」 without Enter to real Pi, agy, and bash', async ({ browser }) => {
    test.skip(!HAS_PI, 'pi is not on PATH');
    test.skip(!HAS_AGY, 'agy is not on PATH');

    const piSess = 'real-r6-pi';
    const agySess = 'real-r6-agy';
    const bashSess = 'real-r6-bash';

    const sessFile = path.join(piSessDir, 'r6.jsonl');
    writePiConversation(sessFile, piWorkDir, 3);
    startPiSession(piSess, sessFile, 'TURN_003_END');
    startAgySession(agySess);
    startBashSession(bashSess);

    const specialText = [
      "第一行：未成對引號 ' 測試",
      '第二行：中文與表情符號 😀🚀',
      '第三行：R6_SPECIAL_END',
    ].join('\n');

    const lines70k = ['R6_70K_START 中文長文字分段送出測試起點'];
    let idx = 2;
    while (Buffer.byteLength(lines70k.join('\n'), 'utf8') < 70 * 1024) {
      lines70k.push(`R6_70K_L${String(idx++).padStart(4, '0')} 繁體中文長文字測試段落，確認分段切點完整不遺失。`);
    }
    lines70k.push('R6_70K_END 結尾標記');
    const text70k = lines70k.join('\n');
    const lineCount70k = lines70k.length;
    const byteCount70k = Buffer.byteLength(text70k, 'utf8');

    const clipReader = await createClipboardReader(browser);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['clipboard-write', 'clipboard-read'],
    });
    await context.addInitScript(CSP_HOOK);
    const page = await context.newPage();
    const bad = watch(page);

    try {
      async function sendViaCompose(text) {
        await clearClipboard(page, clipReader);
        await page.locator('#cin').evaluate((el, val) => {
          el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }, text);
        await page.locator('#sendBtn').click();
        await expect(page.locator('#cin')).toHaveValue('');
        await expect(page.locator('#copyToastMsg')).toHaveText('已複製並送出', { timeout: 10_000 });
        return clipReader.read(page);
      }

      // --- Pi ---
      await loginAndAttach(page, piSess);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('TURN_003_END'))).toBe(true);

      const piSpecClip = await sendViaCompose(specialText);
      let piSpecScreen = '';
      await expect.poll(async () => {
        const rows = await rowsOf(page);
        const joined = rows.join('\n');
        const ok = joined.includes("未成對引號 '") && joined.includes('😀🚀') && joined.includes('R6_SPECIAL_END');
        if (ok) piSpecScreen = rows.filter((r) => /未成對引號|😀🚀|R6_SPECIAL_END/.test(r)).map((r) => r.trim()).join(' / ');
        return ok;
      }, { timeout: 10_000 }).toBe(true);
      record('R6 Pi special: clipboard equal & all lines shown', `clipEqual=${piSpecClip === specialText} shown="${piSpecScreen}"`);
      expect(piSpecClip).toBe(specialText);
      expect(piSpecScreen).toContain('R6_SPECIAL_END');
      await page.locator('#term').click();
      await page.keyboard.press('Control+c');
      await expect.poll(async () => (await rowsOf(page)).every((r) => !r.includes('R6_SPECIAL_END'))).toBe(true);

      const pi70Clip = await sendViaCompose(text70k);
      const piPasteRe = new RegExp(`\\[paste #\\d+ \\+${lineCount70k} lines\\]`);
      let piPlaceholder = '';
      await expect.poll(async () => {
        const rows = await rowsOf(page);
        const hit = rows.find((r) => piPasteRe.test(r));
        if (hit) piPlaceholder = hit.trim();
        return Boolean(hit);
      }, { timeout: 25_000 }).toBe(true);
      record(
        `R6 Pi 70KB (${byteCount70k} B, ${lineCount70k} lines): clipboard equal & placeholder matches line count`,
        `clipEqual=${pi70Clip === text70k} placeholder="${piPlaceholder}"`,
      );
      expect(pi70Clip).toBe(text70k);
      expect(piPlaceholder).toMatch(piPasteRe);
      await page.locator('#term').click();
      await page.keyboard.press('Control+c');
      await expect.poll(async () => (await rowsOf(page)).every((r) => !piPasteRe.test(r))).toBe(true);

      // --- agy ---
      await loginAndAttach(page, agySess);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('? for shortcuts'))).toBe(true);

      const agySpecClip = await sendViaCompose(specialText);
      let agySpecScreen = '';
      await expect.poll(async () => {
        const rows = await rowsOf(page);
        const joined = rows.join('\n');
        const ok = (joined.includes("未成對引號 '") && joined.includes('R6_SPECIAL_END'))
          || /\[Pasted text #\d+ \+3 lines\]/.test(joined);
        if (ok) agySpecScreen = rows.filter((r) => /未成對引號|😀🚀|R6_SPECIAL_END|Pasted text/.test(r)).map((r) => r.trim()).join(' / ');
        return ok;
      }, { timeout: 10_000 }).toBe(true);
      record('R6 agy special: clipboard equal & text/placeholder shown', `clipEqual=${agySpecClip === specialText} shown="${agySpecScreen}"`);
      expect(agySpecClip).toBe(specialText);
      await page.locator('#term').click();
      await page.keyboard.press('Control+u');
      await sleep(250);

      const agy70Clip = await sendViaCompose(text70k);
      const agyPasteRe = new RegExp(`\\[Pasted text #\\d+ \\+${lineCount70k} lines\\]`);
      let agyPlaceholder = '';
      await expect.poll(async () => {
        const rows = await rowsOf(page);
        const hit = rows.find((r) => agyPasteRe.test(r));
        if (hit) agyPlaceholder = hit.trim();
        return Boolean(hit);
      }, { timeout: 25_000 }).toBe(true);
      record(
        `R6 agy 70KB (${byteCount70k} B, ${lineCount70k} lines): clipboard equal & placeholder matches line count`,
        `clipEqual=${agy70Clip === text70k} placeholder="${agyPlaceholder}"`,
      );
      expect(agy70Clip).toBe(text70k);
      expect(agyPlaceholder).toMatch(agyPasteRe);
      await page.locator('#term').click();
      await page.keyboard.press('Control+u');
      await expect.poll(async () => (await rowsOf(page)).every((r) => !agyPasteRe.test(r))).toBe(true);

      // --- bash ---
      const rlDumpFile = path.join(filesDir, 'bash-readline-70k.txt');
      tmux('send-keys', '-t', `=${bashSess}:`, `bind -x '"\\C-x\\C-r": printf "%s" "$READLINE_LINE" > ${rlDumpFile}'; echo RL_READY`, 'Enter');
      await expect.poll(() => tmux('capture-pane', '-p', '-t', `=${bashSess}:`)).toContain('RL_READY');

      await loginAndAttach(page, bashSess);
      await expect.poll(async () => (await cursorRow(page)).trim() !== '').toBe(true);

      const bashSpecClip = await sendViaCompose(specialText);
      await expect.poll(async () => {
        const joined = (await rowsOf(page)).join('\n');
        return joined.includes("未成對引號 '") && joined.includes('😀🚀') && joined.includes('R6_SPECIAL_END');
      }, { timeout: 10_000 }).toBe(true);
      const bashSpecScreen = (await rowsOf(page)).filter((r) => /未成對引號|😀🚀|R6_SPECIAL_END/.test(r)).map((r) => r.trim()).join(' / ');
      record('R6 bash special: clipboard equal & all lines held without Enter', `clipEqual=${bashSpecClip === specialText} shown="${bashSpecScreen}"`);
      expect(bashSpecClip).toBe(specialText);
      await page.locator('#term').click();
      await page.keyboard.press('Control+c');
      await sleep(200);

      const bash70Clip = await sendViaCompose(text70k);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('R6_70K_END')), { timeout: 30_000 }).toBe(true);
      // Dump bash READLINE_LINE without submitting Enter to prove bash holds the full 70 KB text.
      tmux('send-keys', '-t', `=${bashSess}:`, 'C-x', 'C-r');
      await expect.poll(() => existsSync(rlDumpFile) && statSync(rlDumpFile).size >= byteCount70k, { timeout: 10_000 }).toBe(true);
      const bashHeld = readFileSync(rlDumpFile, 'utf8').replace(/\r/g, '\n');
      const bashHeldBytes = Buffer.byteLength(bashHeld, 'utf8');
      record(
        `R6 bash 70KB (${byteCount70k} B, ${lineCount70k} lines): clipboard equal & bash READLINE_LINE holds full text`,
        `clipEqual=${bash70Clip === text70k} heldEqual=${bashHeld === text70k} heldBytes=${bashHeldBytes}`,
      );
      expect(bash70Clip).toBe(text70k);
      expect(bashHeld).toBe(text70k);
      await page.locator('#term').click();
      await page.keyboard.press('Control+c');
      await sleep(200);

      expect(bad).toEqual([]);
    } finally {
      await context.close();
      await clipReader.close();
      killSessionSafe(piSess);
      killSessionSafe(agySess);
      killSessionSafe(bashSess);
    }
  });

  test('6. R7: 1148x450 mouse + DejaVu Sans Mono — Pi /model shows Enter to select, lower frame line, and status line', async ({ browser }) => {
    test.skip(!HAS_PI, 'pi is not on PATH');
    test.skip(!hasDejaVuSansMono(), 'DejaVu Sans Mono font is not installed');

    const piSess = 'real-r7-pi';
    const sessFile = path.join(piSessDir, 'r7.jsonl');
    writePiConversation(sessFile, piWorkDir, 3);
    startPiSession(piSess, sessFile, 'TURN_003_END');

    const context = await browser.newContext({ viewport: { width: 1148, height: 450 } });
    await context.addInitScript(CSP_HOOK);
    const page = await context.newPage();
    const bad = watch(page);
    await routeDejaVuFont(page);

    try {
      await loginAndAttach(page, piSess);
      await expect.poll(() => rowCountOf(page)).toBeGreaterThanOrEqual(27);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('TURN_003_END'))).toBe(true);

      const rows = await rowCountOf(page);
      await page.locator('#term').click();
      await page.keyboard.insertText('/model');
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.trim().startsWith('/model'))).toBe(true);
      await sleep(100);
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('Enter to select')), { timeout: 10_000 }).toBe(true);

      const screenRows = await rowsOf(page);
      const enterIdx = screenRows.findIndex((r) => r.includes('Enter to select'));
      const lowerFrameIdx = screenRows.findIndex((r, i) => i > enterIdx && /─{20,}/.test(r));
      const statusIdx = screenRows.findIndex((r, i) => i > lowerFrameIdx && r.includes('claude-opus-5-6'));

      record(
        'R7 Pi /model at 1148x450 (DejaVu Sans Mono): Enter to select, lower frame, and status line visible',
        `rows=${rows} enterRow=${enterIdx} lowerFrameRow=${lowerFrameIdx} statusRow=${statusIdx}`,
      );
      expect(enterIdx).toBeGreaterThanOrEqual(0);
      expect(lowerFrameIdx).toBeGreaterThan(enterIdx);
      expect(statusIdx).toBeGreaterThan(lowerFrameIdx);

      // Leave /model with Escape.
      await page.keyboard.press('Escape');
      await expect.poll(async () => (await rowsOf(page)).every((r) => !r.includes('Enter to select'))).toBe(true);

      await page.unroute('**/app.mjs');
      expect(bad).toEqual([]);
    } finally {
      await context.close();
      killSessionSafe(piSess);
    }
  });
});
