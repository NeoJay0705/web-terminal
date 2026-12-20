// V9 + V9b + VV5: real server binary + real Chromium (design §5.2, §8.3; voice design §5 VV5).
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const URL_ = () => process.env.WT_E2E_URL;
const PASSWORD = () => process.env.WT_E2E_PASSWORD;
const SOCK = () => process.env.WT_E2E_TMUX_SOCKET;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// tmux on OUR test socket only, with the private TMUX_TMPDIR.
function tmux(...args) {
  const env = { ...process.env, TMUX_TMPDIR: process.env.WT_E2E_TMUX_TMPDIR };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return execFileSync('tmux', ['-L', SOCK(), ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function tmuxSessions() {
  try {
    return tmux('list-sessions', '-F', '#{session_name}').split('\n').filter(Boolean);
  } catch {
    return []; // no server running
  }
}

// Text of the xterm DOM rows (one entry per terminal row).
const rowsOf = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#term .xterm-rows > div')].map((r) => r.textContent.replace(/\u00a0/g, ' ').trimEnd()));
// Text of the row holding the cursor (the shell input line; the tmux status bar is not it).
const cursorRow = (page) => page.evaluate(() => {
  const c = document.querySelector('#term .xterm-rows .xterm-cursor');
  return c && c.parentElement ? c.parentElement.textContent.replace(/\u00a0/g, ' ').trimEnd() : '';
});
const expectRow = (page, text) => expect.poll(async () => (await rowsOf(page)).includes(text), { message: `terminal row ${JSON.stringify(text)}` }).toBe(true);
// Rows appearing strictly after the last occurrence of a marker row.
const rowsAfter = async (page, marker) => {
  const r = await rowsOf(page);
  const i = r.lastIndexOf(marker);
  return i >= 0 ? r.slice(i + 1) : [];
};

async function termCenter(page) {
  const box = await page.locator('#term').boundingBox();
  expect(box, '#term bounding box').not.toBeNull();
  return { box, x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
}

async function touchSwipe(cdp, x, y0, y1, steps = 8) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y: y0, id: 1 }],
  });
  for (let i = 1; i <= steps; i++) {
    const y = Math.round(y0 + ((y1 - y0) * i) / steps);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y, id: 1 }],
    });
    await sleep(15);
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

async function touchTap(cdp, x, y) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y, id: 1 }],
  });
  await sleep(20);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

