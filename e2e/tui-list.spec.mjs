// T5 e2e tests (R5 session list drag reorder, rename, safe close, old server compat;
// R7 short desktop layout, row counts vs 029daf0, font size control, multiline compose & voice bar).
import { test, expect } from '@playwright/test';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, openSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const URL_ = () => process.env.WT_E2E_URL;
const PASSWORD = () => process.env.WT_E2E_PASSWORD;
const SOCK = () => process.env.WT_E2E_TMUX_SOCKET;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Row counts measured once on commit 029daf0 with "DejaVu Sans Mono" first in fontFamily.
const OLD_ROWS_1148x900 = 53;
const OLD_ROWS_PHONE_390x844 = 46;

function tmuxEnv(tmpdir = process.env.WT_E2E_TMUX_TMPDIR) {
  const env = { ...process.env, TMUX_TMPDIR: tmpdir };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

function tmux(...args) {
  return execFileSync('tmux', ['-L', SOCK(), ...args], {
    env: tmuxEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function killSessionSafe(name) {
  try { tmux('kill-session', '-t', `=${name}`); } catch { /* already gone */ }
}

function tmuxSessions() {
  try {
    return tmux('list-sessions', '-F', '#{session_name}').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function panePid(sessionName) {
  return tmux('list-panes', '-t', `=${sessionName}:`, '-F', '#{pane_pid}').trim();
}

function shellQuote(s) {
  return `'${s.replace(/'/g, "'\"'\"'")}'`;
}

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

function hasDejaVuSansMono() {
  try {
    const out = execFileSync('fc-list', [':', 'family'], { encoding: 'utf8' });
    return out.split('\n').some((l) => l.split(',').some((f) => f.trim() === 'DejaVu Sans Mono'));
  } catch {
    return false;
  }
}

const rowsOf = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#term .xterm-rows > div')].map((r) => r.textContent.replace(/\u00a0/g, ' ').trimEnd()));

const rowCountOf = (page) => page.evaluate(() =>
  document.querySelectorAll('#term .xterm-rows > div').length);

const drawerNames = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#sessList .sess .meta div:first-child')].map((el) => el.textContent));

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

const WS_SPY_HOOK = () => {
  const OrigWS = window.WebSocket;
  window.__wsList = [];
  window.WebSocket = class SpyWebSocket extends OrigWS {
    constructor(url, protocols) {
      super(url, protocols);
      window.__wsList.push(this);
      window.__lastWS = this;
    }
  };
};

async function login(page, password = PASSWORD()) {
  await page.locator('#login:not(.hidden), #app:not(.hidden)').waitFor({ state: 'visible' });
  if (await page.locator('#login').isVisible()) {
    await page.locator('#pw').fill(password);
    await page.locator('#loginBtn').click();
  }
  await expect(page.locator('#app')).toBeVisible();
}

async function loginAndAttach(page, sessionName, baseUrl = URL_(), password = PASSWORD()) {
  await page.goto(`${baseUrl}?session=${encodeURIComponent(sessionName)}`);
  await login(page, password);
  await expect(page.locator('#sessName')).toHaveText(sessionName);
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
}

async function openDrawer(page) {
  if (await page.locator('#drawer').isHidden()) {
    const resP = page.waitForResponse((r) => r.request().method() === 'GET' && r.url().endsWith('/api/sessions'));
    await page.locator('#menuBtn').click();
    await resP;
  }
  await expect(page.locator('#drawer')).toBeVisible();
  await expect(page.locator('#sessList .sess').first()).toBeVisible();
}

async function waitFileLength(filePath, wantLen, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastLen = -1;
  while (Date.now() < deadline) {
    try {
      const sz = statSync(filePath).size;
      lastLen = sz;
      if (sz >= wantLen) return sz;
    } catch { /* not yet created */ }
    await sleep(30);
  }
  throw new Error(`timed out waiting for ${filePath} to reach ${wantLen} bytes (last=${lastLen})`);
}

function waitFileExists(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      statSync(filePath);
      return;
    } catch { /* wait */ }
  }
  throw new Error(`timed out waiting for ${filePath}`);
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

async function mouseDragRow(page, fromName, targetY) {
  const handle = page.locator('#sessList .sess', { hasText: fromName }).locator('.handle');
  const box = await handle.boundingBox();
  expect(box, `handle box for ${fromName}`).not.toBeNull();
  const x = Math.round(box.x + box.width / 2);
  const y0 = Math.round(box.y + box.height / 2);
  await page.mouse.move(x, y0);
  await page.mouse.down();
  await page.mouse.move(x, Math.round((y0 + targetY) / 2), { steps: 4 });
  await expect(page.locator('#sessList .drop-line')).toBeVisible();
  await page.mouse.move(x, Math.round(targetY), { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('#sessList .drop-line')).toHaveCount(0);
}

async function touchDragRow(page, cdp, fromName, targetY) {
  const handle = page.locator('#sessList .sess', { hasText: fromName }).locator('.handle');
  const box = await handle.boundingBox();
  expect(box, `handle box for ${fromName}`).not.toBeNull();
  const x = Math.round(box.x + box.width / 2);
  const y0 = Math.round(box.y + box.height / 2);

  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y: y0, id: 1 }],
  });
  for (let i = 1; i <= 8; i++) {
    const y = Math.round(y0 + ((targetY - y0) * i) / 8);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y, id: 1 }],
    });
    await sleep(20);
  }
  await expect(page.locator('#sessList .drop-line')).toBeVisible();
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
  await expect(page.locator('#sessList .drop-line')).toHaveCount(0);
}

test.describe.configure({ mode: 'serial' });

let fullBrowser = null;
let micBrowser = null;
let tmpDir = null;
const trackedSessions = new Set();

function track(...names) {
  for (const n of names) trackedSessions.add(n);
}

function cleanupTracked() {
  for (const name of trackedSessions) killSessionSafe(name);
  trackedSessions.clear();
}

