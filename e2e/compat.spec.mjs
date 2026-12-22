// T6a compatibility tests between the new version (HEAD) and the old version (commit 029daf0).
// Runs only when WT_E2E_OLD_BIN points to a built binary of the old version; otherwise skipped with reason.
import { test, expect } from '@playwright/test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const staticDir = path.join(repoRoot, 'web', 'static');
const OLD_COMMIT = '029daf0';

const OLD_BIN = process.env.WT_E2E_OLD_BIN || '';
const OLD_BIN_OK = Boolean(OLD_BIN && existsSync(OLD_BIN));
const SKIP_REASON = !OLD_BIN
  ? 'WT_E2E_OLD_BIN is not set (set WT_E2E_OLD_BIN to a binary built from 029daf0 to run compatibility tests)'
  : `WT_E2E_OLD_BIN does not exist: ${OLD_BIN}`;

const NEW_URL = () => process.env.WT_E2E_URL;
const NEW_PASSWORD = () => process.env.WT_E2E_PASSWORD;
const NEW_SOCK = () => process.env.WT_E2E_TMUX_SOCKET;
const NEW_TMUX_TMPDIR = () => process.env.WT_E2E_TMUX_TMPDIR;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmuxEnv(tmpdir) {
  const env = { ...process.env, TMUX_TMPDIR: tmpdir };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

function tmuxOn(sock, tmpdir, ...args) {
  return execFileSync('tmux', ['-L', sock, ...args], {
    env: tmuxEnv(tmpdir),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function killSessionSafe(sock, tmpdir, name) {
  try { tmuxOn(sock, tmpdir, 'kill-session', '-t', `=${name}`); } catch { /* already gone */ }
}

function listSessions(sock, tmpdir) {
  try {
    return tmuxOn(sock, tmpdir, 'list-sessions', '-F', '#{session_name}').split('\n').filter(Boolean);
  } catch {
    return [];
  }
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

function mimeType(relPath) {
  if (relPath.endsWith('.html')) return 'text/html; charset=utf-8';
  if (relPath.endsWith('.mjs') || relPath.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (relPath.endsWith('.css')) return 'text/css; charset=utf-8';
  if (relPath.endsWith('.png')) return 'image/png';
  if (relPath.endsWith('.webmanifest')) return 'application/manifest+json';
  return 'application/octet-stream';
}

function loadOldStaticFiles() {
  const names = execFileSync('git', ['ls-tree', '-r', '--name-only', OLD_COMMIT, '--', 'web/static'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).split('\n').filter(Boolean);
  const map = new Map();
  for (const full of names) {
    const rel = full.slice('web/static/'.length);
    const buf = execFileSync('git', ['show', `${OLD_COMMIT}:${full}`], {
      cwd: repoRoot,
      maxBuffer: 16 << 20,
    });
    map.set(rel, buf);
  }
  return map;
}

async function routeNewStatic(page, baseOrigin) {
  await page.route(`${baseOrigin}/**`, async (route) => {
    const reqUrl = new URL(route.request().url());
    const p = reqUrl.pathname;
    if (p.startsWith('/api/') || p === '/ws') return route.continue();
    const rel = (p === '/' || p === '') ? 'index.html' : p.replace(/^\/+/, '');
    const resolved = path.resolve(staticDir, rel);
    if (!resolved.startsWith(staticDir + path.sep) || !existsSync(resolved) || statSync(resolved).isDirectory()) {
      return route.continue();
    }
    await route.fulfill({
      status: 200,
      contentType: mimeType(rel),
      body: readFileSync(resolved),
    });
  });
}

async function routeOldStatic(page, baseOrigin, oldFiles) {
  await page.route(`${baseOrigin}/**`, async (route) => {
    const reqUrl = new URL(route.request().url());
    const p = reqUrl.pathname;
    if (p.startsWith('/api/') || p === '/ws') return route.continue();
    const rel = (p === '/' || p === '') ? 'index.html' : p.replace(/^\/+/, '');
    const buf = oldFiles.get(rel);
    if (!buf) return route.continue();
    await route.fulfill({
      status: 200,
      contentType: mimeType(rel),
      body: buf,
    });
  });
}

function expectedBracketedPasteBytes(text) {
  return Buffer.from(`\x1b[200~${text.replace(/\r?\n/g, '\r')}\x1b[201~`, 'utf8');
}

function makeMostlyChinese(targetBytes) {
  const unit = '相容性測試長文字段落，確認分段傳送可完整到達舊伺服器。1234\n';
  const repeats = Math.ceil(targetBytes / Buffer.byteLength(unit, 'utf8'));
  return unit.repeat(repeats);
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

async function waitFileLength(filePath, wantLen, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastLen = -1;
  while (Date.now() < deadline) {
    try {
      const sz = statSync(filePath).size;
      lastLen = sz;
      if (sz >= wantLen) return sz;
    } catch { /* wait */ }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${filePath} to reach ${wantLen} bytes (last=${lastLen})`);
}

function startRawRecorder(sock, tmpdir, name, workDir) {
  const logFile = path.join(workDir, `${name}.bin`);
  const readyFile = path.join(workDir, `${name}.ready`);
  const script = `printf '\\033[?2004h'; stty raw -echo; exec 3>${shellQuote(logFile)}; : > ${shellQuote(readyFile)}; exec cat >&3`;
  tmuxOn(sock, tmpdir, 'new-session', '-d', '-s', name, '-x', '80', '-y', '24', '--', 'bash', '-c', script);
  waitFileExists(readyFile);
  return logFile;
}

function startBash120(sock, tmpdir, name, prefix) {
  tmuxOn(sock, tmpdir, 'new-session', '-d', '-s', name, '-x', '80', '-y', '24', '--', 'bash', '--norc', '--noprofile');
  tmuxOn(sock, tmpdir, 'send-keys', '-t', `=${name}:`, `for i in $(seq -w 1 120); do echo "${prefix}-$i"; done; echo ${prefix}_DONE`, 'Enter');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const out = tmuxOn(sock, tmpdir, 'capture-pane', '-p', '-t', `=${name}:`);
    if (out.includes(`${prefix}_DONE`)) return;
  }
  throw new Error(`session ${name} did not finish printing 120 lines`);
}

function startSgrMouse(sock, tmpdir, name) {
  tmuxOn(sock, tmpdir, 'new-session', '-d', '-s', name, '-x', '80', '-y', '24', '--', 'bash', '--norc', '--noprofile');
  tmuxOn(sock, tmpdir, 'send-keys', '-t', `=${name}:`, "stty -icanon -echo min 1 time 0; printf '\\033[?1000h\\033[?1006hSGR_READY\\n'; cat -v", 'Enter');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const out = tmuxOn(sock, tmpdir, 'capture-pane', '-p', '-t', `=${name}:`);
    if (out.includes('SGR_READY')) return;
  }
  throw new Error(`session ${name} did not start SGR mouse program`);
}

const rowsOf = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#term .xterm-rows > div')].map((r) => r.textContent.replace(/\u00a0/g, ' ').trimEnd()));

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

async function loginAndAttach(page, baseUrl, password, sessionName) {
  await page.goto(`${baseUrl}?session=${encodeURIComponent(sessionName)}`);
  await page.locator('#login:not(.hidden), #app:not(.hidden)').waitFor({ state: 'visible' });
  if (await page.locator('#login').isVisible()) {
    await page.locator('#pw').fill(password);
    await page.locator('#loginBtn').click();
  }
  await expect(page.locator('#app')).toBeVisible();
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
}

async function startOldServer() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'wt-compat-old-'));
  const tmuxTmp = path.join(tmp, 'tmux');
  const config = path.join(tmp, 'config');
  const sock = `wt-compat-${randomBytes(6).toString('hex')}`;
  const password = randomBytes(12).toString('base64url');
  const env = { ...tmuxEnv(tmuxTmp), XDG_CONFIG_HOME: config };
  let proc = null;

  const stop = async () => {
    if (proc && proc.exitCode === null) {
      proc.kill('SIGTERM');
      for (let i = 0; i < 50 && proc.exitCode === null; i++) await sleep(100);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
    proc = null;
    spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(tmuxTmp), stdio: 'ignore' });
    rmSync(tmp, { recursive: true, force: true });
  };

  try {
    execFileSync('mkdir', ['-p', tmuxTmp, config]);
    execFileSync('chmod', ['700', tmp, tmuxTmp, config]);

    const pw = spawnSync(OLD_BIN, ['passwd'], { input: `${password}\n`, env, encoding: 'utf8' });
    if (pw.status !== 0) throw new Error(`old binary passwd failed: ${pw.stderr}`);

    const status = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', maxBuffer: 64 << 20 }));
    const dns = String(status.Self.DNSName).replace(/\.$/, '');
    if (!dns) throw new Error('tailscale status: Self.DNSName is empty');

    const port = await freePort();
    const logPath = path.join(tmp, 'old-server.log');
    const logFd = openSync(logPath, 'w');
    proc = spawn(OLD_BIN, ['serve', '--port', String(port), '--tmux-socket', sock], {
      env,
      stdio: ['ignore', logFd, logFd],
    });

    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      if (proc.exitCode !== null) {
        throw new Error('old server exited early: ' + readFileSync(logPath, 'utf8'));
      }
      up = existsSync(logPath) && /listening on/.test(readFileSync(logPath, 'utf8')) && (await canConnect(dns, port));
      if (!up) await sleep(100);
    }
    if (!up) throw new Error('old server did not start listening in time');

    return {
      tmp,
      tmuxTmp,
      sock,
      password,
      origin: `https://${dns}:${port}`,
      url: `https://${dns}:${port}/`,
      stop,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}

test.describe('Compatibility tests (old <-> new)', () => {
  test.describe.configure({ mode: 'serial' });
  if (!OLD_BIN_OK) console.log(`SKIP compat.spec.mjs: ${SKIP_REASON}`);
  test.skip(!OLD_BIN_OK, SKIP_REASON);

  test('1. New page with old server: attach, type, 300 KB exact, bash history GET, SGR wheel, close by name, rename/reorder notice only', async ({ playwright }) => {
    const oldSrv = await startOldServer();
    let browser = null;
    try {
      const sBash = 'compat-old-bash';
      const sRaw = 'compat-old-raw';
      const sSgr = 'compat-old-sgr';
      const sClose = 'compat-old-close';
      startBash120(oldSrv.sock, oldSrv.tmuxTmp, sBash, 'OLDHIST');
      const rawLog = startRawRecorder(oldSrv.sock, oldSrv.tmuxTmp, sRaw, oldSrv.tmp);
      startSgrMouse(oldSrv.sock, oldSrv.tmuxTmp, sSgr);
      tmuxOn(oldSrv.sock, oldSrv.tmuxTmp, 'new-session', '-d', '-s', sClose);

      browser = await playwright.chromium.launch({ channel: 'chromium' });
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        ignoreHTTPSErrors: false,
        permissions: ['clipboard-write', 'clipboard-read'],
      });
      const page = await context.newPage();
      const bad = watch(page);

      // Route static assets from HEAD web/static; API and WS go directly to the old server.
      await routeNewStatic(page, oldSrv.origin);

      const forbiddenMutations = [];
      const historyReqs = [];
      const deleteReqs = [];
      page.on('request', (req) => {
        const m = req.method();
        const u = req.url();
        if ((m === 'PATCH' || m === 'PUT') && u.includes('/api/sessions')) {
          forbiddenMutations.push(`${m} ${u}`);
        }
        if (u.includes('/history')) historyReqs.push({ method: m, url: u });
        if (m === 'DELETE' && u.includes('/api/sessions/')) deleteReqs.push(u);
      });

      // 1a. Attach & type on bash.
      await loginAndAttach(page, oldSrv.url, oldSrv.password, sBash);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('OLDHIST_DONE'))).toBe(true);
      await page.locator('#term').click();
      await page.keyboard.type('echo NEW_PAGE_OLD_SERVER_OK');
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await rowsOf(page)).some((r) => r === 'NEW_PAGE_OLD_SERVER_OK')).toBe(true);

      // 1b. 「歷史」 in bash -> must use GET (old server has no session id) and show line 1.
      await page.locator('#historyBtn').click();
      await expect(page.locator('#copyView')).toBeVisible();
      await expect(page.locator('#copyText')).toContainText('OLDHIST-001');
      await expect(page.locator('#copyText')).toContainText('OLDHIST-120');
      expect(historyReqs.length).toBeGreaterThanOrEqual(1);
      expect(historyReqs[historyReqs.length - 1].method).toBe('GET');
      await page.locator('#copyDoneBtn').click();
      await expect(page.locator('#copyView')).toBeHidden();

      // 1c. Send a 300 KB text through compose box -> byte-exact at the program despite old server 64 KiB read limit.
      await loginAndAttach(page, oldSrv.url, oldSrv.password, sRaw);
      const payload300k = makeMostlyChinese(300 * 1024);
      await page.locator('#cin').evaluate((el, val) => {
        el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, payload300k);
      await page.locator('#sendBtn').click();
      const wantBytes = expectedBracketedPasteBytes(payload300k);
      await waitFileLength(rawLog, wantBytes.length);
      const gotBytes = readFileSync(rawLog);
      expect(gotBytes.length).toBe(wantBytes.length);
      expect(gotBytes.equals(wantBytes)).toBe(true);

      // 1d. Wheel over SGR mouse program -> wheel reaches program and #copyView stays hidden.
      await loginAndAttach(page, oldSrv.url, oldSrv.password, sSgr);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('SGR_READY'))).toBe(true);
      const tBox = await page.locator('#term').boundingBox();
      await page.mouse.move(Math.round(tBox.x + tBox.width / 2), Math.round(tBox.y + tBox.height / 2));
      await page.mouse.wheel(0, -120);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('^[[<64;'))).toBe(true);
      await expect(page.locator('#copyView')).toBeHidden();

      // 1e. Rename & reorder -> show 「服務版本較舊，請重新整理網頁」 and send zero PATCH/PUT.
      await openDrawer(page);
      await page.locator('#sessList .sess', { hasText: sBash }).getByRole('button', { name: '改名' }).click();
      await expect(page.locator('#notice')).toHaveText('服務版本較舊，請重新整理網頁');
      await expect(page.locator('#renameModal')).toBeHidden();

      await page.evaluate(() => {
        for (const id of ['notice', 'drawerNotice']) {
          const el = document.getElementById(id);
          if (el) { el.textContent = ''; el.classList.add('hidden'); }
        }
      });
      const firstHandle = page.locator('#sessList .sess').first().locator('.handle');
      const lastRow = page.locator('#sessList .sess').last();
      const hBox = await firstHandle.boundingBox();
      const lBox = await lastRow.boundingBox();
      await page.mouse.move(Math.round(hBox.x + hBox.width / 2), Math.round(hBox.y + hBox.height / 2));
      await page.mouse.down();
      await page.mouse.move(Math.round(hBox.x + hBox.width / 2), Math.round(lBox.y + lBox.height + 10), { steps: 5 });
      await page.mouse.up();
      await expect(page.locator('#notice')).toHaveText('服務版本較舊，請重新整理網頁');
      expect(forbiddenMutations).toEqual([]);

      // 1f. Close a session by name (no ?id=).
      await page.locator('#sessList .sess', { hasText: sClose }).getByRole('button', { name: '關閉' }).click();
      await expect(page.locator('#closeModal')).toBeVisible();
      await page.locator('#closeOk').click();
      await expect.poll(() => listSessions(oldSrv.sock, oldSrv.tmuxTmp)).not.toContain(sClose);
      expect(deleteReqs.some((u) => u.includes(`/api/sessions/${sClose}`) && !u.includes('id='))).toBe(true);

      expect(bad).toEqual([]);
      await context.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      await oldSrv.stop();
    }
  });

  test('2. Old page (029daf0) with new server: attach, type, SGR wheel, history GET, create/close, scrollback & session WS messages harmless', async ({ playwright }) => {
    const oldFiles = loadOldStaticFiles();
    const sBash = 'compat-new-bash';
    const sBashRenamed = 'compat-new-ren';
    const sSgr = 'compat-new-sgr';
    const sCreated = 'compat-new-add';
    const cleanup = () => {
      for (const s of [sBash, sBashRenamed, sSgr, sCreated]) {
        killSessionSafe(NEW_SOCK(), NEW_TMUX_TMPDIR(), s);
      }
    };
    cleanup();

    let browser = null;
    try {
      startBash120(NEW_SOCK(), NEW_TMUX_TMPDIR(), sBash, 'NEWHIST');
      startSgrMouse(NEW_SOCK(), NEW_TMUX_TMPDIR(), sSgr);

      browser = await playwright.chromium.launch({ channel: 'chromium' });
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        ignoreHTTPSErrors: false,
      });
      const page = await context.newPage();
      const bad = watch(page);

      const newOrigin = new URL(NEW_URL()).origin;
      await routeOldStatic(page, newOrigin, oldFiles);

      const historyReqs = [];
      const wsTextMsgs = [];
      page.on('request', (req) => {
        if (req.url().includes('/history')) historyReqs.push({ method: req.method(), url: req.url() });
      });
      page.on('websocket', (ws) => {
        if (!ws.url().includes('/ws')) return;
        ws.on('framereceived', ({ payload }) => {
          if (typeof payload === 'string') wsTextMsgs.push(payload);
        });
      });

      // 2a. Attach & type on bash with old page.
      await loginAndAttach(page, NEW_URL(), NEW_PASSWORD(), sBash);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('NEWHIST_DONE'))).toBe(true);
      await page.locator('#term').click();
      await page.keyboard.type('echo OLD_PAGE_NEW_SERVER_OK');
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await rowsOf(page)).some((r) => r === 'OLD_PAGE_NEW_SERVER_OK')).toBe(true);

      // 2b. 「歷史」 by GET works and shows line 1.
      await page.locator('#historyBtn').click();
      await expect(page.locator('#copyView')).toBeVisible();
      await expect(page.locator('#copyText')).toContainText('NEWHIST-001');
      await expect(page.locator('#copyText')).toContainText('NEWHIST-120');
      expect(historyReqs.length).toBeGreaterThanOrEqual(1);
      expect(historyReqs[historyReqs.length - 1].method).toBe('GET');
      await page.locator('#copyDoneBtn').click();
      await expect(page.locator('#copyView')).toBeHidden();

      // 2c. Trigger {"t":"scrollback"} from new server -> old page ignores it without harm and typing still works.
      const tBox = await page.locator('#term').boundingBox();
      await page.mouse.move(Math.round(tBox.x + tBox.width / 2), Math.round(tBox.y + tBox.height / 2));
      await page.mouse.wheel(0, -120);
      await expect.poll(() => wsTextMsgs.some((m) => {
        try { return JSON.parse(m).t === 'scrollback'; } catch { return false; }
      })).toBe(true);
      await page.locator('#term').click();
      await page.keyboard.type('echo AFTER_SCROLLBACK_HARMLESS');
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await rowsOf(page)).some((r) => r === 'AFTER_SCROLLBACK_HARMLESS')).toBe(true);

      // 2d. Trigger {"t":"session","name":...} from new server (via authenticated PATCH) -> old page ignores it without harm.
      const patchStatus = await page.evaluate(async ({ oldName, newName }) => {
        const list = await (await fetch('/api/sessions')).json();
        const cur = list.find((s) => s.name === oldName);
        if (!cur || !cur.id) return -1;
        const res = await fetch(`/api/sessions/${encodeURIComponent(oldName)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: cur.id, name: newName }),
        });
        return res.status;
      }, { oldName: sBash, newName: sBashRenamed });
      expect(patchStatus).toBe(200);
      await expect.poll(() => wsTextMsgs.some((m) => {
        try { const o = JSON.parse(m); return o.t === 'session' && o.name === sBashRenamed; } catch { return false; }
      })).toBe(true);
      await page.locator('#term').click();
      await page.keyboard.type('echo AFTER_SESSION_HARMLESS');
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await rowsOf(page)).some((r) => r === 'AFTER_SESSION_HARMLESS')).toBe(true);

      // 2e. Wheel over SGR mouse program -> reaches program.
      await loginAndAttach(page, NEW_URL(), NEW_PASSWORD(), sSgr);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('SGR_READY'))).toBe(true);
      const sBox = await page.locator('#term').boundingBox();
      await page.mouse.move(Math.round(sBox.x + sBox.width / 2), Math.round(sBox.y + sBox.height / 2));
      await page.mouse.wheel(0, -120);
      await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('^[[<64;'))).toBe(true);

      // 2f. Create and close a session using the old page UI.
      await openDrawer(page);
      await page.locator('#newBtn').click();
      await expect(page.locator('#newModal')).toBeVisible();
      await page.locator('#newName').fill(sCreated);
      await page.locator('#newOk').click();
      await expect(page.locator('#newModal')).toBeHidden();
      await expect(page.locator('#sessName')).toHaveText(sCreated);
      await expect.poll(() => listSessions(NEW_SOCK(), NEW_TMUX_TMPDIR())).toContain(sCreated);

      await openDrawer(page);
      await page.locator('#sessList .sess', { hasText: sCreated }).getByRole('button', { name: '關閉' }).click();
      await expect(page.locator('#closeModal')).toBeVisible();
      await page.locator('#closeOk').click();
      await expect.poll(() => listSessions(NEW_SOCK(), NEW_TMUX_TMPDIR())).not.toContain(sCreated);

      expect(bad).toEqual([]);
      await context.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      cleanup();
    }
  });
});
