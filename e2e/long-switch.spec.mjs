// A long send must arrive complete although the page switches sessions while it
// is still on its way, and the page must say when it may not have.
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startSlowTcpProxy } from './slow-proxy.mjs';

const URL_ = () => process.env.WT_E2E_URL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lostText = (name) => `送到「${name}」的長文字可能沒有送完`;
const WAIT_TEXT = '上一段長文字還在送，送完會自動連上';

function tmux(...args) {
  const env = { ...process.env, TMUX_TMPDIR: process.env.WT_E2E_TMUX_TMPDIR };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return execFileSync('tmux', ['-L', process.env.WT_E2E_TMUX_SOCKET, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const clientCount = (name) => tmux('list-clients', '-t', `=${name}`, '-F', '#{client_pid}').split('\n').filter(Boolean).length;

let tmpDir = null;
const sessions = [];

// A pane that stores every byte it receives, with bracketed paste on.
async function recorder(name) {
  sessions.push(name);
  const file = path.join(tmpDir, `${name}.bin`);
  tmux('new-session', '-d', '-s', name, '-x', '80', '-y', '24', '--', 'bash', '-c',
    `printf '\\033[?2004h'; stty raw -echo; exec 3>'${file}'; : >'${file}.ready'; exec cat >&3`);
  await expect.poll(() => { try { return !!statSync(`${file}.ready`); } catch { return false; } }).toBe(true);
  return { name, read: () => readFileSync(file), size: () => statSync(file).size };
}

function makeText(bytes) {
  const unit = '繁體中文長文字測試段落，確認切換時結尾沒有少掉。1234\n';
  return unit.repeat(Math.ceil(bytes / Buffer.byteLength(unit)));
}
const pasted = (text) => Buffer.from(`\x1b[200~${text.replace(/\n/g, '\r')}\x1b[201~`);

async function arrives(rec, want, timeout = 45_000) {
  await expect.poll(() => rec.size(), { timeout, message: `bytes received by ${rec.name}` }).toBeGreaterThanOrEqual(want.length);
  const got = rec.read();
  expect(got.length).toBe(want.length);
  expect(got.equals(want)).toBe(true);
}

async function open(browser, name, bad) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-write'] });
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`CSPVIOLATION ${e.violatedDirective}`));
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => bad.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && /CSPVIOLATION/.test(m.text())) bad.push(m.text()); });
  await page.goto(`${URL_()}?session=${name}`);
  await page.locator('#pw').fill(process.env.WT_E2E_PASSWORD);
  await page.locator('#loginBtn').click();
  await connected(page, name);
  return { context, page };
}

async function connected(page, name) {
  await expect(page.locator('#sessName')).toHaveText(name);
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/, { timeout: 45_000 });
}

const row = (page, name) => page.locator('#sessList .sess .meta', { hasText: name });

async function switchTo(page, name) {
  await page.locator('#menuBtn').click();
  await row(page, name).click();
}

// Lists the sessions in the drawer, so that send() can switch with exact timing.
async function prepare(page, name) {
  await page.locator('#menuBtn').click();
  await expect(row(page, name)).toBeVisible();
  await page.locator('#scrim').click({ position: { x: 1200, y: 400 } });
}

// 「送出」, and optionally a switch a given time later, both inside the page.
async function send(page, text, then = null) {
  await page.evaluate(async ([value, next]) => {
    document.getElementById('cin').value = value;
    document.getElementById('sendBtn').click();
    if (!next) return;
    await new Promise((r) => setTimeout(r, next[1]));
    [...document.querySelectorAll('#sessList .sess .meta')].find((m) => m.textContent.startsWith(next[0])).click();
  }, [text, then]);
}

// Whether leaving the page now would make the browser warn.
const warnsOnLeave = (page) => page.evaluate(() => {
  const e = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
});

test.describe.configure({ mode: 'serial' });