test.beforeAll(async ({ playwright }) => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wt-e2e-list-'));
  fullBrowser = await playwright.chromium.launch({ channel: 'chromium' });
  micBrowser = await playwright.chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${process.env.WT_E2E_FAKE_MIC_WAV}`,
    ],
  });
});

test.afterAll(async () => {
  if (fullBrowser) await fullBrowser.close().catch(() => {});
  if (micBrowser) await micBrowser.close().catch(() => {});
  cleanupTracked();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

test('1. R5.1: drag reorder by mouse and touch persists across reload, second context, and server restart', async () => {
  // Start a private second server with its own temp config, tmux socket, and port so we can safely restart it.
  const srvTmp = mkdtempSync(path.join(os.tmpdir(), 'wt-e2e-restart-'));
  const srvTmuxTmp = path.join(srvTmp, 'tmux');
  const srvConfig = path.join(srvTmp, 'config');
  const srvSock = `wt-e2e-r-${randomBytes(6).toString('hex')}`;
  const srvPass = randomBytes(12).toString('base64url');
  const srvTmuxEnv = tmuxEnv(srvTmuxTmp);
  let srvProc = null;

  const stopServer = async () => {
    if (srvProc && srvProc.exitCode === null) {
      srvProc.kill('SIGTERM');
      for (let i = 0; i < 50 && srvProc.exitCode === null; i++) await sleep(100);
      if (srvProc.exitCode === null) srvProc.kill('SIGKILL');
    }
    srvProc = null;
  };

  try {
    execFileSync('mkdir', ['-p', srvTmuxTmp, srvConfig]);
    execFileSync('chmod', ['700', srvTmuxTmp, srvConfig]);

    const bin = path.join(srvTmp, 'web-terminal');
    execFileSync('go', ['build', '-o', bin, './cmd/web-terminal'], { cwd: repoRoot, stdio: 'inherit' });
    const baseEnv = { ...srvTmuxEnv, XDG_CONFIG_HOME: srvConfig };
    const pw = spawnSync(bin, ['passwd'], { input: `${srvPass}\n`, env: baseEnv, encoding: 'utf8' });
    if (pw.status !== 0) throw new Error(`passwd failed: ${pw.stderr}`);

    for (const s of ['ord-a', 'ord-b', 'ord-c']) {
      execFileSync('tmux', ['-L', srvSock, 'new-session', '-d', '-s', s], { env: srvTmuxEnv });
    }

    const status = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', maxBuffer: 64 << 20 }));
    const dns = String(status.Self.DNSName).replace(/\.$/, '');
    const port = await freePort();
    const srvUrl = `https://${dns}:${port}/`;

    const startServer = async (logName) => {
      const logPath = path.join(srvTmp, logName);
      const logFd = openSync(logPath, 'w');
      srvProc = spawn(bin, ['serve', '--port', String(port), '--tmux-socket', srvSock], {
        env: baseEnv,
        stdio: ['ignore', logFd, logFd],
      });
      let up = false;
      for (let i = 0; i < 100 && !up; i++) {
        if (srvProc.exitCode !== null) throw new Error('second test server exited early');
        up = existsSync(logPath) && /listening on/.test(readFileSync(logPath, 'utf8')) && (await canConnect(dns, port));
        if (!up) await sleep(100);
      }
      if (!up) throw new Error('second test server did not start listening');
    };

    await startServer('server1.log');

    // (a) Mouse drag in desktop context: move ord-a below ord-c -> [ord-b, ord-c, ord-a]
    const ctxDesktop = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctxDesktop.addInitScript(CSP_HOOK);
    const page1 = await ctxDesktop.newPage();
    const bad1 = watch(page1);

    await loginAndAttach(page1, 'ord-a', srvUrl, srvPass);
    await openDrawer(page1);
    const initialOrder = await drawerNames(page1);
    expect(initialOrder).toHaveLength(3);
    const first = initialOrder[0];
    const last = initialOrder[2];
    const lastBox = await page1.locator('#sessList .sess', { hasText: last }).boundingBox();
    const put1 = page1.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/api/sessions/order'));
    await mouseDragRow(page1, first, lastBox.y + lastBox.height + 10);
    expect((await put1).status()).toBe(204);
    const afterMouse = [initialOrder[1], initialOrder[2], initialOrder[0]];
    expect(await drawerNames(page1)).toEqual(afterMouse);

    // Reload -> order preserved
    await page1.reload();
    await login(page1, srvPass);
    await openDrawer(page1);
    expect(await drawerNames(page1)).toEqual(afterMouse);

    // (b) Second browser context (touch, hasTouch) sees same order, then touch-drags last item to top
    const ctxTouch = await fullBrowser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 3,
    });
    await ctxTouch.addInitScript(CSP_HOOK);
    const page2 = await ctxTouch.newPage();
    const bad2 = watch(page2);
    const cdp2 = await ctxTouch.newCDPSession(page2);

    await page2.goto(srvUrl);
    await login(page2, srvPass);
    await openDrawer(page2);
    expect(await drawerNames(page2)).toEqual(afterMouse);

    const topBox = await page2.locator('#sessList .sess').first().boundingBox();
    const put2 = page2.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/api/sessions/order'));
    await touchDragRow(page2, cdp2, afterMouse[2], topBox.y - 10);
    expect((await put2).status()).toBe(204);
    const afterTouch = [afterMouse[2], afterMouse[0], afterMouse[1]];
    expect(await drawerNames(page2)).toEqual(afterTouch);

    // First desktop context also sees touch-dragged order after reload
    await page1.reload();
    await login(page1, srvPass);
    await openDrawer(page1);
    expect(await drawerNames(page1)).toEqual(afterTouch);

    // (c) Restart the second server with the same config directory -> order still preserved
    await stopServer();
    await startServer('server2.log');

    await page1.reload();
    await login(page1, srvPass);
    await openDrawer(page1);
    expect(await drawerNames(page1)).toEqual(afterTouch);

    expect(bad1).toEqual([]);
    expect(bad2).toEqual([]);
    await ctxDesktop.close();
    await ctxTouch.close();
  } finally {
    await stopServer();
    spawnSync('tmux', ['-L', srvSock, 'kill-server'], { env: srvTmuxEnv, stdio: 'ignore' });
    rmSync(srvTmp, { recursive: true, force: true });
  }
});

