// T3 e2e tests (R1 line start/end, R3 OSC 52 & selection clipboard, R6 copy-before-send & long text).
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { promises as dnsPromises } from 'node:dns';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const URL_ = () => process.env.WT_E2E_URL;
const PASSWORD = () => process.env.WT_E2E_PASSWORD;
const SOCK = () => process.env.WT_E2E_TMUX_SOCKET;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmux(...args) {
  const env = { ...process.env, TMUX_TMPDIR: process.env.WT_E2E_TMUX_TMPDIR };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return execFileSync('tmux', ['-L', SOCK(), ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function killSessionSafe(name) {
  try { tmux('kill-session', '-t', `=${name}`); } catch { /* already gone */ }
}

function shellQuote(s) {
  return `'${s.replace(/'/g, "'\"'\"'")}'`;
}

// xterm.js documents two paste transformations:
// 1. \r?\n -> \r
// 2. When bracketed paste mode (\x1b[?2004h) is enabled, wrap in \x1b[200~ ... \x1b[201~.
function expectedBracketedPasteBytes(text) {
  return Buffer.from(`\x1b[200~${text.replace(/\r?\n/g, '\r')}\x1b[201~`, 'utf8');
}

const rowsOf = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#term .xterm-rows > div')].map((r) => r.textContent.replace(/\u00a0/g, ' ').trimEnd()));

const rowCountOf = (page) => page.evaluate(() => document.querySelectorAll('#term .xterm-rows > div').length);

const cursorRow = (page) => page.evaluate(() => {
  const c = document.querySelector('#term .xterm-rows .xterm-cursor');
  return c && c.parentElement ? c.parentElement.textContent.replace(/\u00a0/g, ' ').trimEnd() : '';
});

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
  if (await page.locator('#login').isVisible()) {
    await page.locator('#pw').fill(PASSWORD());
    await page.locator('#loginBtn').click();
  }
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#sessName')).toHaveText(sessionName);
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
}

async function waitFileLength(filePath, wantLen, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastLen = -1;
  while (Date.now() < deadline) {
    try {
      const sz = statSync(filePath).size;
      lastLen = sz;
      if (sz >= wantLen) return sz;
    } catch { /* file not created yet */ }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${filePath} to reach ${wantLen} bytes (last=${lastLen})`);
}

function startRawRecorderSession(name, tmpDir) {
  const logFile = path.join(tmpDir, `${name}.bin`);
  const readyFile = path.join(tmpDir, `${name}.ready`);
  // Enable bracketed paste mode (\033[?2004h) so xterm emits ESC[200~ ... ESC[201~ around pastes.
  const script = `printf '\\033[?2004h'; stty raw -echo; exec 3>${shellQuote(logFile)}; : > ${shellQuote(readyFile)}; exec cat >&3`;
  tmux('new-session', '-d', '-s', name, '-x', '80', '-y', '24', '--', 'bash', '-c', script);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      statSync(readyFile);
      return logFile;
    } catch { /* wait */ }
  }
  throw new Error(`raw recorder session ${name} did not become ready`);
}

function makeMostlyChinese(targetBytes) {
  const unit = '繁體中文長文字測試段落，確認分段切點不會切斷多字元編碼。1234\n';
  const unitBytes = Buffer.byteLength(unit, 'utf8');
  const repeats = Math.ceil(targetBytes / unitBytes);
  return unit.repeat(repeats);
}

// Small Node net TCP forwarding proxy for the slow-link test:
// - Binds 127.0.0.1:<serverPort> (free because web-terminal only listens on Tailscale IPs).
// - Forwards to <tailscaleIP>:<serverPort> so the browser still visits https://<dns>:<serverPort>/
//   with full Let's Encrypt TLS validation and exact Origin matching.
// - Once a TCP connection sends > 16 KiB client->server (the 1 MB upload), throttles client->server
//   to ~rateBps (100 KB/s) and delays server->client frames by pongDelayMs (6 s > 5 s).
async function startSlowTcpProxy({ targetHost, port, rateBps = 100 * 1024, pongDelayMs = 6000 }) {
  const { address: targetIP } = await dnsPromises.lookup(targetHost);
  const sockets = new Set();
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
      if (!slowActive && c2sBytes > 16 * 1024) slowActive = true;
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
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test.describe.configure({ mode: 'serial' });

let fullBrowser = null;
let tmpDir = null;
const createdSessions = [];

function trackSession(name) {
  createdSessions.push(name);
  return name;
}

test.beforeAll(async ({ playwright }) => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wt-e2e-copy-'));
  fullBrowser = await playwright.chromium.launch({ channel: 'chromium' });
});

test.afterAll(async () => {
  if (fullBrowser) await fullBrowser.close().catch(() => {});
  for (const s of createdSessions) killSessionSafe(s);
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

test('1. R1: Cmd+Left/Right moves to line start/end in bash, keeps URL, compose box sends nothing', async () => {
  const sess = trackSession('t3-edge');
  tmux('new-session', '-d', '-s', sess, '-x', '80', '-y', '24', '--', 'bash', '--norc', '--noprofile');

  const context = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  const wsFramesSent = [];
  page.on('websocket', (ws) => {
    if (!ws.url().includes('/ws')) return;
    ws.on('framesent', ({ payload }) => {
      if (typeof payload === 'string' && payload === '{"t":"ping"}') return;
      wsFramesSent.push(payload);
    });
  });

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await cursorRow(page)).trim() !== '', { message: 'bash prompt' }).toBe(true);
  const urlBefore = page.url();

  // Focus terminal, type text, jump to start (<S>), jump to end (<E>).
  await page.locator('#term').click();
  await page.keyboard.insertText('hello 世界 abc');
  await expect.poll(async () => (await cursorRow(page)).includes('hello 世界 abc')).toBe(true);

  await page.keyboard.press('Meta+ArrowLeft');
  await page.keyboard.insertText('<S>');
  await page.keyboard.press('Meta+ArrowRight');
  await page.keyboard.insertText('<E>');

  await expect.poll(
    async () => (await cursorRow(page)).includes('<S>hello 世界 abc<E>'),
    { message: 'line should become <S>hello 世界 abc<E>' },
  ).toBe(true);
  expect(page.url()).toBe(urlBefore);

  // In the compose box, Cmd+Left/Right must send nothing to the terminal.
  await page.locator('#cin').click();
  await page.locator('#cin').fill('compose line');
  await sleep(100); // let any ResizeObserver fit from textarea grow settle first
  const sentBefore = wsFramesSent.length;
  await page.keyboard.press('Meta+ArrowLeft');
  await page.keyboard.press('Meta+ArrowRight');
  await sleep(150);
  expect(wsFramesSent.slice(sentBefore)).toEqual([]);
  expect(page.url()).toBe(urlBefore);

  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

test('2. R3: OSC 52 copies Chinese multi-line text, keeps terminal rows unchanged, and mouse selection copies', async () => {
  const sess = trackSession('t3-osc52');
  tmux('new-session', '-d', '-s', sess, '-x', '80', '-y', '24', '--', 'bash', '--norc', '--noprofile');
  tmux('set', '-s', 'set-clipboard', 'on');

  const context = await fullBrowser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['clipboard-write', 'clipboard-read'],
  });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await cursorRow(page)).trim() !== '').toBe(true);

  const sample = '第一行：你好世界\n第二行：多行測試 🎉\n第三行 end';
  const b64 = Buffer.from(sample, 'utf8').toString('base64');

  // Clear clipboard, record terminal rows, and perform a recent user action on #term.
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await page.locator('#term').click();
  const rowsBefore = await rowCountOf(page);

  // Trigger OSC 52 from inside the pane via tmux send-keys (no extra browser events needed).
  tmux('send-keys', '-t', `=${sess}:`, `printf '\\033]52;c;${b64}\\a'`, 'Enter');

  await expect(page.locator('#copyToast')).toBeVisible();
  await expect(page.locator('#copyToastMsg')).toContainText(`已複製 ${Array.from(sample).length} 字`);
  const rowsDuring = await rowCountOf(page);
  expect(rowsDuring).toBe(rowsBefore);

  const clipText = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipText).toBe(sample);

  // Wait for auto-hide (2 s) and verify row count stays identical.
  await expect(page.locator('#copyToast')).toBeHidden({ timeout: 5000 });
  const rowsAfter = await rowCountOf(page);
  expect(rowsAfter).toBe(rowsBefore);

  // Mouse selection in #term copies on pointerup.
  await page.evaluate(() => navigator.clipboard.writeText(''));
  tmux('send-keys', '-t', `=${sess}:`, 'clear; printf "%s%s\\n" SELECT_ME _中文', 'Enter');
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.trim() === 'SELECT_ME_中文')).toBe(true);

  const rowBox = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#term .xterm-rows > div')];
    const r = rows.find((el) => el.textContent.replace(/\u00a0/g, ' ').trim() === 'SELECT_ME_中文');
    if (!r) return null;
    const b = r.getBoundingClientRect();
    return { x: b.left, y: b.top + b.height / 2, w: b.width };
  });
  expect(rowBox).not.toBeNull();
  await page.mouse.move(rowBox.x + 2, rowBox.y);
  await page.mouse.down();
  await page.mouse.move(rowBox.x + 260, rowBox.y, { steps: 5 });
  await page.mouse.up();

  await expect.poll(async () => page.evaluate(() => navigator.clipboard.readText())).toContain('SELECT_ME_中文');

  // Mouse selection in #copyText (history overlay) also copies on pointerup.
  await page.locator('#historyBtn').click();
  await expect(page.locator('#copyView')).toBeVisible();
  await expect(page.locator('#copyText')).toContainText('SELECT_ME_中文');
  await page.evaluate(() => navigator.clipboard.writeText(''));
  const histBox = await page.locator('#copyText').boundingBox();
  expect(histBox).not.toBeNull();
  await page.mouse.move(histBox.x + 8, histBox.y + 10);
  await page.mouse.down();
  await page.mouse.move(histBox.x + 260, histBox.y + 40, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).trim().length).toBeGreaterThan(0);
  await page.locator('#copyDoneBtn').click();

  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

test('3. R3.4: OSC 52 passthrough write reaches page, read request (?) sends zero WebSocket frames', async () => {
  const sess = trackSession('t3-read');
  tmux('new-session', '-d', '-s', sess, '-x', '80', '-y', '24', '--', 'bash', '--norc', '--noprofile');
  tmux('set', '-p', '-t', `=${sess}:`, 'allow-passthrough', 'on');

  const context = await fullBrowser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['clipboard-write', 'clipboard-read'],
  });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  const nonPingSent = [];
  page.on('websocket', (ws) => {
    if (!ws.url().includes('/ws')) return;
    ws.on('framesent', ({ payload }) => {
      if (typeof payload === 'string' && payload === '{"t":"ping"}') return;
      nonPingSent.push(payload);
    });
  });

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await cursorRow(page)).trim() !== '').toBe(true);

  // Positive control: prove the tmux passthrough path reaches the browser's OSC 52 handler.
  const probe = 'passthrough-write-中文';
  const probeB64 = Buffer.from(probe, 'utf8').toString('base64');
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await page.locator('#term').click();
  tmux('send-keys', '-t', `=${sess}:`, `printf '\\033Ptmux;\\033\\033]52;c;${probeB64}\\a\\033\\\\'`, 'Enter');
  await expect.poll(async () => page.evaluate(() => navigator.clipboard.readText())).toBe(probe);

  // Now send an OSC 52 read request ("?") through the exact same passthrough path.
  const beforeCount = nonPingSent.length;
  tmux('send-keys', '-t', `=${sess}:`, `printf '\\033Ptmux;\\033\\033]52;c;?\\a\\033\\\\READ_MARKER_DONE\\n'`, 'Enter');
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('READ_MARKER_DONE'))).toBe(true);
  await sleep(300);

  expect(nonPingSent.slice(beforeCount)).toEqual([]);
  // Clipboard must also remain unchanged.
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(probe);

  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

test('4. R3.5: two pages on the same session — active page writes once, idle page writes zero times and shows button', async () => {
  const sess = trackSession('t3-two');
  tmux('new-session', '-d', '-s', sess, '-x', '80', '-y', '24', '--', 'bash', '--norc', '--noprofile');
  tmux('set', '-s', 'set-clipboard', 'on');

  const spyInit = () => {
    window.__writes = [];
    const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: (text) => {
        window.__writes.push(text);
        return orig(text);
      },
    });
  };

  const ctxA = await fullBrowser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['clipboard-write', 'clipboard-read'],
  });
  const ctxB = await fullBrowser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['clipboard-write', 'clipboard-read'],
  });
  await ctxA.addInitScript(CSP_HOOK);
  await ctxA.addInitScript(spyInit);
  await ctxB.addInitScript(CSP_HOOK);
  await ctxB.addInitScript(spyInit);

  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const badA = watch(pageA);
  const badB = watch(pageB);

  await loginAndAttach(pageA, sess);
  await loginAndAttach(pageB, sess);
  await expect.poll(async () => (await cursorRow(pageA)).trim() !== '').toBe(true);

  // Wait > 5 s so pageB's login interaction ages out of the 5 s activity window.
  await sleep(5200);

  // Focus and touch pageA only.
  await pageA.bringToFront();
  await pageA.locator('#term').click();

  const text = 'multi-device-copy 裝置測試';
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  tmux('send-keys', '-t', `=${sess}:`, `printf '\\033]52;c;${b64}\\a'`, 'Enter');

  // Active pageA writes once and shows success toast.
  await expect.poll(async () => pageA.evaluate(() => window.__writes)).toEqual([text]);
  await expect(pageA.locator('#copyToastMsg')).toContainText(`已複製 ${Array.from(text).length} 字`);

  // Idle/unfocused pageB writes zero times and shows the manual copy button.
  await expect(pageB.locator('#copyToast')).toBeVisible();
  await expect(pageB.locator('#copyToastBtn')).toBeVisible();
  await expect(pageB.locator('#copyToastBtn')).toHaveText('點一下複製');
  expect(await pageB.evaluate(() => window.__writes)).toEqual([]);

  // Clicking the button on pageB writes the text without stealing focus from #cin.
  await pageB.bringToFront();
  await pageB.locator('#cin').focus();
  await pageB.locator('#copyToastBtn').click();
  await expect.poll(async () => pageB.evaluate(() => window.__writes)).toEqual([text]);
  expect(await pageB.evaluate(() => document.activeElement && document.activeElement.id)).toBe('cin');

  expect(badA).toEqual([]);
  expect(badB).toEqual([]);
  await ctxA.close();
  await ctxB.close();
  killSessionSafe(sess);
});

test('5. R3.3/R6: refused clipboard permission still sends text and shows failure notice with button', async () => {
  const sess = trackSession('t3-refused');
  const logFile = startRawRecorderSession(sess, tmpDir);

  const context = await fullBrowser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['clipboard-write', 'clipboard-read'],
  });
  await context.addInitScript(CSP_HOOK);
  // Chromium allows user-gesture clipboard.writeText even when Browser.setPermission denies
  // clipboard-write, so simulate a browser refusal (NotAllowedError) via writeText override.
  await context.addInitScript(() => {
    window.__denyClipboard = true;
    const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: (text) => (window.__denyClipboard
        ? Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError'))
        : orig(text)),
    });
  });
  const page = await context.newPage();
  const bad = watch(page);

  await loginAndAttach(page, sess);

  const text = 'permission-denied-still-sent 權限被拒照樣送出';
  await page.locator('#cin').click();
  await page.locator('#cin').fill(text);
  await page.locator('#sendBtn').click();

  // Text is sent and input cleared even when clipboard write is refused.
  const want = expectedBracketedPasteBytes(text);
  await waitFileLength(logFile, want.length);
  expect(readFileSync(logFile).equals(want)).toBe(true);
  await expect(page.locator('#cin')).toHaveValue('');

  // Failure notice with 「點一下複製」 button is visible; clicking it does not steal focus from #cin or #term.
  await expect(page.locator('#copyToast')).toBeVisible();
  await expect(page.locator('#copyToastMsg')).toHaveText('已送出，但沒有複製成功');
  await expect(page.locator('#copyToastBtn')).toBeVisible();
  await expect(page.locator('#copyToastBtn')).toHaveText('點一下複製');

  await page.locator('#cin').focus();
  await page.locator('#copyToastBtn').click();
  await expect(page.locator('#copyToastMsg')).toContainText('瀏覽器不允許複製');
  await expect(page.locator('#copyToastBtn')).toBeVisible();
  expect(await page.evaluate(() => document.activeElement && document.activeElement.id)).toBe('cin');

  // Once allowed, clicking the button copies the retained text without stealing focus from #term.
  await page.locator('#term').click();
  expect(await page.evaluate(() => !!document.activeElement?.closest('#term'))).toBe(true);
  await page.evaluate(() => { window.__denyClipboard = false; });
  await page.locator('#copyToastBtn').click();
  await expect(page.locator('#copyToastMsg')).toHaveText(`已複製 ${Array.from(text).length} 字`);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
  expect(await page.evaluate(() => !!document.activeElement?.closest('#term'))).toBe(true);

  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

test('6. R6: send special chars, 70 KB, 300 KB, 1 MB, direct terminal paste 300 KB, typing during long send, blank, disconnected', async () => {
  const context = await fullBrowser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['clipboard-write', 'clipboard-read'],
  });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  async function verifyComposeSend(sessName, text) {
    trackSession(sessName);
    const logFile = startRawRecorderSession(sessName, tmpDir);
    await loginAndAttach(page, sessName);
    await page.evaluate(() => navigator.clipboard.writeText(''));

    // Set value directly via DOM for very large strings (fill() is slow on 1 MB), triggering input.
    await page.locator('#cin').evaluate((el, val) => {
      el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
    await page.locator('#sendBtn').click();

    const want = expectedBracketedPasteBytes(text);
    await waitFileLength(logFile, want.length);
    const got = readFileSync(logFile);
    expect(got.length, `${sessName} byte length`).toBe(want.length);
    expect(got.equals(want), `${sessName} exact byte equality`).toBe(true);

    await expect(page.locator('#copyToastMsg')).toHaveText('已複製並送出');
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip, `${sessName} clipboard matches original`).toBe(text);

    killSessionSafe(sessName);
  }

  await test.step('special characters: quotes, $1, backslashes, backticks, emoji, multi-line', async () => {
    const special = `line 1: single ' and double " and unmatched '\nline 2: $1 $@ \\n \\\\ \`cmd\`\nline 3: 中文 😀🚀✨\nline 4: end`;
    await verifyComposeSend('t3-special', special);
  });

  await test.step('70 KB from compose box', async () => {
    await verifyComposeSend('t3-70k', makeMostlyChinese(70 * 1024));
  });

  await test.step('300 KB from compose box', async () => {
    await verifyComposeSend('t3-300k', makeMostlyChinese(300 * 1024));
  });

  await test.step('1 MB from compose box + typing while long send is running arrives after it', async () => {
    const sessName = trackSession('t3-1m');
    const logFile = startRawRecorderSession(sessName, tmpDir);
    await loginAndAttach(page, sessName);

    const payload = makeMostlyChinese(1024 * 1024);
    const afterTyped = 'TYPED_AFTER_1MB';

    await page.locator('#cin').evaluate((el, val) => {
      el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, payload);

    // Click send and immediately focus terminal and type so keystrokes race with the 1 MB send.
    await page.locator('#sendBtn').click();
    await page.locator('#term').click();
    await page.keyboard.type(afterTyped);

    const wantPaste = expectedBracketedPasteBytes(payload);
    const wantTotal = Buffer.concat([wantPaste, Buffer.from(afterTyped, 'utf8')]);
    await waitFileLength(logFile, wantTotal.length, 60_000);
    const got = readFileSync(logFile);
    expect(got.length).toBe(wantTotal.length);
    expect(got.equals(wantTotal)).toBe(true);

    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toBe(payload);

    killSessionSafe(sessName);
  });

  await test.step('300 KB pasted directly into the terminal', async () => {
    const sessName = trackSession('t3-paste300k');
    const logFile = startRawRecorderSession(sessName, tmpDir);
    await loginAndAttach(page, sessName);

    const payload = makeMostlyChinese(300 * 1024);
    await page.locator('#term').click();
    // Dispatch a real ClipboardEvent('paste') on xterm's helper textarea.
    await page.evaluate((text) => {
      const ta = document.querySelector('#term .xterm-helper-textarea');
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, payload);

    const want = expectedBracketedPasteBytes(payload);
    await waitFileLength(logFile, want.length);
    const got = readFileSync(logFile);
    expect(got.length).toBe(want.length);
    expect(got.equals(want)).toBe(true);

    killSessionSafe(sessName);
  });

  await test.step('blank send keeps clipboard and sends Enter; disconnected send keeps text and clipboard', async () => {
    const sessName = trackSession('t3-blank-dc');
    const logFile = startRawRecorderSession(sessName, tmpDir);
    await loginAndAttach(page, sessName);

    // Blank send -> sends \r only, leaves clipboard untouched.
    const sentinelClip = 'KEEP_CLIPBOARD_不變';
    await page.evaluate((t) => navigator.clipboard.writeText(t), sentinelClip);
    await page.locator('#cin').fill('');
    await page.locator('#sendBtn').click();

    await waitFileLength(logFile, 1);
    expect(readFileSync(logFile).equals(Buffer.from('\r'))).toBe(true);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(sentinelClip);

    // Disconnect: block /api/me so reconnect stays retrying, then detach the tmux client so server closes WS.
    await page.route('**/api/me', (route) => route.abort());
    tmux('detach-client', '-s', `=${sessName}`);
    await expect(page.locator('#banner')).toBeVisible();

    const draft = 'disconnected-draft 尚未連線草稿';
    await page.locator('#cin').fill(draft);
    await page.locator('#sendBtn').click();

    await expect(page.locator('#notice')).toBeVisible();
    await expect(page.locator('#notice')).toHaveText('尚未連線，文字已保留在輸入框');
    await expect(page.locator('#cin')).toHaveValue(draft);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(sentinelClip);
    await sleep(200);
    // No extra bytes beyond the single \r from blank send.
    expect(readFileSync(logFile).length).toBe(1);

    await page.unroute('**/api/me');
    killSessionSafe(sessName);
  });

  expect(bad).toEqual([]);
  await context.close();
});

test('7. R6 slow link: 1 MB mostly-Chinese over ~100 KB/s TCP proxy with >5 s pong latency arrives byte-identical on same WS', async ({ playwright }) => {
  test.setTimeout(120_000);
  const serverUrl = new URL(URL_());
  const host = serverUrl.hostname;
  const port = Number(serverUrl.port);

  const proxy = await startSlowTcpProxy({
    targetHost: host,
    port,
    rateBps: 100 * 1024,
    pongDelayMs: 6000,
  });

  const sessName = trackSession('t3-slow');
  const logFile = startRawRecorderSession(sessName, tmpDir);

  let slowBrowser = null;
  try {
    // Route the real Tailscale hostname to 127.0.0.1:<same port> so TLS SNI/cert and Origin stay exact.
    slowBrowser = await playwright.chromium.launch({
      channel: 'chromium',
      args: [`--host-resolver-rules=MAP ${host} 127.0.0.1`],
    });
    const context = await slowBrowser.newContext({
      viewport: { width: 1280, height: 800 },
      ignoreHTTPSErrors: false,
      permissions: ['clipboard-write', 'clipboard-read'],
    });
    await context.addInitScript(CSP_HOOK);
    const page = await context.newPage();
    const bad = watch(page);

    let wsCount = 0;
    let sendStartedAt = 0;
    let firstPongAfterSendMs = null;

    page.on('websocket', (ws) => {
      if (!ws.url().includes('/ws')) return;
      wsCount++;
      ws.on('framereceived', ({ payload }) => {
        if (sendStartedAt > 0 && firstPongAfterSendMs === null && typeof payload === 'string') {
          try {
            if (JSON.parse(payload).t === 'pong') {
              firstPongAfterSendMs = Date.now() - sendStartedAt;
            }
          } catch { /* ignore */ }
        }
      });
    });

    await loginAndAttach(page, sessName);
    expect(wsCount).toBe(1);

    const payload = makeMostlyChinese(1024 * 1024);
    await page.locator('#cin').evaluate((el, val) => {
      el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, payload);

    sendStartedAt = Date.now();
    await page.locator('#sendBtn').click();

    const want = expectedBracketedPasteBytes(payload);
    await waitFileLength(logFile, want.length, 60_000);
    // Also wait for at least one pong to arrive so we verify the >5 s pong delay actually occurred.
    await expect.poll(() => firstPongAfterSendMs, { timeout: 20_000 }).not.toBeNull();

    const got = readFileSync(logFile);
    expect(got.length).toBe(want.length);
    expect(got.equals(want)).toBe(true);
    expect(firstPongAfterSendMs, 'first pong latency during slow upload must exceed 5 s').toBeGreaterThan(5000);
    expect(wsCount, 'WebSocket connection must not have been replaced').toBe(1);
    expect(bad).toEqual([]);

    await context.close();
  } finally {
    if (slowBrowser) await slowBrowser.close().catch(() => {});
    await proxy.close();
    killSessionSafe(sessName);
  }
});
