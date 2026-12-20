// VV15: long voice recording with pause-based segmentation and background transcription
// against the real server binary + real Chromium + fake agy + gapped fake microphone.
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const URL_ = () => process.env.WT_E2E_URL;
const PASSWORD = () => process.env.WT_E2E_PASSWORD;
const SOCK = () => process.env.WT_E2E_TMUX_SOCKET;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VOICE_URL_RE = /\/api\/voice\/transcribe(\?|$)/;

function tmux(...args) {
  const env = { ...process.env, TMUX_TMPDIR: process.env.WT_E2E_TMUX_TMPDIR };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return execFileSync('tmux', ['-L', SOCK(), ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const cursorRow = (page) => page.evaluate(() => {
  const c = document.querySelector('#term .xterm-rows .xterm-cursor');
  return c && c.parentElement ? c.parentElement.textContent.replace(/\u00a0/g, ' ').trimEnd() : '';
});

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

async function attachNewSession(page, name) {
  if (await page.locator('#empty').isVisible()) {
    await page.locator('#emptyNew').click();
  } else {
    await page.locator('#menuBtn').click();
    await expect(page.locator('#drawer')).toBeVisible();
    await page.locator('#newBtn').click();
  }
  await expect(page.locator('#newModal')).toBeVisible();
  await page.locator('#newName').fill(name);
  await page.locator('#newOk').click();
  await expect(page.locator('#sessName')).toHaveText(name);
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
  await expect.poll(async () => (await cursorRow(page)).trim() !== '', { message: 'shell prompt visible' }).toBe(true);
}

const fakeEvents = () => readFileSync(process.env.WT_E2E_FAKE_AGY_EVENTS, 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));

let micBrowser = null;
test.afterAll(async () => {
  if (micBrowser) await micBrowser.close().catch(() => {});
  try { tmux('kill-session', '-t', '=e2evl'); } catch { /* already gone */ }
});

test('VV15 desktop: long recording segments at ~60 s pause, transcribes in background, allows new recording while pending', async ({ playwright }) => {
  test.setTimeout(240_000);

  micBrowser = await playwright.chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${process.env.WT_E2E_FAKE_MIC_GAPPED_WAV}`,
    ],
  });
  const context = await micBrowser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone'] });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  const micBtn = page.locator('#micBtn');
  const cin = page.locator('#cin');
  const voiceStatus = page.locator('#voiceStatus');

  const promptsBefore = fakeEvents().filter((e) => e.ev === 'prompt').length;
  let startedAt = 0;
  let firstPostP = null;

  await test.step('a. attach a session, click 🎤, assert 錄音中', async () => {
    await page.goto(URL_());
    if (await page.locator('#login').isVisible()) {
      await login(page, PASSWORD());
    }
    await expect(page.locator('#app')).toBeVisible();
    await expect(page.locator('#pq')).toHaveText('PQ-TLS');
    await page.evaluate(() => { try { localStorage.removeItem('wt.voice.sens'); } catch { /* ignore */ } });
    await attachNewSession(page, 'e2evl');
    await expect(micBtn).toBeVisible();
    await cin.fill('');

    firstPostP = page.waitForRequest(
      (r) => r.method() === 'POST' && VOICE_URL_RE.test(r.url()),
      { timeout: 90_000 },
    );
    startedAt = Date.now();
    await micBtn.click();
    await expect(voiceStatus).toContainText('錄音中');
    await expect(micBtn).toHaveText('■');
  });

  await test.step('b. first segment cuts at ~58-75 s while recording continues and transcript lands in #cin', async () => {
    await firstPostP;
    const elapsedSec = (Date.now() - startedAt) / 1000;
    expect(elapsedSec, 'first POST elapsed seconds').toBeGreaterThanOrEqual(58);
    expect(elapsedSec, 'first POST elapsed seconds').toBeLessThanOrEqual(75);
    await expect(voiceStatus).toContainText('錄音中');
    await expect(micBtn).toHaveText('■');

    // First segment transcript arrives in #cin while recording is still active.
    await expect(cin).toHaveValue('git status', { timeout: 15_000 });
    await expect(voiceStatus).toContainText('錄音中');
    await expect(micBtn).toHaveText('■');
  });

  await test.step('c. hold 2nd POST ~3 s; stop -> new recording starts while 2nd POST is held -> stop -> 3rd POST', async () => {
    // Ensure segment 2 has > 1 s of speech before stopping.
    await sleep(1500);

    let heldCount = 0;
    let secondPostHeldResolve;
    const secondPostHeld = new Promise((r) => { secondPostHeldResolve = r; });
    let secondPostReleased = false;
    await page.route(VOICE_URL_RE, async (route) => {
      if (route.request().method() === 'POST' && heldCount === 0) {
        heldCount++;
        secondPostHeldResolve();
        await sleep(3000);
        secondPostReleased = true;
      }
      await route.continue();
    });

    const secondPostP = page.waitForRequest(
      (r) => r.method() === 'POST' && VOICE_URL_RE.test(r.url()),
      { timeout: 15_000 },
    );
    await micBtn.click(); // stop recording #1 -> 2nd POST
    await secondPostP;
    await secondPostHeld;
    expect(secondPostReleased, '2nd POST still held before starting new recording').toBe(false);
    await expect(micBtn).toBeEnabled();
    await expect(micBtn).toHaveText('🎤');
    await expect(voiceStatus).toContainText('辨識中');

    // Start new recording immediately while 2nd POST is still held.
    await micBtn.click();
    await expect(micBtn).toHaveText('■');
    await expect(voiceStatus).toContainText('錄音中');
    await expect(voiceStatus).toContainText('背景辨識中 1 段');
    expect(secondPostReleased, '2nd POST still held when new recording started').toBe(false);

    // Record ~2 s then stop -> queues 3rd POST (sent once 2nd completes).
    await sleep(2000);
    const thirdPostP = page.waitForRequest(
      (r) => r.method() === 'POST' && VOICE_URL_RE.test(r.url()),
      { timeout: 20_000 },
    );
    await micBtn.click(); // stop recording #2
    await thirdPostP;
    expect(secondPostReleased, '3rd POST waits for 2nd POST to finish').toBe(true);
    await page.unroute(VOICE_URL_RE);
  });

  await test.step('d. #cin has 3 space-joined transcripts, fake agy saw 3 prompts, no errors', async () => {
    await expect(cin).toHaveValue('git status git status git status', { timeout: 20_000 });
    await expect(voiceStatus).toBeHidden({ timeout: 15_000 });
    await expect(voiceStatus).not.toContainText('辨識失敗');
    await expect.poll(
      () => fakeEvents().filter((e) => e.ev === 'prompt').length - promptsBefore,
      { message: 'fake agy received 3 prompts' },
    ).toBe(3);
  });

  try { tmux('kill-session', '-t', '=e2evl'); } catch { /* ignore */ }
  expect(bad, 'no console errors / CSP violations').toEqual([]);
  await context.close();
});