test('2. R5.1: swiping/clicking outside handle, pointercancel during drag, and failing PUT rollback', async () => {
  const names = Array.from({ length: 12 }, (_, i) => `t5-sc-${String(i + 1).padStart(2, '0')}`);
  track(...names);
  for (const n of names) tmux('new-session', '-d', '-s', n);

  // (a) Touch swipe outside ≡ scrolls the list, clicking opens session, neither changes order or sends PUT.
  const ctxTouch = await fullBrowser.newContext({
    viewport: { width: 390, height: 500 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  await ctxTouch.addInitScript(CSP_HOOK);
  const tPage = await ctxTouch.newPage();
  const badT = watch(tPage);
  const cdpT = await ctxTouch.newCDPSession(tPage);

  let putCount = 0;
  await tPage.route('**/api/sessions/order', async (route) => {
    if (route.request().method() === 'PUT') putCount++;
    await route.continue();
  });

  await loginAndAttach(tPage, names[0]);
  await openDrawer(tPage);
  const orderBefore = await drawerNames(tPage);
  expect(orderBefore).toHaveLength(12);

  // Swipe up on .meta (outside ≡) -> #sessList scrolls, no PUT, order unchanged.
  const metaBox = await tPage.locator('#sessList .sess').nth(2).locator('.meta').boundingBox();
  expect(metaBox).not.toBeNull();
  const sx = Math.round(metaBox.x + metaBox.width / 2);
  const sy = Math.round(metaBox.y + metaBox.height / 2);
  await cdpT.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: sx, y: sy, id: 1 }] });
  for (let i = 1; i <= 6; i++) {
    await cdpT.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: sx, y: Math.round(sy - i * 25), id: 1 }],
    });
    await sleep(15);
  }
  await cdpT.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => tPage.evaluate(() => document.getElementById('sessList').scrollTop)).toBeGreaterThan(0);
  expect(await drawerNames(tPage)).toEqual(orderBefore);
  expect(putCount).toBe(0);

  // Scroll back to top and tap outside ≡ -> attaches clicked session, no PUT.
  await tPage.evaluate(() => { document.getElementById('sessList').scrollTop = 0; });
  await tPage.locator('#sessList .sess', { hasText: names[1] }).locator('.meta').click();
  await expect(tPage.locator('#sessName')).toHaveText(names[1]);
  await expect(tPage.locator('#drawer')).toBeHidden();
  expect(putCount).toBe(0);

  // (b) pointercancel during a touch drag -> drop-line removed, nothing changes, no PUT.
  await openDrawer(tPage);
  await tPage.evaluate(() => { document.getElementById('sessList').scrollTop = 0; });
  const hBox = await tPage.locator('#sessList .sess').first().locator('.handle').boundingBox();
  const targetBox = await tPage.locator('#sessList .sess').nth(3).boundingBox();
  const hx = Math.round(hBox.x + hBox.width / 2);
  const hy0 = Math.round(hBox.y + hBox.height / 2);
  const hy1 = Math.round(targetBox.y + targetBox.height * 0.75);
  await cdpT.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: hx, y: hy0, id: 2 }] });
  for (let i = 1; i <= 5; i++) {
    await cdpT.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: hx, y: Math.round(hy0 + ((hy1 - hy0) * i) / 5), id: 2 }],
    });
    await sleep(15);
  }
  await expect(tPage.locator('#sessList .drop-line')).toBeVisible();
  await cdpT.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await expect(tPage.locator('#sessList .drop-line')).toHaveCount(0);
  expect(await drawerNames(tPage)).toEqual(orderBefore);
  expect(putCount).toBe(0);

  await tPage.unroute('**/api/sessions/order');
  expect(badT).toEqual([]);
  await ctxTouch.close();

  // (c) Failing PUT (500) -> old order restored and error message shown.
  const ctxDesk = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctxDesk.addInitScript(CSP_HOOK);
  const page = await ctxDesk.newPage();
  const bad = watch(page, [/Failed to load resource: the server responded with a status of 500/]);

  await page.route('**/api/sessions/order', async (route) => {
    if (route.request().method() === 'PUT') {
      await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal error"}' });
      return;
    }
    await route.continue();
  });

  await loginAndAttach(page, names[0]);
  await openDrawer(page);
  const beforeFail = await drawerNames(page);
  const row3Box = await page.locator('#sessList .sess').nth(2).boundingBox();
  await mouseDragRow(page, beforeFail[0], row3Box.y + row3Box.height + 5);

  await expect(page.locator('#notice')).toHaveText('順序沒有儲存，請再試一次');
  await expect.poll(() => drawerNames(page)).toEqual(beforeFail);

  await page.unroute('**/api/sessions/order');
  expect(bad).toEqual([]);
  await ctxDesk.close();
  cleanupTracked();
});