// `allowed` lists extra console-error patterns that a step injects on purpose (e.g. the mocked 502).
function watch(page, allowed = []) {
  const bad = [];
  page.on('pageerror', (e) => bad.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (/Failed to load resource: the server responded with a status of (401|429)/.test(t)) return; // expected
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

async function login(page, password) {
  await page.locator('#pw').fill(password);
  await page.locator('#loginBtn').click();
}

async function createSession(page, name) {
  await page.locator('#emptyNew').click();
  await expect(page.locator('#newModal')).toBeVisible();
  await page.locator('#newName').fill(name);
  await page.locator('#newOk').click();
  await expect(page.locator('#sessName')).toHaveText(name);
  // connected: status dot no longer in warn/err state, and the shell printed a prompt
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
  // the shell printed its prompt (cursor row non-empty; the tmux status bar does not count)
  await expect.poll(async () => (await cursorRow(page)).trim() !== '', { message: 'shell prompt visible' }).toBe(true);
  expect(tmuxSessions()).toContain(name);
}

test.describe.configure({ mode: 'serial' });

let micBrowser = null;
test.afterAll(async () => {
  if (micBrowser) await micBrowser.close().catch(() => {});
  // belt and braces; global teardown also kills the server.
  try { tmux('kill-server'); } catch { /* none running */ }
});

const readLines = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean);
const fakeEvents = () => readLines(process.env.WT_E2E_FAKE_AGY_EVENTS).map((l) => JSON.parse(l));
const fakeCleaned = () => readLines(process.env.WT_E2E_FAKE_AGY_CLEAN_LOG);

test('V9 + V9b + VV5 desktop: a-i, k, D-wheel, D-shell-no-junk, D-shift-enter, V5a-e', async ({ playwright }) => {
  // Chrome fake microphone: auto-grant the prompt, capture from a generated WAV (see global-setup.mjs).
  micBrowser = await playwright.chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${process.env.WT_E2E_FAKE_MIC_WAV}`,
    ],
  });
  const context = await micBrowser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone'] });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  // V5c injects exactly one 502 on purpose; Chrome logs it as a console error.
  const bad = watch(page, [/Failed to load resource: the server responded with a status of 502/]);

  await test.step('a. login view; wrong password -> remaining attempts; correct -> main view', async () => {
    await page.goto(URL_());
    await expect(page.locator('#login')).toBeVisible();
    await expect(page.locator('#app')).toBeHidden();
    await login(page, `${PASSWORD()}-wrong`);
    await expect(page.locator('#loginErr')).toContainText('剩餘 4 次');
    await login(page, PASSWORD());
    await expect(page.locator('#app')).toBeVisible();
    await expect(page.locator('#login')).toBeHidden();
  });

  await test.step('b. badge is exactly PQ-TLS', async () => {
    await expect(page.locator('#pq')).toHaveText('PQ-TLS');
  });

  await test.step('c. empty state; create session via UI -> terminal attaches', async () => {
    await expect(page.locator('#empty')).toBeVisible();
    await expect(page.locator('#emptyMsg')).toHaveText('目前沒有 session');
    await expect(page.locator('#keys')).toBeHidden(); // key bar is touch-only
    await createSession(page, 'e2e1');
    await expect(page.locator('#empty')).toBeHidden();
  });

  await test.step('TH. theme toggle: default dark; light applies to CSS, meta, xterm; persists across reload; back to dark', async () => {
    const html = page.locator('html');
    const btn = page.locator('#themeBtn');
    const metaColor = () => page.locator('meta[name="theme-color"]').getAttribute('content');
    const lsTheme = () => page.evaluate(() => localStorage.getItem('wt.theme'));
    const bodyBg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    // xterm 6 paints theme.background as an inline style on `.xterm-scrollable-element` (the wrapper of
    // the viewport + screen); that is the element that follows term.options.theme.
    const xtermBg = () => page.evaluate(() => {
      const el = document.querySelector('#term .xterm .xterm-scrollable-element');
      return el ? getComputedStyle(el).backgroundColor : null;
    });
    const reattached = async () => {
      await expect(page.locator('#app')).toBeVisible();
      await expect(page.locator('#sessName')).toHaveText('e2e1');
      await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
    };

    // default: dark
    await expect(html).toHaveAttribute('data-theme', 'dark');
    await expect(btn).toHaveText('☀');
    await expect(btn).toHaveAttribute('aria-label', '切換為淺色');
    expect(await bodyBg()).toBe('rgb(30, 30, 30)');
    expect(await xtermBg()).toBe('rgb(30, 30, 30)');
    expect(await metaColor()).toBe('#1e1e1e');

    // -> light
    await btn.click();
    await expect(html).toHaveAttribute('data-theme', 'light');
    expect(await bodyBg()).toBe('rgb(255, 255, 255)');
    await expect.poll(xtermBg, { message: 'xterm screen background is white' }).toBe('rgb(255, 255, 255)');
    expect(await lsTheme()).toBe('light');
    expect(await metaColor()).toBe('#f3f3f3');
    await expect(btn).toHaveText('☾');
    await expect(btn).toHaveAttribute('aria-label', '切換為深色');
    await expect(btn).toHaveAttribute('title', '切換為深色');

    // reload -> still light (re-login if the login view shows)
    await page.reload();
    if (await page.locator('#login').isVisible()) await login(page, PASSWORD());
    await reattached();
    await expect(html).toHaveAttribute('data-theme', 'light');
    await expect(btn).toHaveText('☾');
    expect(await metaColor()).toBe('#f3f3f3');
    await expect.poll(xtermBg, { message: 'xterm background still white after reload' }).toBe('rgb(255, 255, 255)');

    // -> dark again
    await btn.click();
    await expect(html).toHaveAttribute('data-theme', 'dark');
    await expect(btn).toHaveText('☀');
    expect(await lsTheme()).toBe('dark');
    expect(await metaColor()).toBe('#1e1e1e');
    expect(await bodyBg()).toBe('rgb(30, 30, 30)');
    await expect.poll(xtermBg).toBe('rgb(30, 30, 30)');
  });

  await test.step('d. echo 測試 -> output line 測試', async () => {
    await page.locator('#term').click();
    await page.keyboard.type('echo 測試');
    await page.keyboard.press('Enter');
    await expectRow(page, '測試');
  });

  await test.step('e. Tab completion: ech<Tab> -> echo', async () => {
    await page.keyboard.type('ech');
    await expect.poll(async () => (await cursorRow(page)).endsWith('ech')).toBe(true);
    await page.keyboard.press('Tab');
    await expect.poll(async () => (await cursorRow(page)).trimEnd().endsWith('echo'), { message: 'cursor row ends with echo' }).toBe(true);
    await page.keyboard.press('Control+u'); // clear the line
  });

  await test.step('f. Enter inside double quotes continues the line', async () => {
    await page.keyboard.type('echo "a');
    await page.keyboard.press('Enter');
    await page.keyboard.type('b"');
    await page.keyboard.press('Enter');
    await expect.poll(async () => {
      const r = await rowsOf(page);
      const i = r.indexOf('a');
      return i >= 0 && r[i + 1] === 'b';
    }, { message: 'rows "a" then "b"' }).toBe(true);
  });

  await test.step('g. history view contains 測試 and earlier lines; close', async () => {
    await page.locator('#historyBtn').click();
    await expect(page.locator('#copyView')).toBeVisible();
    await expect(page.locator('#copyText')).toContainText('測試');
    await expect(page.locator('#copyText')).toContainText('echo 測試');
    await page.locator('#copyDoneBtn').click();
    await expect(page.locator('#copyView')).toBeHidden();
  });

  await test.step('D-wheel. wheel up/down sends SGR mouse sequences to mouse+SGR program', async () => {
    await page.locator('#term').click();
    await page.keyboard.type("stty -icanon -echo min 1 time 0; printf '\\033[?1000h\\033[?1006hMOUSE_READY\\n'; cat -v");
    await page.keyboard.press('Enter');
    await expectRow(page, 'MOUSE_READY');

    const { x, y } = await termCenter(page);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -120); // negative deltaY = up -> ESC[<64;
    await expect.poll(async () => (await rowsAfter(page, 'MOUSE_READY')).some((r) => r.includes('^[[<64;')), {
      message: 'wheel up delivered ^[[<64;',
    }).toBe(true);

    await page.mouse.wheel(0, 120); // positive deltaY = down -> ESC[<65;
    await expect.poll(async () => (await rowsAfter(page, 'MOUSE_READY')).some((r) => r.includes('^[[<65;')), {
      message: 'wheel down delivered ^[[<65;',
    }).toBe(true);

    await page.keyboard.press('Control+c');
    await page.keyboard.type("stty sane; printf '\\033[?1000l\\033[?1006l'; echo MOUSE_DONE");
    await page.keyboard.press('Enter');
    await expectRow(page, 'MOUSE_DONE');
  });

  await test.step('D-shell-no-junk. plain bash prompt receives no characters on wheel up/down', async () => {
    await expect.poll(async () => (await cursorRow(page)).trim() !== '', { message: 'prompt ready' }).toBe(true);
    const before = await cursorRow(page);
    const { x, y } = await termCenter(page);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -120);
    await sleep(100);
    await page.mouse.wheel(0, 120);
    await sleep(300);
    expect(await cursorRow(page)).toBe(before);
    // Verify the shell prompt has no hidden/buffered junk by running a clean echo
    await page.keyboard.type('echo NOJUNK_OK');
    await page.keyboard.press('Enter');
    await expectRow(page, 'NOJUNK_OK');
  });

  await test.step('D-shift-enter. Shift+Enter sends \\n (no ^M); plain Enter shows b^M', async () => {
    await page.locator('#term').click();
    await page.keyboard.type('stty -icrnl; echo SE_READY; cat -v');
    await page.keyboard.press('Enter');
    await expectRow(page, 'SE_READY');

    await page.keyboard.type('a');
    await page.keyboard.press('Shift+Enter');
    await expect.poll(async () => {
      const after = await rowsAfter(page, 'SE_READY');
      return after.includes('a') && !after.some((r) => r.includes('a^M'));
    }, { message: 'exact "a" line without ^M after Shift+Enter' }).toBe(true);

    await page.keyboard.type('b');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await rowsAfter(page, 'SE_READY')).some((r) => r.includes('b^M')), {
      message: 'b^M shown after plain Enter',
    }).toBe(true);

    await page.keyboard.press('Control+c');
    await page.keyboard.type('stty icrnl; echo SE_DONE');
    await page.keyboard.press('Enter');
    await expectRow(page, 'SE_DONE');
  });

  await test.step('h. external kill-session -> empty state within 10 s', async () => {
    tmux('kill-session', '-t', '=e2e1');
    await expect(page.locator('#empty')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#emptyMsg')).toHaveText('目前沒有 session');
    expect(tmuxSessions()).not.toContain('e2e1');
  });

  await test.step('i. create another, close via drawer + confirm -> empty state; gone in tmux', async () => {
    await createSession(page, 'e2e2');
    await page.locator('#menuBtn').click();
    await expect(page.locator('#drawer')).toBeVisible();
    await page.locator('#sessList .sess', { hasText: 'e2e2' }).getByRole('button', { name: '關閉' }).click();
    await expect(page.locator('#closeModal')).toBeVisible();
    await page.locator('#closeOk').click();
    await expect(page.locator('#empty')).toBeVisible();
    await expect(page.locator('#emptyMsg')).toHaveText('目前沒有 session');
    expect(tmuxSessions()).not.toContain('e2e2');
  });

  await test.step('k. logout -> login view; reload -> still login view', async () => {
    await page.locator('#menuBtn').click();
    await page.locator('#logoutBtn').click();
    await expect(page.locator('#login')).toBeVisible();
    await expect(page.locator('#app')).toBeHidden();
    await page.reload();
    await expect(page.locator('#login')).toBeVisible();
    await expect(page.locator('#app')).toBeHidden();
  });

  // ---- VV5: voice dictation (real binary + fake agy + Chrome fake microphone + real CSP) ----
  const micBtn = page.locator('#micBtn');
  const cin = page.locator('#cin');
  const voiceStatus = page.locator('#voiceStatus');
  const VOICE_URL_RE = /\/api\/voice\/transcribe(\?|$)/; // the client now sends ?sens=<value>
  const stopRecording = async () => {
    await expect(voiceStatus).toContainText('錄音中'); // worklet loaded under the CSP, recording started
    await sleep(2000);
    await micBtn.click();
  };

  await test.step('V5a. desktop: #compose and #micBtn visible, #keys hidden', async () => {
    await login(page, PASSWORD()); // after k the page is on the login view
    await expect(page.locator('#app')).toBeVisible();
    await createSession(page, 'e2ev');
    await expect(page.locator('#compose')).toBeVisible();
    await expect(micBtn).toBeVisible();
    await expect(page.locator('#keys')).toBeHidden();
  });

  await test.step('V5b. record -> stop -> 辨識中 -> text appended after existing text; fake saw WAV; clean called with the sid', async () => {
    await cin.fill('echo ');
    await micBtn.click();
    await stopRecording();
    await expect(voiceStatus).toContainText('辨識中');
    await expect(cin).toHaveValue('echo git status'); // space rule: no extra space (existing ends with a space)
    await expect(voiceStatus).toBeHidden();
    await expect(micBtn).toBeEnabled();
    // not executed: the result only lands in the input box
    expect((await rowsOf(page)).includes('git status')).toBe(false);

    const ev = fakeEvents();
    const start = ev.find((e) => e.ev === 'start');
    expect(start.args).toEqual(['--agent', 'wt_stt', '--include-default-customizations=false', '--sandbox']);
    const sess = ev.filter((e) => e.ev === 'session/new');
    const prompts = ev.filter((e) => e.ev === 'prompt');
    expect(sess).toHaveLength(1);
    expect(prompts).toHaveLength(1);
    const sid = sess[0].sid;
    expect(sid).toMatch(/^[0-9a-f-]{36}$/);
    expect(ev.find((e) => e.ev === 'set_model')).toMatchObject({ sid, modelId: 'gemini-4-hydrogen-low' });
    expect(prompts[0]).toMatchObject({ sid, mime: 'audio/wav', riff: true });
    expect(prompts[0].audioBytes).toBeGreaterThan(16000 * 2 * 1); // > 1 s of 16 kHz/16-bit survived the trimmer
    await expect.poll(fakeCleaned, { message: 'agy conversations clean --yes <sid> called' }).toEqual([sid]);
  });

  await test.step('V5c. first POST fails (502) -> 辨識失敗 + 重試 -> retry body byte-identical -> text appended', async () => {
    const bodies = [];
    let n = 0;
    await page.route(VOICE_URL_RE, async (route) => {
      bodies.push(route.request().postDataBuffer());
      if (n++ === 0) {
        await route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"failed"}' });
      } else {
        await route.continue();
      }
    });
    await cin.fill('');
    await micBtn.click();
    await stopRecording();
    await expect(voiceStatus).toContainText('辨識失敗');
    await expect(page.locator('#voiceRetry')).toBeVisible();
    await expect(cin).toHaveValue('');
    await page.locator('#voiceRetry').click();
    await expect(cin).toHaveValue('git status');
    await expect(voiceStatus).toContainText('重試的文字已加在輸入框最後');
    await expect(voiceStatus).toBeHidden();
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).not.toBeNull();
    expect(bodies[0].length).toBeGreaterThan(44);
    expect(Buffer.compare(bodies[0], bodies[1]), 'retry body is byte-identical').toBe(0);
    await page.unroute(VOICE_URL_RE);
    // the failed attempt never reached agy: exactly one more session, cleaned too
    await expect.poll(() => fakeCleaned().length).toBe(2);
    expect(fakeEvents().filter((e) => e.ev === 'session/new')).toHaveLength(2);
  });

  await test.step('V5e. recording shows 安靜 countdown + #voiceSens (中); click -> 低; POST has sens=low; after reload still 低', async () => {
    const voiceSens = page.locator('#voiceSens');
    const voiceMsg = page.locator('#voiceMsg');
    await page.evaluate(() => { try { localStorage.removeItem('wt.voice.sens'); } catch { /* ignore */ } });
    await cin.fill('');
    await expect(voiceSens).toBeHidden(); // only shown while recording
    await micBtn.click();
    await expect(voiceStatus).toContainText('錄音中');
    await expect(voiceMsg).toContainText('安靜');
    await expect(voiceMsg).toContainText(/安靜 \d+ 秒後自動停止/);
    await expect(voiceSens).toBeVisible();
    await expect(voiceSens).toHaveText('靈敏度：中');
    expect(await voiceSens.getAttribute('type')).toBe('button');
    await voiceSens.click();
    await expect(voiceSens).toHaveText('靈敏度：低');
    expect(await page.evaluate(() => localStorage.getItem('wt.voice.sens'))).toBe('low');
    await sleep(1500);
    const reqP = page.waitForRequest((r) => r.method() === 'POST' && VOICE_URL_RE.test(r.url()));
    const resP = page.waitForResponse((r) => r.request().method() === 'POST' && VOICE_URL_RE.test(r.url()));
    await micBtn.click();
    const req = await reqP;
    expect(req.url()).toContain('sens=low');
    await resP;
    await expect(voiceStatus).not.toContainText('辨識中');
    // tone is loud (~-20 dBFS): accept either a transcription or 沒有偵測到說話, but never an error state
    await expect(voiceStatus).not.toContainText('辨識失敗');
    await expect(micBtn).toBeEnabled();
    await expect(voiceSens).toBeHidden();
    await expect(voiceStatus).not.toContainText('辨識失敗');

    // the choice survives a reload
    await page.reload();
    if (await page.locator('#login').isVisible()) await login(page, PASSWORD());
    await expect(page.locator('#app')).toBeVisible();
    await expect(page.locator('#pq')).toHaveText('PQ-TLS'); // boot finished
    await expect(micBtn).toBeVisible();
    await micBtn.click();
    await expect(voiceStatus).toContainText('錄音中');
    await expect(voiceSens).toHaveText('靈敏度：低');
    await sleep(1000);
    const reqP2 = page.waitForRequest((r) => r.method() === 'POST' && VOICE_URL_RE.test(r.url()));
    const resP2 = page.waitForResponse((r) => r.request().method() === 'POST' && VOICE_URL_RE.test(r.url()));
    await micBtn.click();
    expect((await reqP2).url()).toContain('sens=low');
    await resP2;
    await expect(voiceStatus).not.toContainText('辨識中');
    await expect(micBtn).toBeEnabled();
    await expect(voiceStatus).not.toContainText('辨識失敗');

    // restore default so later steps / reruns start from 中
    await page.evaluate(() => { try { localStorage.setItem('wt.voice.sens', 'normal'); } catch { /* ignore */ } });
    await cin.fill('');
  });

  await test.step('V5d. /api/me with voice:false on a fresh load -> #micBtn not visible', async () => {
    await page.route('**/api/me', async (route) => {
      const res = await route.fetch();
      const me = await res.json();
      await route.fulfill({ response: res, json: { ...me, voice: false } });
    });
    await page.reload();
    await expect(page.locator('#app')).toBeVisible();
    await expect(page.locator('#pq')).toHaveText('PQ-TLS'); // boot finished
    await expect(page.locator('#compose')).toBeVisible();
    await expect(micBtn).toBeHidden();
    await page.unroute('**/api/me');
    tmux('kill-session', '-t', '=e2ev');
  });

  expect(bad, 'no console errors / CSP violations').toEqual([]);
  await context.close();
});

test('V9 + V9b touch (isMobile + hasTouch): j0, j1, j3, j4, T-dom, T-compose-newline, T-swipe, T-tap', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 412, height: 800 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2.625,
  });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const wsSent = [];
  cdp.on('Network.webSocketFrameSent', ({ response }) => {
    if (response && typeof response.payloadData === 'string') wsSent.push(response.payloadData);
  });

  await test.step('j0. login, create session, key bar + compose box visible', async () => {
    await page.goto(URL_());
    await login(page, PASSWORD());
    await expect(page.locator('#app')).toBeVisible();
    await expect(page.locator('#pq')).toHaveText('PQ-TLS');
    await createSession(page, 'e2em1');
    await expect(page.locator('#keys')).toBeVisible();
    await expect(page.locator('#compose')).toBeVisible();
    await expect(page.locator('#keys button')).toHaveCount(14);
  });

  await test.step('T-dom. #keys button count 14 and #copyScreenBtn absent', async () => {
    await expect(page.locator('#keys button')).toHaveCount(14);
    await expect(page.locator('#copyScreenBtn')).toHaveCount(0);
  });

  const compose = page.locator('#cin');
  const sendBtn = page.locator('#sendBtn');
  const clickSend = async () => { await sendBtn.click(); };

  await test.step('j1. sleep 100 via compose (#sendBtn, no Enter), empty #sendBtn = Enter, ^C interrupts', async () => {
    await compose.fill('sleep 100');
    await clickSend();
    await expect(compose).toHaveValue('');
    // pasted, not executed yet: the cursor row holds the command
    await expect.poll(async () => (await cursorRow(page)).endsWith('sleep 100')).toBe(true);
    await clickSend(); // empty submit -> Enter
    await expect.poll(async () => (await cursorRow(page)).endsWith('sleep 100'), { message: 'command started' }).toBe(false);
    // interrupt sleep with the ^C key-bar button
    await page.locator('#keys button[data-k="^C"]').tap();
    await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('^C')), { message: 'shell echoed ^C' }).toBe(true);
    // prompt is back: the shell accepts a new command (proves sleep was interrupted)
    await compose.fill('echo back');
    await clickSend();
    await clickSend();
    await expectRow(page, 'back');
  });

  await test.step('j3. compose 中文 text is pasted without Enter; empty #sendBtn sends Enter', async () => {
    await compose.fill('echo 中文輸入');
    await clickSend();
    await expect(compose).toHaveValue('');
    await expect.poll(async () => (await cursorRow(page)).endsWith('echo 中文輸入')).toBe(true);
    expect((await rowsOf(page)).includes('中文輸入')).toBe(false);
    await clickSend(); // empty -> Enter
    await expectRow(page, '中文輸入');
  });

  await test.step('j4. key-bar Tab + ^C buttons reach the shell', async () => {
    const beforeCtrlC = (await rowsOf(page)).filter((r) => r.includes('^C')).length;
    await compose.fill('ech');
    await clickSend();
    await page.locator('#keys button[data-k="Tab"]').tap();
    await expect.poll(async () => (await cursorRow(page)).trimEnd().endsWith('echo')).toBe(true);
    await page.locator('#keys button[data-k="^C"]').tap();
    await expect.poll(async () => (await rowsOf(page)).filter((r) => r.includes('^C')).length > beforeCtrlC).toBe(true);
  });

  await test.step('T-compose-newline. Enter inserts newline without sending; #sendBtn pastes unexecuted; empty #sendBtn executes', async () => {
    await expect.poll(async () => (await cursorRow(page)).trim() !== '', { message: 'prompt ready' }).toBe(true);
    await compose.click();
    await page.keyboard.type('echo L1');
    await expect(compose).toHaveValue('echo L1');
    const rowsBefore = await rowsOf(page);
    const curBefore = await cursorRow(page);

    await compose.press('Enter');
    await sleep(200);
    await expect(compose).toHaveValue('echo L1\n');
    expect(await rowsOf(page)).toEqual(rowsBefore);
    expect(await cursorRow(page)).toEqual(curBefore);

    await page.keyboard.type('echo L2');
    await expect(compose).toHaveValue('echo L1\necho L2');

    await clickSend();
    await expect(compose).toHaveValue('');
    await expect.poll(async () => {
      const r = await rowsOf(page);
      return r.some((l) => l.includes('echo L1')) && r.some((l) => l.includes('echo L2'));
    }, { message: 'both lines pasted at prompt' }).toBe(true);
    await sleep(200);
    const r = await rowsOf(page);
    expect(r.includes('L1'), 'L1 not executed yet').toBe(false);
    expect(r.includes('L2'), 'L2 not executed yet').toBe(false);

    await clickSend(); // empty -> Enter executes both
    await expectRow(page, 'L1');
    await expectRow(page, 'L2');
  });

  await test.step('T-swipe. CDP single-finger swipe on #term sends ^[[<64; (down=up) and ^[[<65; (up=down)', async () => {
    await compose.fill("stty -icanon -echo min 1 time 0; printf '\\033[?1000h\\033[?1006hTMOUSE_READY\\n'; cat -v");
    await clickSend();
    await clickSend();
    await expectRow(page, 'TMOUSE_READY');

    const { box, x, y } = await termCenter(page);
    const cellH = await page.evaluate(() => {
      const scr = document.querySelector('#term .xterm-screen');
      const rows = document.querySelectorAll('#term .xterm-rows > div').length;
      return scr && rows > 0 ? scr.getBoundingClientRect().height / rows : 16;
    });
    const dist = Math.min(Math.floor(box.height * 0.35), Math.max(80, Math.ceil(cellH * 4)));
    expect(dist).toBeGreaterThanOrEqual(cellH * 3);

    const wsBeforeSwipe = wsSent.length;

    // Finger down -> wheel up (^[[<64;)
    await touchSwipe(cdp, x, Math.round(y - dist / 2), Math.round(y + dist / 2), 8);
    await expect.poll(async () => (await rowsAfter(page, 'TMOUSE_READY')).some((r) => r.includes('^[[<64;')), {
      message: 'downward swipe delivered ^[[<64;',
    }).toBe(true);

    // Finger up -> wheel down (^[[<65;)
    await touchSwipe(cdp, x, Math.round(y + dist / 2), Math.round(y - dist / 2), 8);
    await expect.poll(async () => (await rowsAfter(page, 'TMOUSE_READY')).some((r) => r.includes('^[[<65;')), {
      message: 'upward swipe delivered ^[[<65;',
    }).toBe(true);

    expect(wsSent.slice(wsBeforeSwipe).some((f) => f.includes('"t":"wheel"')), 'CDP observed wheel frames during swipe').toBe(true);

    // Exit program and restore terminal
    await page.locator('#keys button[data-k="^C"]').tap();
    await compose.fill("stty sane; printf '\\033[?1000l\\033[?1006l'; echo TMOUSE_DONE");
    await clickSend();
    await clickSend();
    await expectRow(page, 'TMOUSE_DONE');
  });

  await test.step('T-tap. CDP tap on #term focuses xterm helper textarea and sends no wheel bytes', async () => {
    await expect.poll(async () => (await cursorRow(page)).trim() !== '', { message: 'prompt ready' }).toBe(true);
    await compose.focus();
    expect(await page.evaluate(() => document.activeElement && document.activeElement.id)).toBe('cin');

    const wsBefore = wsSent.length;
    const curBefore = await cursorRow(page);
    const { x, y } = await termCenter(page);

    await touchTap(cdp, x, y);
    await expect.poll(
      () => page.evaluate(() => Boolean(document.activeElement && document.activeElement.matches('#term .xterm-helper-textarea'))),
      { message: 'xterm helper textarea focused after tap' },
    ).toBe(true);

    await sleep(200);
    const wheelSent = wsSent.slice(wsBefore).filter((f) => f.includes('"t":"wheel"'));
    expect(wheelSent, 'no wheel frames on tap').toEqual([]);
    expect(await cursorRow(page)).toBe(curBefore);
  });

  expect(bad, 'no console errors / CSP violations').toEqual([]);
  await context.close();
});