test.beforeAll(() => { tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wt-e2e-switch-')); });

test.afterAll(() => {
  for (const s of sessions) {
    try { tmux('kill-session', '-t', `=${s}`); } catch { /* already gone */ }
  }
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

test('600 KB and 1 MB arrive complete when the session is switched 30 ms or 150 ms after sending', async ({ playwright }) => {
  const browser = await playwright.chromium.launch({ channel: 'chromium' });
  const bad = [];
  try {
    for (const [kb, wait] of [[600, 30], [600, 150], [1000, 30], [1000, 150]]) {
      await test.step(`${kb} KB, switch after ${wait} ms`, async () => {
        const a = await recorder(`ls-fast-a-${kb}-${wait}`);
        const b = await recorder(`ls-fast-b-${kb}-${wait}`);
        const { context, page } = await open(browser, a.name, bad);
        await prepare(page, b.name);
        const text = makeText(kb * 1000);
        await send(page, text, [b.name, wait]);
        await connected(page, b.name);
        await arrives(a, pasted(text), 20_000);
        await expect.poll(() => clientCount(a.name), { message: 'old connection closed' }).toBe(0);
        expect(b.size()).toBe(0);
        await expect(page.locator('#notice')).toBeHidden();
        await context.close();
      });
    }
    expect(bad).toEqual([]);
  } finally {
    await browser.close();
  }
});

test.describe('over a 100 KB/s link', () => {
  let proxy = null;
  let browser = null;

  test.beforeAll(async ({ playwright }) => {
    const url = new URL(URL_());
    proxy = await startSlowTcpProxy({ targetHost: url.hostname, port: Number(url.port), pongDelayMs: 100 });
    browser = await playwright.chromium.launch({
      channel: 'chromium',
      args: [`--host-resolver-rules=MAP ${url.hostname} 127.0.0.1`],
    });
  });

  test.afterAll(async () => {
    if (browser) await browser.close().catch(() => {});
    if (proxy) await proxy.close();
  });

  test('1 MB arrives complete, the other session works meanwhile, leaving warns until it is done', async () => {
    const bad = [];
    const a = await recorder('ls-slow-a');
    const b = await recorder('ls-slow-b');
    const { context, page } = await open(browser, a.name, bad);
    await prepare(page, b.name);
    expect(await warnsOnLeave(page)).toBe(false);

    const text = makeText(1 << 20);
    const want = pasted(text);
    await send(page, text);
    expect(await warnsOnLeave(page)).toBe(true); // still the active connection
    await sleep(1000);
    await switchTo(page, b.name);
    await connected(page, b.name);
    expect(await warnsOnLeave(page)).toBe(true); // now the background connection
    await page.locator('#term').click();
    await page.keyboard.type('typed-meanwhile');
    await expect.poll(() => b.size() && b.read().toString()).toBe('typed-meanwhile');
    expect(a.size()).toBeLessThan(want.length);
    expect(clientCount(a.name)).toBe(1);

    await arrives(a, want);
    await expect.poll(() => clientCount(a.name), { message: 'background connection closed' }).toBe(0);
    await expect.poll(() => warnsOnLeave(page)).toBe(false);
    await expect(page.locator('#notice')).toBeHidden();
    expect(b.read().toString()).toBe('typed-meanwhile');
    expect(bad).toEqual([]);
    await context.close();
  });

  test('switching back waits for the old connection, then typing follows the long text', async () => {
    const bad = [];
    const a = await recorder('ls-back-a');
    const b = await recorder('ls-back-b');
    const { context, page } = await open(browser, a.name, bad);
    await prepare(page, b.name);
    const text = makeText(500_000);
    await send(page, text, [b.name, 500]);
    await connected(page, b.name);
    await switchTo(page, a.name);

    await expect(page.locator('#notice')).toHaveText(WAIT_TEXT);
    await expect(page.locator('#dot')).toHaveClass(/warn/);
    await sleep(500);
    expect(clientCount(a.name)).toBe(1); // only the old one
    expect(a.size()).toBeLessThan(pasted(text).length);

    await connected(page, a.name);
    await expect(page.locator('#notice')).toBeHidden({ timeout: 1000 });
    await page.locator('#term').click();
    await page.keyboard.type('AFTER');
    await arrives(a, Buffer.concat([pasted(text), Buffer.from('AFTER')]));
    expect(b.size()).toBe(0);
    expect(bad).toEqual([]);
    await context.close();
  });

  test('a link cut during a long send says which session may have lost text; logout closes at once', async () => {
    const bad = [];
    const a = await recorder('ls-cut-a');
    const b = await recorder('ls-cut-b');
    const { context, page } = await open(browser, a.name, bad);
    await prepare(page, b.name);
    const text = makeText(1 << 20);
    const notice = page.locator('#notice');

    await test.step('cut during the background send', async () => {
      await send(page, text, [b.name, 500]);
      await connected(page, b.name);
      proxy.cut();
      await expect(notice).toHaveText(lostText(a.name));
      await switchTo(page, a.name);
      await connected(page, a.name);
      await expect(notice).toHaveText(lostText(a.name)); // switching keeps it
    });

    await test.step('cut the active connection during the send', async () => {
      await switchTo(page, b.name);
      await connected(page, b.name);
      await send(page, text);
      await sleep(500);
      proxy.cut();
      await expect(notice).toHaveText(lostText(b.name));
      await expect(page.locator('#dot')).toHaveClass(/warn|err/);
      await connected(page, b.name); // automatic reconnect
      await expect(notice).toHaveText(lostText(b.name));
    });

    await test.step('logout during a background send closes it', async () => {
      await prepare(page, a.name); // list again: now b is the current row
      const before = b.size();
      await send(page, text, [a.name, 500]);
      await connected(page, a.name);
      expect(clientCount(b.name)).toBe(1);
      await page.locator('#menuBtn').click();
      await page.locator('#logoutBtn').click();
      await expect(page.locator('#login')).toBeVisible();
      expect(await warnsOnLeave(page)).toBe(false); // the page gave it up at once
      // The server ends it at the next ping, then waits for the close reply.
      await expect.poll(() => clientCount(b.name), { timeout: 12_000 }).toBe(0);
      expect(b.size()).toBeLessThan(before + pasted(text).length);
    });

    expect(bad).toEqual([]);
    await context.close();
  });
});