test('3. R5.2: rename while program runs, reconnect after disconnect and while disconnected, tmux rename-session, reopening & old deep link', async () => {
  const s1 = 't5-ren-a';
  const s2 = 't5-ren-b';
  const s3 = 't5-ren-c';
  const s2Renamed = 't5-ren-b2';
  const s2Disconn = 't5-ren-b3';
  const s2Tmux = 't5-ren-b4';
  track(s1, s2, s3, s2Renamed, s2Disconn, s2Tmux);

  tmux('new-session', '-d', '-s', s1);
  // s2 runs bash with scrollback so 「歷史」 works and pane_pid can be checked.
  tmux('new-session', '-d', '-s', s2, '--', 'bash', '--norc', '--noprofile');
  tmux('send-keys', '-t', `=${s2}:`, 'for i in $(seq 1 40); do echo "HIST-$i"; done; echo READY_REN', 'Enter');
  tmux('new-session', '-d', '-s', s3);

  await expect.poll(() => tmux('capture-pane', '-p', '-t', `=${s2}:`)).toContain('READY_REN');
  const pidBefore = panePid(s2);

  const ctxA = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  const ctxB = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctxA.addInitScript(CSP_HOOK);
  await ctxA.addInitScript(WS_SPY_HOOK);
  await ctxB.addInitScript(CSP_HOOK);
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const badA = watch(pageA);
  const badB = watch(pageB);

  await loginAndAttach(pageA, s2);
  await loginAndAttach(pageB, s2);
  await expect.poll(async () => (await rowsOf(pageA)).some((r) => r.includes('READY_REN'))).toBe(true);

  // Establish a known order [s1, s2, s3] so we can assert position stays unchanged across renames.
  await openDrawer(pageA);
  const orderBefore = await drawerNames(pageA);
  const posOfS2 = orderBefore.indexOf(s2);
  expect(posOfS2).toBeGreaterThanOrEqual(0);

  await test.step('3a. rename via UI while running: pid & position unchanged, both pages update, typing works, forced disconnect reconnects', async () => {
    await pageA.locator('#sessList .sess', { hasText: s2 }).getByRole('button', { name: '改名' }).click();
    await expect(pageA.locator('#renameModal')).toBeVisible();
    await pageA.locator('#renameName').fill(s2Renamed);
    await pageA.locator('#renameOk').click();
    await expect(pageA.locator('#renameModal')).toBeHidden();

    // Both connected pages show new name immediately; position in list unchanged; pane PID unchanged.
    await expect(pageA.locator('#sessName')).toHaveText(s2Renamed);
    await expect(pageB.locator('#sessName')).toHaveText(s2Renamed);
    expect(panePid(s2Renamed)).toBe(pidBefore);
    const expectedOrder = orderBefore.map((n) => (n === s2 ? s2Renamed : n));
    expect(await drawerNames(pageA)).toEqual(expectedOrder);
    await pageA.locator('#scrim').click();
    await expect(pageA.locator('#drawer')).toBeHidden();

    // Typing still works without reconnecting.
    await pageA.locator('#term').click();
    await pageA.keyboard.type('echo AFTER_RENAME_1');
    await pageA.keyboard.press('Enter');
    await expect.poll(async () => (await rowsOf(pageA)).some((r) => r === 'AFTER_RENAME_1')).toBe(true);
    await expect.poll(async () => (await rowsOf(pageB)).some((r) => r === 'AFTER_RENAME_1')).toBe(true);

    // Forced disconnect -> reconnects cleanly to renamed session.
    const wsCountBefore = await pageA.evaluate(() => window.__wsList.length);
    await pageA.evaluate(() => window.__lastWS.close());
    await expect.poll(() => pageA.evaluate(() => window.__wsList.length)).toBeGreaterThan(wsCountBefore);
    await expect(pageA.locator('#dot')).not.toHaveClass(/warn|err/);
    await expect(pageA.locator('#sessName')).toHaveText(s2Renamed);
    const lastWsUrl = await pageA.evaluate(() => window.__lastWS.url);
    expect(lastWsUrl).toContain(`session=${encodeURIComponent(s2Renamed)}`);
  });

  await test.step('3b. rename while pageA is disconnected -> reconnects by id to new name', async () => {
    let releaseMe = null;
    let held = false;
    await pageA.route('**/api/me', async (route) => {
      if (!held) {
        held = true;
        await new Promise((r) => { releaseMe = r; });
      }
      await route.continue();
    });

    const wsCountBefore = await pageA.evaluate(() => window.__wsList.length);
    await pageA.evaluate(() => window.__lastWS.close());
    await expect(pageA.locator('#banner')).toBeVisible();
    await expect.poll(() => Boolean(releaseMe)).toBe(true);

    // Rename in tmux while pageA is disconnected and waiting on reconnect.
    tmux('rename-session', '-t', `=${s2Renamed}`, s2Disconn);

    // Unblock reconnect -> pageA looks up session by id and reconnects to s2Disconn.
    releaseMe();

    await expect.poll(() => pageA.evaluate(() => window.__wsList.length)).toBeGreaterThan(wsCountBefore);
    await expect(pageA.locator('#sessName')).toHaveText(s2Disconn);
    await expect(pageA.locator('#dot')).not.toHaveClass(/warn|err/);
    await expect(pageA.locator('#banner')).toBeHidden();
    expect(await pageA.locator('#notice').textContent(), 'no notice after a plain rename').toBe('');
    await pageA.unroute('**/api/me');
    const lastWsUrl = await pageA.evaluate(() => window.__lastWS.url);
    expect(lastWsUrl).toContain(`session=${encodeURIComponent(s2Disconn)}`);

    await pageA.locator('#term').click();
    await pageA.keyboard.type('echo AFTER_DISCONN_REN');
    await pageA.keyboard.press('Enter');
    await expect.poll(async () => (await rowsOf(pageA)).some((r) => r === 'AFTER_DISCONN_REN')).toBe(true);
  });

  await test.step('3c. direct tmux rename-session: history right after does not detach; both pages follow within ~10 s; order unchanged', async () => {
    // Wait for pageB to also reflect s2Disconn before testing direct tmux rename.
    await expect(pageB.locator('#sessName')).toHaveText(s2Disconn, { timeout: 15_000 });

    tmux('rename-session', '-t', `=${s2Disconn}`, s2Tmux);

    // Press 「歷史」 IMMEDIATELY after tmux rename (before the 10 s WS poll updates the name):
    // must succeed by id and NOT detach the page.
    await pageA.locator('#historyBtn').click();
    await expect(pageA.locator('#copyView')).toBeVisible();
    await expect(pageA.locator('#copyText')).toContainText('HIST-1');
    await expect(pageA.locator('#empty')).toBeHidden();

    // Both pages follow to s2Tmux within ~10 s (allow 15 s margin); scrolled view stays open on pageA.
    await expect(pageA.locator('#sessName')).toHaveText(s2Tmux, { timeout: 15_000 });
    await expect(pageB.locator('#sessName')).toHaveText(s2Tmux, { timeout: 15_000 });
    await expect(pageA.locator('#copyView')).toBeVisible();
    await pageA.locator('#copyDoneBtn').click();
    await expect(pageA.locator('#copyView')).toBeHidden();

    await openDrawer(pageA);
    const expectedOrder = orderBefore.map((n) => (n === s2 ? s2Tmux : n));
    expect(await drawerNames(pageA)).toEqual(expectedOrder);
    expect(panePid(s2Tmux)).toBe(pidBefore);
  });

  await test.step('3d. opening page again returns to renamed session; ?session=<old name> shows 找不到 session', async () => {
    // Re-open root URL in same context (uses wt.lastSessionId / wt.lastSession) -> returns to s2Tmux.
    await pageA.goto(URL_());
    await login(pageA);
    await expect(pageA.locator('#sessName')).toHaveText(s2Tmux);
    await expect(pageA.locator('#dot')).not.toHaveClass(/warn|err/);

    // Even if wt.lastSession still had an older name, wt.lastSessionId finds the renamed session.
    await pageA.evaluate((old) => localStorage.setItem('wt.lastSession', old), s2);
    await pageA.goto(URL_());
    await login(pageA);
    await expect(pageA.locator('#sessName')).toHaveText(s2Tmux);
    await expect(pageA.locator('#dot')).not.toHaveClass(/warn|err/);

    // ?session=<old name> uses name only -> shows 「找不到 session」.
    await pageA.goto(`${URL_()}?session=${encodeURIComponent(s2)}`);
    await login(pageA);
    await expect(pageA.locator('#notice')).toContainText(`找不到 session「${s2}」`);
    await expect(pageA.locator('#empty')).toBeVisible();
  });

  expect(badA).toEqual([]);
  expect(badB).toEqual([]);
  await ctxA.close();
  await ctxB.close();
  cleanupTracked();
});

test('4. R5.2: rename error cases — duplicate name, invalid name, session already gone', async () => {
  const sA = 't5-err-a';
  const sB = 't5-err-b';
  const sGone = 't5-err-gone';
  track(sA, sB, sGone);
  tmux('new-session', '-d', '-s', sA);
  tmux('new-session', '-d', '-s', sB);
  tmux('new-session', '-d', '-s', sGone);

  const ctx = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(CSP_HOOK);
  const page = await ctx.newPage();
  const bad = watch(page, [/Failed to load resource: the server responded with a status of (404|409)/]);

  await loginAndAttach(page, sA);
  await openDrawer(page);

  // (a) Invalid name -> right message, dialog stays open.
  await page.locator('#sessList .sess', { hasText: sA }).getByRole('button', { name: '改名' }).click();
  await expect(page.locator('#renameModal')).toBeVisible();
  await page.locator('#renameName').fill('bad name!');
  await page.locator('#renameOk').click();
  await expect(page.locator('#renameErr')).toHaveText('名稱只能用英數、底線、連字號，最長 32 字');
  await expect(page.locator('#renameModal')).toBeVisible();

  // (b) Duplicate name (409) -> right message, dialog stays open.
  await page.locator('#renameName').fill(sB);
  await page.locator('#renameOk').click();
  await expect(page.locator('#renameErr')).toHaveText('已經有同名的 session');
  await expect(page.locator('#renameModal')).toBeVisible();
  await page.locator('#renameCancel').click();
  await expect(page.locator('#renameModal')).toBeHidden();

  // (c) Session already gone (404) -> right message, dialog closes, list refreshed.
  await page.locator('#sessList .sess', { hasText: sGone }).getByRole('button', { name: '改名' }).click();
  await expect(page.locator('#renameModal')).toBeVisible();
  killSessionSafe(sGone);
  await page.locator('#renameName').fill('t5-err-gone2');
  await page.locator('#renameOk').click();
  await expect(page.locator('#renameModal')).toBeHidden();
  await expect(page.locator('#notice')).toHaveText('這個 session 已經不存在');
  await expect.poll(() => drawerNames(page)).not.toContain(sGone);

  expect(bad).toEqual([]);
  await ctx.close();
  cleanupTracked();
});

