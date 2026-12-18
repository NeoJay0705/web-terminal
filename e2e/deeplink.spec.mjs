// Deep link (?session=<name>) e2e tests against the real server binary + isolated tmux.
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';

const URL_ = () => process.env.WT_E2E_URL;
const PASSWORD = () => process.env.WT_E2E_PASSWORD;
const SOCK = () => process.env.WT_E2E_TMUX_SOCKET;

function tmux(...args) {
  const env = { ...process.env, TMUX_TMPDIR: process.env.WT_E2E_TMUX_TMPDIR };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return execFileSync('tmux', ['-L', SOCK(), ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function watch(page) {
  const bad = [];
  page.on('pageerror', (e) => bad.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (/Failed to load resource: the server responded with a status of (401|429)/.test(t)) return;
    bad.push(`console.error: ${t}`);
  });
  return bad;
}

const CSP_HOOK = () => {
  document.addEventListener('securitypolicyviolation', (e) => {
    console.error(`CSPVIOLATION ${e.violatedDirective} ${e.blockedURI}`);
  });
};

async function login(page, password) {
  await page.locator('#pw').fill(password);
  await page.locator('#loginBtn').click();
}

const SESS_A = 'dl-a';
const SESS_B = 'dl-b';

test.describe.configure({ mode: 'serial' });

test.beforeAll(() => {
  try { tmux('kill-server'); } catch { /* none running */ }
  tmux('new-session', '-d', '-s', SESS_A);
  tmux('new-session', '-d', '-s', SESS_B);
});

test.afterAll(() => {
  try { tmux('kill-server'); } catch { /* none running */ }
});

test('a. deep link ?session=B overrides LAST_KEY and strips session param', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await page.goto(URL_());
  await expect(page.locator('#login')).toBeVisible();
  await login(page, PASSWORD());
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#drawer')).toBeVisible();

  await page.locator('#sessList .sess', { hasText: SESS_A }).click();
  await expect(page.locator('#sessName')).toHaveText(SESS_A);
  await expect(page.locator('#dot')).toBeVisible();
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
  expect(await page.evaluate(() => localStorage.getItem('wt.lastSession'))).toBe(SESS_A);

  await page.goto(`${URL_()}?session=${SESS_B}`);
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#sessName')).toHaveText(SESS_B);
  await expect(page.locator('#dot')).toBeVisible();
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
  expect(page.url()).not.toContain('session=');

  expect(bad, 'no console errors / CSP violations').toEqual([]);
  await context.close();
});

test('b. deep link ?session=does-not-exist leaves nothing attached, opens drawer, shows notice', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await page.goto(URL_());
  await login(page, PASSWORD());
  await expect(page.locator('#drawer')).toBeVisible();
  await page.locator('#sessList .sess', { hasText: SESS_A }).click();
  await expect(page.locator('#sessName')).toHaveText(SESS_A);
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);

  await page.goto(`${URL_()}?session=does-not-exist`);
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#empty')).toBeVisible();
  await expect(page.locator('#dot')).toBeHidden();
  await expect(page.locator('#sessName')).toHaveText('（未選擇 session）');
  await expect(page.locator('#drawer')).toBeVisible();
  await expect(page.locator('#notice')).toBeVisible();
  await expect(page.locator('#notice')).toContainText('does-not-exist');
  expect(page.url()).not.toContain('session=');

  expect(bad, 'no console errors / CSP violations').toEqual([]);
  await context.close();
});

test('c. fresh unauthenticated context with ?session=B attaches B after login', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await page.goto(`${URL_()}?session=${SESS_B}`);
  await expect(page.locator('#login')).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();
  expect(page.url()).not.toContain('session=');

  await login(page, PASSWORD());
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#sessName')).toHaveText(SESS_B);
  await expect(page.locator('#dot')).toBeVisible();
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
  await expect(page.locator('#drawer')).toBeHidden();

  expect(bad, 'no console errors / CSP violations').toEqual([]);
  await context.close();
});