test('5. R5.3: safe close with outdated list protects swapped session; normal close still works', async () => {
  const sKeep = 't5-keep';
  const sSwap = 't5-swap';
  const sMoved = 't5-moved';
  track(sKeep, sSwap, sMoved);

  tmux('new-session', '-d', '-s', sKeep);
  tmux('new-session', '-d', '-s', sSwap);

  const ctx = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(CSP_HOOK);
  const page = await ctx.newPage();
  const bad = watch(page, [/Failed to load resource: the server responded with a status of 409/]);

  await loginAndAttach(page, sKeep);
  await openDrawer(page);
  await expect(page.locator('#sessList .sess', { hasText: sSwap })).toBeVisible();

  // While the drawer holds the old list (sKeep = id1, sSwap = id2):
  // rename sSwap -> sMoved, then rename sKeep -> sSwap!
  // Now the name "t5-swap" belongs to id1 (previously sKeep), NOT id2!
  tmux('rename-session', '-t', `=${sSwap}`, sMoved);
  tmux('rename-session', '-t', `=${sKeep}`, sSwap);

  // User clicks 「關閉」 on the stale "t5-swap" row (which still carries id2).
  await page.locator('#sessList .sess', { hasText: sSwap }).getByRole('button', { name: '關閉' }).click();
  await expect(page.locator('#closeModal')).toBeVisible();
  await page.locator('#closeOk').click();

  await expect(page.locator('#notice')).toHaveText('清單已經變動，沒有關閉任何 session，請再確認一次');
  // BOTH sessions still exist in tmux!
  const liveAfter409 = tmuxSessions();
  expect(liveAfter409).toContain(sSwap);
  expect(liveAfter409).toContain(sMoved);
  // List was refreshed with current names.
  await expect.poll(() => drawerNames(page)).toEqual(expect.arrayContaining([sSwap, sMoved]));

  // Normal close still works on the refreshed list.
  await page.locator('#sessList .sess', { hasText: sMoved }).getByRole('button', { name: '關閉' }).click();
  await expect(page.locator('#closeModal')).toBeVisible();
  await page.locator('#closeOk').click();
  await expect.poll(() => tmuxSessions()).not.toContain(sMoved);
  expect(tmuxSessions()).toContain(sSwap);

  expect(bad).toEqual([]);
  await ctx.close();
  cleanupTracked();
});

test('6. Compat: old server (list without id) sends no PATCH or PUT and shows notice; close by name still works', async () => {
  const s1 = 't5-old-1';
  const s2 = 't5-old-2';
  track(s1, s2);
  tmux('new-session', '-d', '-s', s1);
  tmux('new-session', '-d', '-s', s2);

  const ctx = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(CSP_HOOK);
  await ctx.addInitScript(WS_SPY_HOOK);
  const page = await ctx.newPage();
  const bad = watch(page);

  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const list = await res.json();
    const stripped = list.map(({ name, windows, others }) => ({ name, windows, others }));
    await route.fulfill({ response: res, json: stripped });
  });

  const forbidden = [];
  await page.route('**/api/sessions/**', async (route) => {
    const m = route.request().method();
    if (m === 'PATCH' || m === 'PUT') forbidden.push(`${m} ${route.request().url()}`);
    await route.continue();
  });

  await loginAndAttach(page, s1);

  // Reconnect to a new session of the same name: no notice without ids.
  let releaseMe = null;
  await page.route('**/api/me', async (route) => {
    await new Promise((r) => { releaseMe = r; });
    await route.continue();
  });
  await page.evaluate(() => window.__lastWS.close());
  await expect.poll(() => Boolean(releaseMe)).toBe(true);
  killSessionSafe(s1);
  tmux('new-session', '-d', '-s', s1);
  await page.unroute('**/api/me', { behavior: 'ignoreErrors' });
  releaseMe();
  await expect.poll(() => page.evaluate(() => window.__wsList.length)).toBe(2);
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
  expect(await page.locator('#notice').textContent()).toBe('');

  await openDrawer(page);

  // Attempt rename -> no PATCH, notice shown.
  await page.locator('#sessList .sess', { hasText: s1 }).getByRole('button', { name: '改名' }).click();
  await expect(page.locator('#notice')).toHaveText('服務版本較舊，請重新整理網頁');
  await expect(page.locator('#renameModal')).toBeHidden();

  // Clear notice, attempt drag reorder -> no PUT, notice shown.
  await page.evaluate(() => {
    const n = document.getElementById('notice');
    n.textContent = '';
    n.classList.add('hidden');
  });
  const handle = page.locator('#sessList .sess', { hasText: s1 }).locator('.handle');
  const hBox = await handle.boundingBox();
  const row2Box = await page.locator('#sessList .sess', { hasText: s2 }).boundingBox();
  await page.mouse.move(Math.round(hBox.x + hBox.width / 2), Math.round(hBox.y + hBox.height / 2));
  await page.mouse.down();
  await page.mouse.move(Math.round(hBox.x + hBox.width / 2), Math.round(row2Box.y + row2Box.height + 5), { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('#notice')).toHaveText('服務版本較舊，請重新整理網頁');
  expect(forbidden).toEqual([]);

  // Close by name still works (no ?id= query param).
  const delReqP = page.waitForRequest((r) => r.method() === 'DELETE' && r.url().includes(`/api/sessions/${s2}`));
  await page.locator('#sessList .sess', { hasText: s2 }).getByRole('button', { name: '關閉' }).click();
  await page.locator('#closeOk').click();
  const delReq = await delReqP;
  expect(delReq.url()).not.toContain('id=');
  await expect.poll(() => tmuxSessions()).not.toContain(s2);

  await page.unroute('**/api/sessions');
  await page.unroute('**/api/sessions/**');
  expect(bad).toEqual([]);
  await ctx.close();
  cleanupTracked();
});

test('7. R7: short desktop layout (1148x450), tall desktop (1148x900), and phone (390x844) row counts and geometry', async () => {
  test.skip(!hasDejaVuSansMono(), 'DejaVu Sans Mono font is not installed on this machine');

  const sess = 't5-layout';
  track(sess);
  tmux('new-session', '-d', '-s', sess);

  // (a) Short desktop 1148x450 (mouse): >= 27 rows, font 12, header + compose in one bottom row, PQ mark visible.
  const ctxShort = await fullBrowser.newContext({ viewport: { width: 1148, height: 450 } });
  await ctxShort.addInitScript(CSP_HOOK);
  const pShort = await ctxShort.newPage();
  const badShort = watch(pShort);
  await routeDejaVuFont(pShort);

  await loginAndAttach(pShort, sess);
  await expect.poll(() => rowCountOf(pShort)).toBeGreaterThanOrEqual(27);

  const shortInfo = await pShort.evaluate(() => {
    const hdr = document.querySelector('header').getBoundingClientRect();
    const comp = document.getElementById('compose').getBoundingClientRect();
    const term = document.getElementById('termWrap').getBoundingClientRect();
    const pq = document.getElementById('pq').getBoundingClientRect();
    const fs = parseFloat(getComputedStyle(document.querySelector('#term .xterm-rows')).fontSize);
    const rows = document.querySelectorAll('#term .xterm-rows > div').length;
    return { hdr, comp, term, pq, pqText: document.getElementById('pq').textContent, fs, rows };
  });
  expect(shortInfo.rows, '1148x450 rows').toBeGreaterThanOrEqual(27);
  expect(shortInfo.fs, '1148x450 default fontSize').toBe(12);
  // Header and compose box sit side-by-side in the same bottom row below #termWrap.
  expect(Math.abs(shortInfo.hdr.top - shortInfo.comp.top)).toBeLessThanOrEqual(2);
  expect(Math.abs(shortInfo.hdr.bottom - shortInfo.comp.bottom)).toBeLessThanOrEqual(2);
  expect(shortInfo.hdr.right).toBeLessThanOrEqual(shortInfo.comp.left + 1);
  expect(shortInfo.hdr.top).toBeGreaterThanOrEqual(shortInfo.term.bottom - 1);
  expect(shortInfo.hdr.bottom).toBeLessThanOrEqual(451);
  // PQ mark visible inside the viewport and inside header.
  expect(shortInfo.pqText).toBe('PQ-TLS');
  expect(shortInfo.pq.width).toBeGreaterThan(20);
  expect(shortInfo.pq.height).toBeGreaterThan(10);
  expect(shortInfo.pq.right).toBeLessThanOrEqual(shortInfo.hdr.right + 1);
  await expect(pShort.locator('#pq')).toBeVisible();

  await pShort.unroute('**/app.mjs');
  expect(badShort).toEqual([]);
  await ctxShort.close();

  // (b) Tall desktop 1148x900: header on top, font 13, same row count as commit 029daf0.
  const ctxTall = await fullBrowser.newContext({ viewport: { width: 1148, height: 900 } });
  await ctxTall.addInitScript(CSP_HOOK);
  const pTall = await ctxTall.newPage();
  const badTall = watch(pTall);
  await routeDejaVuFont(pTall);

  await loginAndAttach(pTall, sess);
  await expect.poll(() => rowCountOf(pTall)).toBe(OLD_ROWS_1148x900);

  const tallInfo = await pTall.evaluate(() => {
    const hdr = document.querySelector('header').getBoundingClientRect();
    const term = document.getElementById('termWrap').getBoundingClientRect();
    const fs = parseFloat(getComputedStyle(document.querySelector('#term .xterm-rows')).fontSize);
    return { hdr, term, fs };
  });
  expect(tallInfo.hdr.top).toBeLessThan(10);
  expect(tallInfo.hdr.bottom).toBeLessThanOrEqual(tallInfo.term.top + 1);
  expect(tallInfo.fs).toBe(13);

  // Resizing from tall (900) to short (450) updates default font size from 13 to 12 automatically.
  await pTall.setViewportSize({ width: 1148, height: 450 });
  await expect.poll(() => pTall.evaluate(() =>
    parseFloat(getComputedStyle(document.querySelector('#term .xterm-rows')).fontSize),
  )).toBe(12);
  await expect.poll(() => rowCountOf(pTall)).toBe(shortInfo.rows);

  await pTall.unroute('**/app.mjs');
  expect(badTall).toEqual([]);
  await ctxTall.close();

  // (c) Phone 390x844 (touch): same row count as commit 029daf0, font 13, key bar visible.
  const ctxPhone = await fullBrowser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 3,
  });
  await ctxPhone.addInitScript(CSP_HOOK);
  const pPhone = await ctxPhone.newPage();
  const badPhone = watch(pPhone);
  await routeDejaVuFont(pPhone);

  await loginAndAttach(pPhone, sess);
  await expect.poll(() => rowCountOf(pPhone)).toBe(OLD_ROWS_PHONE_390x844);
  const phoneFs = await pPhone.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#term .xterm-rows')).fontSize));
  expect(phoneFs).toBe(13);
  await expect(pPhone.locator('#keys')).toBeVisible();

  await pPhone.unroute('**/app.mjs');
  expect(badPhone).toEqual([]);
  await ctxPhone.close();
  cleanupTracked();
});

test('8. R7: font size A+ and A- change rows, persist after reload, stay isolated per context, and sync scrolled view', async () => {
  const sess = 't5-font';
  track(sess);
  tmux('new-session', '-d', '-s', sess);

  const ctx1 = await fullBrowser.newContext({ viewport: { width: 1148, height: 450 } });
  const ctx2 = await fullBrowser.newContext({ viewport: { width: 1148, height: 450 } });
  await ctx1.addInitScript(CSP_HOOK);
  await ctx2.addInitScript(CSP_HOOK);
  const p1 = await ctx1.newPage();
  const p2 = await ctx2.newPage();
  const bad1 = watch(p1);
  const bad2 = watch(p2);

  await loginAndAttach(p1, sess);
  await loginAndAttach(p2, sess);

  await openDrawer(p1);
  await expect(p1.locator('#fontVal')).toHaveText('12');
  const rows12 = await rowCountOf(p1);
  const rowsP2Before = await rowCountOf(p2);

  // Increase font size via A＋ (12 -> 16) -> fewer terminal rows
  for (let i = 0; i < 4; i++) await p1.locator('#fontInc').click();
  await expect(p1.locator('#fontVal')).toHaveText('16');
  await p1.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await expect.poll(() => rowCountOf(p1)).toBeLessThan(rows12);
  const rows16 = await rowCountOf(p1);

  // Decrease font size via A− (16 -> 10) -> more terminal rows
  for (let i = 0; i < 6; i++) await p1.locator('#fontDec').click();
  await expect(p1.locator('#fontVal')).toHaveText('10');
  await p1.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await expect.poll(() => rowCountOf(p1)).toBeGreaterThan(rows12);
  const rows10 = await rowCountOf(p1);
  expect(rows10).toBeGreaterThan(rows16);

  // Scrolled view keeps the terminal's font size (10px).
  await p1.locator('#scrim').click();
  await p1.locator('#historyBtn').click();
  await expect(p1.locator('#copyView')).toBeVisible();
  const copyFs = await p1.evaluate(() => parseFloat(getComputedStyle(document.getElementById('copyText')).fontSize));
  expect(copyFs).toBe(10);
  await p1.locator('#copyDoneBtn').click();

  // Reload ctx1 -> font size 10 and rows stay persisted.
  await p1.reload();
  await login(p1);
  await expect(p1.locator('#sessName')).toHaveText(sess);
  await expect.poll(() => rowCountOf(p1)).toBe(rows10);
  await openDrawer(p1);
  await expect(p1.locator('#fontVal')).toHaveText('10');

  // Second browser context is unaffected (still default 12).
  await openDrawer(p2);
  await expect(p2.locator('#fontVal')).toHaveText('12');
  expect(await rowCountOf(p2)).toBe(rowsP2Before);

  expect(bad1).toEqual([]);
  expect(bad2).toEqual([]);
  await ctx1.close();
  await ctx2.close();
  cleanupTracked();
});

test('9. R7: short desktop layout supports 5-line compose send and usable voice status bar during recording', async () => {
  const sess = 't5-short-use';
  track(sess);
  const logFile = path.join(tmpDir, `${sess}.bin`);
  const readyFile = path.join(tmpDir, `${sess}.ready`);
  const script = [
    `printf '\\033[?2004h'`,
    `stty raw -echo`,
    `exec 3>${shellQuote(logFile)}`,
    `: > ${shellQuote(readyFile)}`,
    `exec cat >&3`,
  ].join('; ');
  tmux('new-session', '-d', '-s', sess, '-x', '80', '-y', '24', '--', 'bash', '-c', script);
  waitFileExists(readyFile);

  const ctx = await micBrowser.newContext({
    viewport: { width: 1148, height: 450 },
    permissions: ['microphone'],
  });
  await ctx.addInitScript(CSP_HOOK);
  const page = await ctx.newPage();
  const bad = watch(page);

  await loginAndAttach(page, sess);
  const cin = page.locator('#cin');
  const sendBtn = page.locator('#sendBtn');
  const micBtn = page.locator('#micBtn');
  const voiceStatus = page.locator('#voiceStatus');

  // (a) 5-line compose grows upwards inside viewport and delivers all 5 lines.
  const hBefore = (await cin.boundingBox()).height;
  await cin.click();
  const fiveLines = ['line-one', 'line-two', 'line-three', 'line-four', 'line-five'];
  for (let i = 0; i < fiveLines.length; i++) {
    await page.keyboard.type(fiveLines[i]);
    if (i < fiveLines.length - 1) await page.keyboard.press('Enter');
  }
  const boxAfter = await cin.boundingBox();
  expect(boxAfter.height, 'textarea grew for 5 lines').toBeGreaterThan(hBefore + 20);
  expect(boxAfter.y + boxAfter.height, 'textarea stays within viewport').toBeLessThanOrEqual(451);
  expect(boxAfter.y, 'textarea grew upwards cleanly').toBeGreaterThan(200);

  await sendBtn.click();
  await expect(cin).toHaveValue('');
  const want = Buffer.from(`\x1b[200~${fiveLines.join('\r')}\x1b[201~`, 'utf8');
  await waitFileLength(logFile, want.length);
  expect(readFileSync(logFile).equals(want)).toBe(true);

  // (b) Voice recording in short desktop layout: #voiceStatus is visible above bottom row and usable.
  // Intercept /api/voice/transcribe so shared fake-agy event logs stay clean for v9.spec.mjs.
  await page.route(/\/api\/voice\/transcribe(\?|$)/, async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"text":"short voice ok"}' });
  });
  await expect(micBtn).toBeVisible();
  await micBtn.click();
  await expect(voiceStatus).toBeVisible();
  await expect(voiceStatus).toContainText('錄音中');
  await expect(page.locator('#voiceSens')).toBeVisible();

  const layout = await page.evaluate(() => ({
    vs: document.getElementById('voiceStatus').getBoundingClientRect(),
    hdr: document.querySelector('header').getBoundingClientRect(),
    comp: document.getElementById('compose').getBoundingClientRect(),
    term: document.getElementById('termWrap').getBoundingClientRect(),
  }));
  expect(layout.vs.height).toBeGreaterThan(20);
  expect(layout.vs.top).toBeGreaterThanOrEqual(layout.term.bottom - 1);
  expect(layout.vs.bottom).toBeLessThanOrEqual(layout.hdr.top + 1);
  expect(layout.vs.bottom).toBeLessThanOrEqual(layout.comp.top + 1);
  expect(layout.vs.width).toBeGreaterThan(1000);

  await sleep(1800);
  await micBtn.click();
  await expect(cin).toHaveValue('short voice ok', { timeout: 15_000 });
  await expect(voiceStatus).toBeHidden({ timeout: 15_000 });
  await page.unroute(/\/api\/voice\/transcribe(\?|$)/);

  expect(bad).toEqual([]);
  await ctx.close();
  cleanupTracked();
});

test('10. R5.2: reconnect after session recreated with same name and new id keeps history working and stays attached', async () => {
  const sess = 't5-recreate';
  track(sess);
  tmux('new-session', '-d', '-s', sess, '--', 'bash', '--norc', '--noprofile');
  tmux('send-keys', '-t', `=${sess}:`, 'echo BEFORE_RECREATE', 'Enter');
  await expect.poll(() => tmux('capture-pane', '-p', '-t', `=${sess}:`)).toContain('BEFORE_RECREATE');

  const ctx = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(CSP_HOOK);
  await ctx.addInitScript(WS_SPY_HOOK);
  const page = await ctx.newPage();
  const bad = watch(page, [/Failed to load resource: the server responded with a status of 503/]);

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('BEFORE_RECREATE'))).toBe(true);
  const oldId = await page.evaluate(() => localStorage.getItem('wt.lastSessionId'));
  expect(oldId).toMatch(/^\$\d+-\d+$/);

  // Fail /api/me once during reconnect while killing and recreating the tmux session under the same name.
  let meFails = 0;
  let recreated = false;
  await page.route('**/api/me', async (route) => {
    if (meFails === 0) {
      meFails++;
      killSessionSafe(sess);
      tmux('new-session', '-d', '-s', sess, '--', 'bash', '--norc', '--noprofile');
      tmux('send-keys', '-t', `=${sess}:`, 'echo AFTER_RECREATE', 'Enter');
      recreated = true;
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' });
      return;
    }
    await route.continue();
  });

  const wsCountBefore = await page.evaluate(() => window.__wsList.length);
  await page.evaluate(() => window.__lastWS.close());
  await expect.poll(() => recreated).toBe(true);
  await expect.poll(() => page.evaluate(() => window.__wsList.length)).toBeGreaterThan(wsCountBefore);
  const replaced = '原本的 session 已結束，已連到同名的新 session';
  await expect(page.locator('#notice')).toHaveText(replaced, { timeout: 3000 });
  await expect(page.locator('#drawerNotice')).toHaveText(replaced);
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
  await expect(page.locator('#banner')).toBeHidden();
  await expect(page.locator('#sessName')).toHaveText(sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('AFTER_RECREATE'))).toBe(true);
  await page.unroute('**/api/me');

  // Press 「歷史」: must answer 200 with the new session id and keep the live session attached.
  const histResP = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/api/sessions/${sess}/history`));
  await page.locator('#historyBtn').click();
  const histRes = await histResP;
  expect(histRes.status(), 'history response status').toBe(200);
  await expect(page.locator('#copyView')).toBeVisible();
  await expect(page.locator('#copyText')).toContainText('AFTER_RECREATE');
  await expect(page.locator('#empty')).toBeHidden();
  await expect(page.locator('#sessName')).toHaveText(sess);
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);

  const newId = await page.evaluate(() => localStorage.getItem('wt.lastSessionId'));
  expect(newId).toMatch(/^\$\d+-\d+$/);
  expect(newId).not.toBe(oldId);
  expect(histRes.url()).toContain(`id=${encodeURIComponent(newId)}`);

  await page.locator('#copyDoneBtn').click();
  expect(bad).toEqual([]);
  await ctx.close();
  cleanupTracked();
});

test('11. R5.1: notice raised while drawer is open on phone (390x844) is unobstructed (elementFromPoint) and clears after 6 s', async () => {
  const s1 = 't5-ph-1';
  const s2 = 't5-ph-2';
  track(s1, s2);
  tmux('new-session', '-d', '-s', s1);
  tmux('new-session', '-d', '-s', s2);

  const ctx = await fullBrowser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 3,
  });
  await ctx.addInitScript(CSP_HOOK);
  const page = await ctx.newPage();
  const bad = watch(page, [/Failed to load resource: the server responded with a status of 500/]);
  const cdp = await ctx.newCDPSession(page);

  await page.route('**/api/sessions/order', async (route) => {
    if (route.request().method() === 'PUT') {
      await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal error"}' });
      return;
    }
    await route.continue();
  });

  await loginAndAttach(page, s1);
  await openDrawer(page);
  const before = await drawerNames(page);
  const lastBox = await page.locator('#sessList .sess').last().boundingBox();
  await touchDragRow(page, cdp, before[0], lastBox.y + lastBox.height + 10);

  const wantMsg = '順序沒有儲存，請再試一次';
  await expect(page.locator('#notice')).toHaveText(wantMsg);
  await expect.poll(() => drawerNames(page)).toEqual(before);

  // Verify the notice text is actually unobstructed on screen at its centre via elementFromPoint,
  // located inside #drawer under its heading.
  const hits = await page.evaluate((want) => {
    const h2 = document.querySelector('#drawer h2').getBoundingClientRect();
    const drawer = document.getElementById('drawer').getBoundingClientRect();
    const candidates = [...document.querySelectorAll('#notice, #drawerNotice')]
      .filter((el) => el.textContent === want && !el.classList.contains('hidden'));
    return candidates.map((el) => {
      const r = el.getBoundingClientRect();
      const cx = Math.round(r.left + r.width / 2);
      const cy = Math.round(r.top + r.height / 2);
      const topEl = document.elementFromPoint(cx, cy);
      return {
        id: el.id,
        hit: topEl === el || (topEl !== null && el.contains(topEl)),
        topEl: topEl ? `${topEl.tagName.toLowerCase()}#${topEl.id}.${topEl.className}` : null,
        insideDrawer: r.left >= drawer.left - 1 && r.right <= drawer.right + 1
          && r.top >= h2.bottom - 1 && r.bottom <= drawer.bottom + 1,
      };
    });
  }, wantMsg);
  expect(hits.length, 'notice element present').toBeGreaterThan(0);
  expect(
    hits.some((h) => h.hit && h.insideDrawer),
    `notice must be unobstructed inside #drawer under heading; got ${JSON.stringify(hits)}`,
  ).toBe(true);

  // Disappears after the 6-second timeout.
  await expect(page.locator('#drawerNotice')).toBeHidden({ timeout: 9_000 });
  await expect(page.locator('#notice')).toBeHidden();

  await page.unroute('**/api/sessions/order');
  expect(bad).toEqual([]);
  await ctx.close();
  cleanupTracked();
});

// A bash session whose screen says which one it is.
async function startMarked(name, mark) {
  tmux('new-session', '-d', '-s', name, '--', 'bash', '--norc', '--noprofile');
  tmux('send-keys', '-t', `=${name}:`, `echo ${mark}`, 'Enter');
  await expect.poll(() => paneText(name).split('\n')).toContain(mark);
}

const paneText = (name) => tmux('capture-pane', '-p', '-t', `=${name}:`);

// Header, typing, history and stored values all belong to the original session.
async function expectOnOriginal(page, { original, newcomer, id }) {
  await expect(page.locator('#sessName')).toHaveText(original, { timeout: 5000 });
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r === 'MARK_ORIGINAL')).toBe(true);
  await page.locator('#term').click();
  await page.keyboard.type('echo TYPED_$((40+2))');
  await page.keyboard.press('Enter');
  await expect.poll(() => paneText(original)).toContain('TYPED_42');
  expect(paneText(newcomer)).not.toContain('TYPED_');

  await page.locator('#historyBtn').click();
  await expect(page.locator('#copyText')).toContainText('MARK_ORIGINAL');
  expect(await page.locator('#copyText').textContent()).not.toContain('MARK_NEWCOMER');
  await page.locator('#copyDoneBtn').click();

  const stored = await page.evaluate(() => [localStorage.getItem('wt.lastSession'), localStorage.getItem('wt.lastSessionId')]);
  expect(stored).toEqual([original, id]);
  expect(await page.evaluate(() => window.__lastWS.url)).toContain(`&id=${encodeURIComponent(id)}`);
  expect(await page.locator('#notice').textContent(), 'no notice after a plain rename').toBe('');
}

const idOf = (name) => tmux('display-message', '-p', '-t', `=${name}:`, '#{session_id}-#{session_created}').trim();

test('12. M2: clicking a stale list entry attaches to its session, not to the one that took its name', async () => {
  const [home, name, moved] = ['t5-id-home', 't5-id-name', 't5-id-moved'];
  track(home, name, moved);
  await startMarked(home, 'MARK_HOME');
  await startMarked(name, 'MARK_ORIGINAL');
  const id = idOf(name);

  const ctx = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(CSP_HOOK);
  await ctx.addInitScript(WS_SPY_HOOK);
  const page = await ctx.newPage();
  const bad = watch(page);

  await loginAndAttach(page, home);
  await openDrawer(page);
  tmux('rename-session', '-t', `=${name}`, moved);
  await startMarked(name, 'MARK_NEWCOMER');
  await page.locator('#sessList .sess', { hasText: name }).locator('.meta').click();

  await expectOnOriginal(page, { original: moved, newcomer: name, id });

  expect(bad).toEqual([]);
  await ctx.close();
  cleanupTracked();
});

test('13. M2: a reconnect with an outdated list stays on the original session', async () => {
  const [name, moved] = ['t5-rc-name', 't5-rc-moved'];
  track(name, moved);
  await startMarked(name, 'MARK_ORIGINAL');
  const id = idOf(name);

  const ctx = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(CSP_HOOK);
  await ctx.addInitScript(WS_SPY_HOOK);
  const page = await ctx.newPage();
  const bad = watch(page);

  await loginAndAttach(page, name);

  // Rename after the reconnect has read the list and before it connects.
  let swapped = false;
  await page.route('**/api/sessions', async (route) => {
    const response = await route.fetch();
    if (!swapped) {
      swapped = true;
      tmux('rename-session', '-t', `=${name}`, moved);
      await startMarked(name, 'MARK_NEWCOMER');
    }
    await route.fulfill({ response });
  });
  await page.evaluate(() => window.__lastWS.close());
  await expect.poll(() => page.evaluate(() => window.__wsList.length)).toBe(2);
  await page.unroute('**/api/sessions');

  await expectOnOriginal(page, { original: moved, newcomer: name, id });

  expect(bad).toEqual([]);
  await ctx.close();
  cleanupTracked();
});
