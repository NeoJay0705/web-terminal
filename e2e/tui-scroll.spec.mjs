// T4 e2e tests (R2 scrolled view for bash/agy + typed text never lost, R4 history view & fake Pi).
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

function expectedBracketedPasteBytes(text) {
  return Buffer.from(`\x1b[200~${text.replace(/\r?\n/g, '\r')}\x1b[201~`, 'utf8');
}

const rowsOf = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#term .xterm-rows > div')].map((r) => r.textContent.replace(/\u00a0/g, ' ').trimEnd()));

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
  if (await page.locator('#login').isVisible()) {
    await page.locator('#pw').fill(PASSWORD());
    await page.locator('#loginBtn').click();
  }
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#sessName')).toHaveText(sessionName);
  await expect(page.locator('#dot')).not.toHaveClass(/warn|err/);
}

async function waitFileLength(filePath, wantLen, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastLen = -1;
  while (Date.now() < deadline) {
    try {
      const sz = statSync(filePath).size;
      lastLen = sz;
      if (sz >= wantLen) return sz;
    } catch { /* file not created yet */ }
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

// Start a bash session that prints 300 numbered lines (LINE-001..LINE-300),
// enables bracketed paste mode, then switches to raw -echo cat into logFile.
// Because it stays on the normal screen with history_size > 0 and no mouse reporting,
// upward wheel opens the scrolled view while logFile records every received byte verbatim.
function startScrollableRecorderSession(name, tmpDir, lines = 300) {
  const logFile = path.join(tmpDir, `${name}.bin`);
  const readyFile = path.join(tmpDir, `${name}.ready`);
  const script = [
    `for i in $(seq -w 1 ${lines}); do printf 'LINE-%s\\n' "$i"; done`,
    `printf '\\033[?2004h'`,
    `stty raw -echo`,
    `exec 3>${shellQuote(logFile)}`,
    `: > ${shellQuote(readyFile)}`,
    `exec cat >&3`,
  ].join('; ');
  tmux('new-session', '-d', '-s', name, '-x', '80', '-y', '24', '--', 'bash', '-c', script);
  waitFileExists(readyFile);
  return logFile;
}

function startBash300Session(name) {
  tmux('new-session', '-d', '-s', name, '-x', '80', '-y', '24', '--', 'bash', '--norc', '--noprofile');
  tmux('send-keys', '-t', `=${name}:`, 'for i in $(seq -w 1 300); do echo "LINE-$i"; done; echo DONE_300', 'Enter');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const out = tmux('capture-pane', '-p', '-t', `=${name}:`);
    if (out.includes('DONE_300')) return;
  }
  throw new Error(`session ${name} did not finish printing 300 lines`);
}

function writeFakePiScript(tmpDir) {
  const scriptPath = path.join(tmpDir, 'fake_pi.sh');
  const script = `#!/usr/bin/env bash
set -u
READY="$1"
spid=""
cleanup() { [ -n "$spid" ] && kill "$spid" 2>/dev/null || true; exit 0; }
trap cleanup HUP TERM INT EXIT
printf '\\033[?1049h'
redraw() {
  local sz rows cols total footer avail start i printed pad inner out line row blank
  sz=$(stty size 2>/dev/null || echo "24 80")
  rows=\${sz%% *}
  cols=\${sz#* }
  total=150
  footer=12
  avail=$((rows - footer))
  if [ "$avail" -lt 1 ]; then avail=1; fi
  start=$((total - avail + 1))
  if [ "$start" -lt 1 ]; then start=1; fi
  inner=$((cols - 1))
  if [ "$inner" -lt 1 ]; then inner=1; fi
  out=$'\\033[2J\\033[H'
  for ((i = start; i <= total; i++)); do
    printf -v line "TURN-%04d 中文對話測試" "$i"
    # CJK chars are 2 columns wide (6 CJK chars = +6 display width vs char count)
    local padw=$((inner - \${#line} - 6))
    if [ "$padw" -lt 0 ]; then padw=0; fi
    printf -v row "%s%*s│\\r\\n" "$line" "$padw" ""
    out+="$row"
  done
  printed=$((total - start + 1))
  pad=$((rows - footer - printed))
  printf -v blank "%*s│\\r\\n" "$inner" ""
  for ((i = 0; i < pad; i++)); do
    out+="$blank"
  done
  for ((i = 1; i <= footer; i++)); do
    if [ "$i" -lt "$footer" ]; then
      printf -v row "FOOTER-%02d\\r\\n" "$i"
    else
      printf -v row "FOOTER-%02d" "$i"
    fi
    out+="$row"
  done
  printf '%s' "$out"
}
trap redraw WINCH
redraw
: > "$READY"
while :; do
  sleep 60 &
  spid=$!
  wait "$spid" 2>/dev/null || true
done
`;
  writeFileSync(scriptPath, script, { mode: 0o700 });
  return scriptPath;
}

function windowSizeOf(sess) {
  return tmux('display-message', '-p', '-t', `=${sess}:`, '#{window_width} #{window_height}').trim();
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
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wt-e2e-scroll-'));
  fullBrowser = await playwright.chromium.launch({ channel: 'chromium' });
});

test.afterAll(async () => {
  if (fullBrowser) await fullBrowser.close().catch(() => {});
  for (const s of createdSessions) killSessionSafe(s);
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

test('1. R2: bash 300 lines — wheel opens view just above live screen, scrolls up to line 1, program receives nothing', async () => {
  const sess = trackSession('t4-bash300');
  startBash300Session(sess);

  const context = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('DONE_300'))).toBe(true);
  expect((await rowsOf(page)).some((r) => r.includes('LINE-001'))).toBe(false);

  const curBefore = await cursorRow(page);
  const { x, y } = await termCenter(page);
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, -120);

  await expect(page.locator('#copyView')).toBeVisible();
  await expect(page.locator('#copyView .bar span')).toHaveText('正在看舊內容；打字或捲回最底會回到最新');
  await expect(page.locator('#copyDoneBtn')).toHaveText('回到最新');

  // View opened just above the bottom (live screen), not at top and not at exact bottom.
  const geom = await page.evaluate(() => {
    const pre = document.getElementById('copyText');
    const maxScroll = pre.scrollHeight - pre.clientHeight;
    const scr = document.querySelector('#term .xterm-screen');
    const rows = document.querySelectorAll('#term .xterm-rows > div').length;
    const cellH = scr && rows > 0 ? scr.getBoundingClientRect().height / rows : 0;
    const cs = getComputedStyle(pre);
    return {
      scrollTop: pre.scrollTop,
      maxScroll,
      clientHeight: pre.clientHeight,
      cellH,
      lineHeight: parseFloat(cs.lineHeight),
      fontSize: parseFloat(cs.fontSize),
    };
  });
  expect(geom.maxScroll).toBeGreaterThan(200);
  expect(geom.scrollTop).toBeGreaterThan(0);
  expect(geom.scrollTop).toBeLessThan(geom.maxScroll);
  // Just above the live screen (within a screen height of the bottom).
  expect(geom.maxScroll - geom.scrollTop).toBeLessThan(geom.clientHeight);
  // Line height follows terminal cellHeight closely.
  expect(Math.abs(geom.lineHeight - geom.cellH)).toBeLessThan(1.5);

  // Scroll all the way up to line 1.
  await page.keyboard.press('Home');
  await expect.poll(() => page.evaluate(() => document.getElementById('copyText').scrollTop)).toBe(0);
  await expect(page.locator('#copyText')).toContainText('LINE-001');

  // Close and verify the bash prompt received nothing.
  await page.locator('#copyDoneBtn').click();
  await expect(page.locator('#copyView')).toBeHidden();
  expect(await cursorRow(page)).toBe(curBefore);

  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

test('2. R2/R4: all closing ways (scroll to bottom, button, Esc with no Esc sent, typing, compose submit) and history button stays open at bottom', async () => {
  const sess = trackSession('t4-close');
  const logFile = startScrollableRecorderSession(sess, tmpDir, 300);

  const context = await fullBrowser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['clipboard-write', 'clipboard-read'],
  });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LINE-300'))).toBe(true);
  const { x, y } = await termCenter(page);

  // (a) History opened by button stays open at the bottom.
  await page.locator('#historyBtn').click();
  await expect(page.locator('#copyView')).toBeVisible();
  await expect(page.locator('#copyText')).toContainText('LINE-001');
  await sleep(200);
  await expect(page.locator('#copyView')).toBeVisible();
  const atBot = await page.evaluate(() => {
    const pre = document.getElementById('copyText');
    return pre.scrollHeight - pre.scrollTop - pre.clientHeight <= 2;
  });
  expect(atBot, 'history button opens at bottom').toBe(true);

  // (b) Scroll up, then scroll back to bottom -> closes.
  await page.keyboard.press('PageUp');
  await expect.poll(() => page.evaluate(() => {
    const pre = document.getElementById('copyText');
    return pre.scrollHeight - pre.scrollTop - pre.clientHeight;
  })).toBeGreaterThan(20);
  await page.evaluate(() => {
    const pre = document.getElementById('copyText');
    pre.scrollTop = pre.scrollHeight;
  });
  await expect(page.locator('#copyView')).toBeHidden();

  // (c) Close by button 「回到最新」.
  await sleep(350);
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, -120);
  await expect(page.locator('#copyView')).toBeVisible();
  await page.locator('#copyDoneBtn').click();
  await expect(page.locator('#copyView')).toBeHidden();

  // (d) Close by physical Esc — program receives NO Esc byte.
  await sleep(350);
  await page.mouse.wheel(0, -120);
  await expect(page.locator('#copyView')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#copyView')).toBeHidden();
  await sleep(150);
  expect(readFileSync(logFile).length, 'no bytes sent on Esc close').toBe(0);

  // (e) Close by typing -> closes and program receives typed byte.
  await sleep(350);
  await page.mouse.wheel(0, -120);
  await expect(page.locator('#copyView')).toBeVisible();
  await page.keyboard.type('x');
  await expect(page.locator('#copyView')).toBeHidden();
  await waitFileLength(logFile, 1);
  expect(readFileSync(logFile).equals(Buffer.from('x'))).toBe(true);

  // (f) Close by 「送出」 (with text, then blank submit).
  await sleep(350);
  await page.mouse.wheel(0, -120);
  await expect(page.locator('#copyView')).toBeVisible();
  await page.locator('#cin').fill('from-compose');
  await page.locator('#sendBtn').click();
  await expect(page.locator('#copyView')).toBeHidden();
  const wantText = Buffer.concat([Buffer.from('x'), expectedBracketedPasteBytes('from-compose')]);
  await waitFileLength(logFile, wantText.length);
  expect(readFileSync(logFile).equals(wantText)).toBe(true);

  await sleep(350);
  await page.locator('#historyBtn').click();
  await expect(page.locator('#copyView')).toBeVisible();
  await page.locator('#cin').fill('');
  await page.locator('#sendBtn').click();
  await expect(page.locator('#copyView')).toBeHidden();
  const wantWithBlank = Buffer.concat([wantText, Buffer.from('\r')]);
  await waitFileLength(logFile, wantWithBlank.length);
  expect(readFileSync(logFile).equals(wantWithBlank)).toBe(true);

  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

test('3. R2: text while scrolled — keyboard abc中文, CDP IME composition, paste, selection+IME, input-only dictation', async () => {
  const sess = trackSession('t4-typing');
  const logFile = startScrollableRecorderSession(sess, tmpDir, 300);

  const context = await fullBrowser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['clipboard-write', 'clipboard-read'],
  });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);
  const cdp = await context.newCDPSession(page);

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LINE-300'))).toBe(true);
  const { x, y } = await termCenter(page);

  let offset = 0;
  async function openByWheel() {
    await sleep(350);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -120);
    await expect(page.locator('#copyView')).toBeVisible();
  }
  async function expectNextBytes(wantBuf, label) {
    await waitFileLength(logFile, offset + wantBuf.length);
    const got = readFileSync(logFile).subarray(offset);
    expect(got.equals(wantBuf), `${label}: got=${JSON.stringify(got.toString('utf8'))} want=${JSON.stringify(wantBuf.toString('utf8'))}`).toBe(true);
    offset += wantBuf.length;
    await expect(page.locator('#copyView')).toBeHidden();
    await expect(page.locator('#term')).toBeVisible();
    expect((await rowsOf(page)).some((r) => r.includes('LINE-300'))).toBe(true);
  }

  await test.step('3a. keyboard typing abc中文 (view closes on ASCII keydown, all bytes intact)', async () => {
    await openByWheel();
    await page.keyboard.type('abc');
    // Must already be closed by the key handler before non-ASCII input fires.
    await expect(page.locator('#copyView')).toBeHidden();
    await page.keyboard.type('中文');
    await expectNextBytes(Buffer.from('abc中文', 'utf8'), 'keyboard abc中文');
  });

  await test.step('3b. CDP IME composition (imeSetComposition + insertText)', async () => {
    await openByWheel();
    await cdp.send('Input.imeSetComposition', { text: 'ㄓㄨ', selectionStart: 2, selectionEnd: 2 });
    await expect(page.locator('#copyView')).toBeHidden();
    await cdp.send('Input.insertText', { text: '中文組字' });
    await expectNextBytes(Buffer.from('中文組字', 'utf8'), 'CDP IME composition');
  });

  await test.step('3c. paste event on xterm textarea', async () => {
    await openByWheel();
    const pasted = 'paste貼上123';
    await page.evaluate((text) => {
      const ta = document.querySelector('#term .xterm-helper-textarea');
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, pasted);
    await expectNextBytes(expectedBracketedPasteBytes(pasted), 'paste while scrolled');
  });

  await test.step('3d. mouse selection in view copies & returns focus, then CDP IME composition works without clicking terminal', async () => {
    await openByWheel();
    await page.evaluate(() => navigator.clipboard.writeText(''));
    const box = await page.locator('#copyText').boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box.x + 10, box.y + 12);
    await page.mouse.down();
    await page.mouse.move(box.x + 220, box.y + 42, { steps: 5 });
    await page.mouse.up();

    await expect.poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).trim().length).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => Boolean(document.activeElement && document.activeElement.matches('#term .xterm-helper-textarea')))).toBe(true);
    // View is still open after selection; now compose immediately via IME.
    await expect(page.locator('#copyView')).toBeVisible();
    await cdp.send('Input.imeSetComposition', { text: 'ㄋㄧ', selectionStart: 2, selectionEnd: 2 });
    await cdp.send('Input.insertText', { text: '選取後組字' });
    await expectNextBytes(Buffer.from('選取後組字', 'utf8'), 'IME after mouse selection');
  });

  await test.step('3e. dictation (input-only event on xterm textarea, no keydown)', async () => {
    await openByWheel();
    const dictated = '聽寫abc';
    await page.evaluate((text) => {
      const ta = document.querySelector('#term .xterm-helper-textarea');
      ta.value = text;
      ta.dispatchEvent(new InputEvent('input', { data: text, inputType: 'insertText', bubbles: true }));
    }, dictated);
    await expectNextBytes(Buffer.from(dictated, 'utf8'), 'input-only dictation');
  });

  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

test('4. R2: non-typing keys keep view open and send nothing; keys in compose box do not close view', async () => {
  const sess = trackSession('t4-nontyping');
  const logFile = startScrollableRecorderSession(sess, tmpDir, 300);

  const context = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LINE-300'))).toBe(true);

  // Open via button (at bottom, scrolledUp=false) so even End first stays open.
  await page.locator('#historyBtn').click();
  await expect(page.locator('#copyView')).toBeVisible();
  await expect(page.locator('#copyText')).toContainText('LINE-001');

  const nonTypingKeys = [
    'End',
    'Meta+c',
    'Shift',
    'ArrowLeft',
    'ArrowRight',
    'Meta+ArrowLeft',
    'Meta+ArrowRight',
    'ArrowUp',
    'PageUp',
    'Home',
    'ArrowDown',
    'PageDown',
  ];
  for (const k of nonTypingKeys) {
    await page.keyboard.press(k);
    await expect(page.locator('#copyView'), `view stays open after ${k}`).toBeVisible();
  }
  // Confirm Home/PageDown actually scrolled the view and left us above bottom.
  const midScroll = await page.evaluate(() => {
    const pre = document.getElementById('copyText');
    return { top: pre.scrollTop, max: pre.scrollHeight - pre.clientHeight };
  });
  expect(midScroll.top).toBeGreaterThan(0);
  expect(midScroll.top).toBeLessThan(midScroll.max);

  // Keys typed inside the compose box must NOT close the view or reach the program.
  await page.locator('#cin').click();
  await page.keyboard.type('draft in compose');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Escape');
  await expect(page.locator('#copyView')).toBeVisible();

  await sleep(150);
  expect(readFileSync(logFile).length, 'program received nothing for non-typing and compose keys').toBe(0);

  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

test('5. R2 touch: single swipe opens view and keeps scrolling in same gesture; button and key-bar buttons (Esc, ↑) close and send', async ({ browser }) => {
  const sess = trackSession('t4-touch');
  const logFile = startScrollableRecorderSession(sess, tmpDir, 300);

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

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LINE-300'))).toBe(true);

  const { box, x } = await termCenter(page);
  // Start a single downward finger swipe on #term: first half triggers scrollback and opens #copyView,
  // second half keeps scrolling #copyText up within the SAME touch gesture.
  const yStart = Math.round(box.y + 40);
  const yMid = Math.round(box.y + box.height * 0.45);
  const yEnd = Math.round(box.y + box.height - 30);

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: yStart, id: 1 }] });
  for (let i = 1; i <= 6; i++) {
    const y = Math.round(yStart + ((yMid - yStart) * i) / 6);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1 }] });
    await sleep(25);
  }
  await expect(page.locator('#copyView')).toBeVisible();
  const scrollAfterOpen = await page.evaluate(() => document.getElementById('copyText').scrollTop);

  // Continue dragging the SAME finger downward without lifting.
  for (let i = 1; i <= 10; i++) {
    const y = Math.round(yMid + ((yEnd - yMid) * i) / 10);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1 }] });
    await sleep(25);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  const scrollAfterContinue = await page.evaluate(() => document.getElementById('copyText').scrollTop);
  expect(scrollAfterContinue, 'continued swipe scrolled further up in same gesture').toBeLessThan(scrollAfterOpen);

  // Mobile focus rule: terminal textarea is not focused on open, and no horizontal page scroll.
  const mobileChecks = await page.evaluate(() => ({
    termFocused: Boolean(document.activeElement && document.activeElement.matches('#term .xterm-helper-textarea')),
    pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
    viewOverflow: document.getElementById('copyView').scrollWidth > document.getElementById('copyView').clientWidth,
  }));
  expect(mobileChecks.termFocused).toBe(false);
  expect(mobileChecks.pageOverflow).toBe(false);
  expect(mobileChecks.viewOverflow).toBe(false);

  // Button 「回到最新」 closes the view.
  await page.locator('#copyDoneBtn').tap();
  await expect(page.locator('#copyView')).toBeHidden();

  // Key-bar Esc closes the view and sends \x1b to the program.
  await page.locator('#historyBtn').tap();
  await expect(page.locator('#copyView')).toBeVisible();
  await page.locator('#keys button[data-k="Esc"]').tap();
  await expect(page.locator('#copyView')).toBeHidden();
  await waitFileLength(logFile, 1);
  expect(readFileSync(logFile).equals(Buffer.from('\x1b'))).toBe(true);

  // Key-bar ↑ closes the view and sends \x1b[A to the program.
  await page.locator('#historyBtn').tap();
  await expect(page.locator('#copyView')).toBeVisible();
  await page.locator('#keys button[data-k="↑"]').tap();
  await expect(page.locator('#copyView')).toBeHidden();
  const want = Buffer.from('\x1b\x1b[A');
  await waitFileLength(logFile, want.length);
  expect(readFileSync(logFile).equals(want)).toBe(true);

  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

test('6. R2.1: second page on the same session stays unchanged while first page is scrolled', async () => {
  const sess = trackSession('t4-two');
  startBash300Session(sess);

  const ctxA = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  const ctxB = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctxA.addInitScript(CSP_HOOK);
  await ctxB.addInitScript(CSP_HOOK);
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const badA = watch(pageA);
  const badB = watch(pageB);

  await loginAndAttach(pageA, sess);
  await loginAndAttach(pageB, sess);
  await expect.poll(async () => (await rowsOf(pageA)).some((r) => r.includes('DONE_300'))).toBe(true);
  await expect.poll(async () => (await rowsOf(pageB)).some((r) => r.includes('DONE_300'))).toBe(true);

  const rowsBeforeB = await rowsOf(pageB);
  const { x, y } = await termCenter(pageA);
  await pageA.mouse.move(x, y);
  await pageA.mouse.wheel(0, -120);
  await expect(pageA.locator('#copyView')).toBeVisible();
  await pageA.keyboard.press('Home');
  await expect.poll(() => pageA.evaluate(() => document.getElementById('copyText').scrollTop)).toBe(0);

  await sleep(250);
  await expect(pageB.locator('#copyView')).toBeHidden();
  expect(await rowsOf(pageB)).toEqual(rowsBeforeB);

  expect(badA).toEqual([]);
  expect(badB).toEqual([]);
  await ctxA.close();
  await ctxB.close();
  killSessionSafe(sess);
});

test('7. R2: SGR mouse program receives wheel and view does not open; less and tmux copy-mode do not open view', async () => {
  const context = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await test.step('7a. SGR mouse program receives wheel and view stays hidden', async () => {
    const sess = trackSession('t4-sgr');
    startBash300Session(sess);
    await loginAndAttach(page, sess);
    await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('DONE_300'))).toBe(true);

    tmux('send-keys', '-t', `=${sess}:`, "stty -icanon -echo min 1 time 0; printf '\\033[?1000h\\033[?1006hSGR_READY\\n'; cat -v", 'Enter');
    await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('SGR_READY'))).toBe(true);

    const { x, y } = await termCenter(page);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -120);
    await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('^[[<64;'))).toBe(true);
    await sleep(150);
    await expect(page.locator('#copyView')).toBeHidden();
    killSessionSafe(sess);
  });

  await test.step('7b. less with scrollback behind it does not open view on wheel', async () => {
    const sess = trackSession('t4-less-wheel');
    const samplePath = path.join(tmpDir, 'less-sample.txt');
    const content = Array.from({ length: 80 }, (_, i) => `LESS-LINE-${String(i + 1).padStart(3, '0')}`).join('\n') + '\n';
    writeFileSync(samplePath, content);

    startBash300Session(sess);
    tmux('send-keys', '-t', `=${sess}:`, `less ${shellQuote(samplePath)}`, 'Enter');
    await expect.poll(() => tmux('display-message', '-p', '-t', `=${sess}:`, '#{alternate_on} #{pane_current_command}').trim()).toBe('1 less');

    await loginAndAttach(page, sess);
    await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LESS-LINE-001'))).toBe(true);

    const { x, y } = await termCenter(page);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -120);
    await sleep(300);
    await expect(page.locator('#copyView')).toBeHidden();
    killSessionSafe(sess);
  });

  await test.step('7c. tmux copy-mode does not open view on wheel', async () => {
    const sess = trackSession('t4-copymode');
    startBash300Session(sess);
    tmux('copy-mode', '-t', `=${sess}:`);
    await expect.poll(() => tmux('display-message', '-p', '-t', `=${sess}:`, '#{pane_in_mode}').trim()).toBe('1');

    await loginAndAttach(page, sess);
    await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('DONE_300'))).toBe(true);

    const { x, y } = await termCenter(page);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -120);
    await sleep(300);
    await expect(page.locator('#copyView')).toBeHidden();
    killSessionSafe(sess);
  });

  expect(bad).toEqual([]);
  await context.close();
});

test('8. R4: fake Pi history shows early lines, Chinese multi-line selection copies, window size restored; less never changes window size', async () => {
  const context = await fullBrowser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['clipboard-write', 'clipboard-read'],
  });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await test.step('8a. fake Pi (exec -a pi bash <script>) full history, Chinese selection copy, same window size', async () => {
    const sess = trackSession('t4-fakepi');
    const scriptPath = writeFakePiScript(tmpDir);
    const readyPath = path.join(tmpDir, 'fakepi.ready');
    tmux('new-session', '-d', '-s', sess, '-x', '80', '-y', '24', '--',
      'bash', '-c', `exec -a pi bash ${shellQuote(scriptPath)} ${shellQuote(readyPath)}`);
    waitFileExists(readyPath);
    await expect.poll(() => tmux('display-message', '-p', '-t', `=${sess}:`, '#{alternate_on} #{pane_current_command}').trim()).toBe('1 pi');

    await loginAndAttach(page, sess);
    await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('TURN-0150'))).toBe(true);
    // Early line TURN-0001 is not on the live screen.
    expect((await rowsOf(page)).some((r) => r.includes('TURN-0001'))).toBe(false);

    const sizeBefore = windowSizeOf(sess);

    await page.locator('#historyBtn').click();
    await expect(page.locator('#copyView')).toBeVisible();
    await expect(page.locator('#copyText')).toContainText('TURN-0001 中文對話測試', { timeout: 10_000 });
    await expect(page.locator('#copyText')).toContainText('TURN-0150 中文對話測試');
    // Scrollbar rune │ stripped by cleanTall.
    expect(await page.locator('#copyText').textContent()).not.toContain('│');

    // Scroll to top and drag-select several lines with Chinese text.
    await page.keyboard.press('Home');
    await expect.poll(() => page.evaluate(() => document.getElementById('copyText').scrollTop)).toBe(0);
    await page.evaluate(() => navigator.clipboard.writeText(''));

    const box = await page.locator('#copyText').boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box.x + 8, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 260, box.y + 72, { steps: 6 });
    await page.mouse.up();

    await expect.poll(async () => page.evaluate(() => navigator.clipboard.readText())).toContain('TURN-0001 中文對話測試');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied.split('\n').length).toBeGreaterThanOrEqual(2);
    expect(copied).toContain('中文對話測試');

    await page.locator('#copyDoneBtn').click();
    await expect(page.locator('#copyView')).toBeHidden();
    expect(windowSizeOf(sess)).toBe(sizeBefore);

    killSessionSafe(sess);
  });

  await test.step('8b. less history never changes window size', async () => {
    const sess = trackSession('t4-less-hist');
    const samplePath = path.join(tmpDir, 'less-hist.txt');
    const content = Array.from({ length: 80 }, (_, i) => `LESS-HIST-${String(i + 1).padStart(3, '0')}`).join('\n') + '\n';
    writeFileSync(samplePath, content);

    tmux('new-session', '-d', '-s', sess, '-x', '80', '-y', '24', '--', 'less', samplePath);
    await expect.poll(() => tmux('display-message', '-p', '-t', `=${sess}:`, '#{alternate_on} #{pane_current_command}').trim()).toBe('1 less');

    await loginAndAttach(page, sess);
    await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LESS-HIST-001'))).toBe(true);

    const sizeBefore = windowSizeOf(sess);
    let sizeChanged = false;
    let polling = true;
    const pollPromise = (async () => {
      while (polling) {
        if (windowSizeOf(sess) !== sizeBefore) sizeChanged = true;
        await sleep(15);
      }
    })();

    await page.locator('#historyBtn').click();
    await expect(page.locator('#copyView')).toBeVisible();
    await expect(page.locator('#copyText')).toContainText('LESS-HIST-001');
    await sleep(100);
    polling = false;
    await pollPromise;

    expect(sizeChanged, 'window size never changed during less history').toBe(false);
    expect(windowSizeOf(sess)).toBe(sizeBefore);

    await page.locator('#copyDoneBtn').click();
    await expect(page.locator('#copyView')).toBeHidden();
    killSessionSafe(sess);
  });

  expect(bad).toEqual([]);
  await context.close();
});

test('9. R2/R4: delayed history answer — loading state shown, typing while loading is not lost and view does not appear later', async () => {
  const sess = trackSession('t4-delay');
  const logFile = startScrollableRecorderSession(sess, tmpDir, 300);

  const context = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LINE-300'))).toBe(true);

  let releaseHistory = null;
  let historyRequested = false;
  await page.route('**/api/sessions/*/history*', async (route) => {
    historyRequested = true;
    await new Promise((resolve) => { releaseHistory = resolve; });
    await route.continue();
  });

  await page.locator('#historyBtn').click();
  await expect.poll(() => historyRequested).toBe(true);
  await expect(page.locator('#historyBtn')).toBeDisabled();
  await expect(page.locator('#copyView')).toBeVisible();
  await expect(page.locator('#copyText')).toHaveText('讀取中…');

  // Type while loading -> closes loading overlay, re-enables button, delivers exact bytes.
  await page.keyboard.type('loading中文');
  await expect(page.locator('#copyView')).toBeHidden();
  await expect(page.locator('#historyBtn')).toBeEnabled();
  const want = Buffer.from('loading中文', 'utf8');
  await waitFileLength(logFile, want.length);
  expect(readFileSync(logFile).equals(want)).toBe(true);

  // Now allow the delayed history response to arrive -> stale load dropped, view does NOT appear later.
  releaseHistory();
  await sleep(300);
  await expect(page.locator('#copyView')).toBeHidden();

  await page.unroute('**/api/sessions/*/history*');
  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

test('10. Compat: old server simulated by routes (list without id) uses GET for history', async () => {
  const sess = trackSession('t4-oldserver');
  startBash300Session(sess);

  const context = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  // Strip `id` from GET /api/sessions to simulate an old server.
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const list = await res.json();
    const stripped = list.map(({ name, windows, others }) => ({ name, windows, others }));
    await route.fulfill({ response: res, json: stripped });
  });

  const historyReqs = [];
  await page.route('**/api/sessions/*/history*', async (route) => {
    historyReqs.push({ method: route.request().method(), url: route.request().url() });
    await route.continue();
  });

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('DONE_300'))).toBe(true);

  await page.locator('#historyBtn').click();
  await expect(page.locator('#copyView')).toBeVisible();
  await expect(page.locator('#copyText')).toContainText('LINE-001');

  expect(historyReqs).toHaveLength(1);
  expect(historyReqs[0].method).toBe('GET');
  expect(historyReqs[0].url).not.toContain('id=');

  await page.unroute('**/api/sessions');
  await page.unroute('**/api/sessions/*/history*');
  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

test('11. R2: Enter, Backspace, Tab, Ctrl+C, Ctrl+A and Shift+Enter close view and deliver exact byte once', async () => {
  const sess = trackSession('t4-ctrlkeys');
  const logFile = startScrollableRecorderSession(sess, tmpDir, 300);

  const context = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LINE-300'))).toBe(true);
  const { x, y } = await termCenter(page);

  const cases = [
    ['Enter', 0x0d],
    ['Backspace', 0x7f],
    ['Tab', 0x09],
    ['Control+c', 0x03],
    ['Control+a', 0x01],
    ['Shift+Enter', 0x0a],
  ];

  let offset = 0;
  for (const [key, byte] of cases) {
    await test.step(`key ${key} -> 0x${byte.toString(16).padStart(2, '0')}`, async () => {
      await sleep(350);
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, -120);
      await expect(page.locator('#copyView')).toBeVisible();

      await page.keyboard.press(key);
      await expect(page.locator('#copyView')).toBeHidden();

      await waitFileLength(logFile, offset + 1, 5000);
      await sleep(120);
      const got = readFileSync(logFile).subarray(offset);
      expect(got.length, `${key} delivered exactly 1 byte (got ${got.toString('hex')})`).toBe(1);
      expect(got[0], `${key} byte value`).toBe(byte);
      offset += 1;
    });
  }

  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

// Which element has the focus: 'terminal' for xterm's hidden textarea, else id or tag.
const focused = (page) => page.evaluate(() => {
  const el = document.activeElement;
  return el.matches('#term .xterm-helper-textarea') ? 'terminal' : (el.id || el.tagName.toLowerCase());
});

const selectedText = (page) => page.evaluate(() => String(window.getSelection()));

const scrollTopOfView = (page) => page.evaluate(() => document.getElementById('copyText').scrollTop);

async function swipeDown(cdp, x, fromY, toY) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: fromY, id: 1 }] });
  for (let i = 1; i <= 8; i++) {
    const y = Math.round(fromY + ((toY - fromY) * i) / 8);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1 }] });
    await sleep(25);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

// Resolves once the view no longer moves.
async function viewStill(page) {
  let last = -1;
  await expect.poll(async () => {
    const top = await scrollTopOfView(page);
    const still = top === last;
    last = top;
    return still;
  }, { intervals: [150] }).toBe(true);
}

const PHONE = { viewport: { width: 412, height: 800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2.625 };

test('12. M1: a dialog that opens while the history is loading keeps the focus', async () => {
  const sess = trackSession('t4-dialog');
  const logFile = startScrollableRecorderSession(sess, tmpDir, 300);

  const context = await fullBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LINE-300'))).toBe(true);

  // A dialog is open when the history arrives.
  let release = null;
  await page.route('**/api/sessions/*/history*', async (route) => {
    await new Promise((resolve) => { release = resolve; });
    await route.continue();
  });
  await page.locator('#historyBtn').click();
  await expect.poll(() => Boolean(release)).toBe(true);
  await page.locator('#menuBtn').click();
  await page.locator('#sessList .sess', { hasText: sess }).getByRole('button', { name: '關閉' }).click();
  await expect(page.locator('#closeModal')).toBeVisible();
  const before = await focused(page);
  release();
  await expect(page.locator('#copyText')).toContainText('LINE-001');
  expect(await focused(page), 'dialog open').toBe(before);
  await page.locator('#closeCancel').click();
  await page.unroute('**/api/sessions/*/history*');

  expect(readFileSync(logFile).length, 'the program received nothing').toBe(0);
  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});

// N1: who has the focus after each way of using the scrolled view.
const DRAFT = 'please delete ';
const CARET = 7; // the cursor sits in the middle of the draft
const TYPED = 'ab中文'; // typed at the terminal

const viewText = (page) => page.locator('#copyText');

async function preCenter(page) {
  const box = await viewText(page).boundingBox();
  return { x: Math.round(box.x + 40), y: Math.round(box.y + box.height / 2) };
}

async function waitScrolledBelow(page, top) {
  await expect.poll(() => scrollTopOfView(page)).toBeLessThan(top);
}

// A drag selection with its automatic copy; 'outside' releases over the compose box.
async function dragSelect(page, outside) {
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await page.evaluate(() => {
    document.addEventListener('pointerup', () => { window.__selected = String(window.getSelection()); }, { capture: true, once: true });
  });
  const box = await viewText(page).boundingBox();
  await page.mouse.move(box.x + 10, box.y + 12);
  await page.mouse.down();
  let to = { x: box.x + 220, y: box.y + 42 };
  if (outside) {
    const cin = await page.locator('#cin').boundingBox();
    to = { x: cin.x + 100, y: cin.y + cin.height / 2 };
  }
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
  const selected = await page.evaluate(() => window.__selected);
  expect(selected, 'the drag selected text').toContain('LINE-');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { message: 'clipboard' }).toBe(selected);
}

// open: the view is opened before the action (by wheel or finger, which keep the focus).
const MOUSE_ACTIONS = [
  { name: 'wheel over the terminal opens the view', run: async ({ openView }) => openView() },
  { name: 'wheel inside the open view', open: true, run: async ({ page }) => {
    const before = await scrollTopOfView(page);
    const { x, y } = await preCenter(page);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -240);
    await waitScrolledBelow(page, before);
  } },
  { name: 'button 歷史', run: async ({ page }) => {
    await page.locator('#historyBtn').click();
    await expect(viewText(page)).toContainText('LINE-001');
  } },
  { name: 'click on the text of the view', open: true, run: async ({ page }) => {
    const { x, y } = await preCenter(page);
    await page.mouse.click(x, y);
  } },
  { name: 'click on the bar of the view', open: true, run: async ({ page }) => page.locator('#copyView .bar span').click() },
  { name: 'drag selection in the view', open: true, run: async ({ page }) => dragSelect(page, false) },
  { name: 'drag selection released outside the view', open: true, run: async ({ page }) => dragSelect(page, true) },
  { name: 'button 回到最新', open: true, run: async ({ page }) => {
    await page.locator('#copyDoneBtn').click();
    await expect(page.locator('#copyView')).toBeHidden();
  } },
  { name: 'closing by scrolling back to the bottom', open: true, run: async ({ page }) => {
    const { x, y } = await preCenter(page);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, 100_000);
    await expect(page.locator('#copyView')).toBeHidden();
  } },
];

const TOUCH_ACTIONS = [
  { name: 'finger scroll opens the view', run: async ({ openView }) => openView() },
  { name: 'finger scroll inside the view', open: true, run: async ({ page, swipe }) => {
    const before = await scrollTopOfView(page);
    await swipe('down');
    await waitScrolledBelow(page, before);
  } },
  { name: 'tap on the text of the view', open: true, run: async ({ page }) => {
    const { x, y } = await preCenter(page);
    await page.touchscreen.tap(x, y);
  } },
  { name: 'tap on the bar of the view', open: true, run: async ({ page }) => page.locator('#copyView .bar span').tap() },
  { name: 'button 歷史', run: async ({ page }) => {
    await page.locator('#historyBtn').tap();
    await expect(viewText(page)).toContainText('LINE-001');
  } },
  { name: 'button 回到最新', open: true, run: async ({ page }) => {
    await page.locator('#copyDoneBtn').tap();
    await expect(page.locator('#copyView')).toBeHidden();
  } },
  { name: 'closing by scrolling back to the bottom with the finger', open: true, run: async ({ page, swipe }) => {
    for (let i = 0; i < 10 && await page.locator('#copyView').isVisible(); i++) {
      await swipe('up');
      await sleep(250);
    }
    await expect(page.locator('#copyView')).toBeHidden();
  } },
];

test('13. N1: a press in the scrolled view leaves the focus where it was (draft in the compose box, or terminal)', async () => {
  test.setTimeout(300_000);
  const sess = trackSession('t4-focus-table');
  const logFile = startScrollableRecorderSession(sess, tmpDir, 300);
  const failures = [];

  for (const mode of ['mouse', 'touch']) {
    const touch = mode === 'touch';
    const context = await fullBrowser.newContext(touch ? PHONE
      : { viewport: { width: 1280, height: 800 }, permissions: ['clipboard-write', 'clipboard-read'] });
    await context.addInitScript(CSP_HOOK);
    const page = await context.newPage();
    const bad = watch(page);
    const cdp = touch ? await context.newCDPSession(page) : null;
    const press = (selector) => (touch ? page.locator(selector).tap() : page.locator(selector).click());

    for (const start of ['compose box', 'terminal']) {
      for (const action of touch ? TOUCH_ACTIONS : MOUSE_ACTIONS) {
        const name = `${mode} | focus in the ${start} | ${action.name}`;
        await test.step(name, async () => {
          try {
            await loginAndAttach(page, sess); // a fresh page: nothing is left of the combination before
            await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LINE-300'))).toBe(true);
            const { box, x, y } = await termCenter(page);
            const swipe = async (dir) => {
              const ends = [Math.round(box.y + 60), Math.round(box.y + box.height - 30)];
              await swipeDown(cdp, x, ...(dir === 'down' ? ends : ends.reverse()));
              await viewStill(page).catch(() => {});
            };
            const openView = async () => {
              if (touch) await swipe('down');
              else {
                await page.mouse.move(x, y);
                await page.mouse.wheel(0, -240);
              }
              await expect(viewText(page)).toContainText('LINE-001');
              await viewStill(page);
            };

            if (start === 'compose box') {
              await press('#cin');
              await page.locator('#cin').fill(DRAFT);
              await page.locator('#cin').evaluate((el, at) => el.setSelectionRange(at, at), CARET);
              expect(await focused(page)).toBe('cin');
            } else {
              await press('#term');
              await expect.poll(() => focused(page)).toBe('terminal');
            }
            const offset = readFileSync(logFile).length;
            const received = () => readFileSync(logFile).subarray(offset).toString('utf8');
            if (action.open) await openView();

            await action.run({ page, openView, swipe });
            await sleep(200); // the next text is typed by a person, not in the same instant as the release

            if (start === 'compose box') {
              await page.keyboard.type('XY\n');
              await sleep(250);
              expect({ focus: await focused(page), draft: await page.locator('#cin').inputValue(), program: received() })
                .toEqual({ focus: 'cin', draft: `${DRAFT.slice(0, CARET)}XY\n${DRAFT.slice(CARET)}`, program: '' });
              expect(await page.locator('#cin').evaluate((el) => el.selectionStart)).toBe(CARET + 3);
            } else {
              await page.keyboard.type(TYPED);
              await expect.poll(received, { timeout: 3000 }).toBe(TYPED);
              await sleep(150);
              expect(received()).toBe(TYPED);
              await expect(page.locator('#cin')).toHaveValue('');
            }
            console.log(`N1 pass  ${name}`);
          } catch (e) {
            const why = String(e.message).replace(/\x1b\[[0-9;]*m/g, '').split('\n').slice(0, 12).join(' / ');
            console.log(`N1 FAIL  ${name}: ${why}`);
            failures.push(name);
          }
        });
      }
    }
    expect(bad).toEqual([]);
    await context.close();
  }

  expect(failures).toEqual([]);
  killSessionSafe(sess);
});

test('14. m4 touch: with no field focused a tap in the view focuses the terminal; a tap on a selection only clears it', async () => {
  const sess = trackSession('t4-tap');
  const logFile = startScrollableRecorderSession(sess, tmpDir, 300);

  const context = await fullBrowser.newContext(PHONE);
  await context.addInitScript(CSP_HOOK);
  const page = await context.newPage();
  const bad = watch(page);
  const cdp = await context.newCDPSession(page);
  const view = page.locator('#copyView');

  await loginAndAttach(page, sess);
  await expect.poll(async () => (await rowsOf(page)).some((r) => r.includes('LINE-300'))).toBe(true);

  await page.locator('#historyBtn').tap();
  await expect(page.locator('#copyText')).toContainText('LINE-001');
  const box = await page.locator('#copyText').boundingBox();
  const x = Math.round(box.x + 30);
  const y = Math.round(box.y + box.height / 2);

  await page.touchscreen.tap(x, y);
  await expect.poll(() => focused(page)).toBe('terminal');
  await expect(view).toBeVisible();
  await cdp.send('Input.insertText', { text: '中文聽寫完整送達' });
  await expect(view).toBeHidden();
  const want = Buffer.from('中文聽寫完整送達', 'utf8');
  await waitFileLength(logFile, want.length);
  expect(readFileSync(logFile).equals(want)).toBe(true);

  await page.evaluate(() => document.activeElement.blur());
  await page.locator('#historyBtn').tap();
  await expect(page.locator('#copyText')).toContainText('LINE-001');

  // A tap that only clears a selection: with nothing focused before, nothing is focused;
  // with the compose box focused before, it gets the focus back. Headless Chromium selects
  // nothing on a long press, so the selection a long press leaves is made here.
  const selectInView = () => page.evaluate(() => {
    const range = document.createRange();
    const node = document.getElementById('copyText').firstChild;
    range.setStart(node, 0);
    range.setEnd(node, 8);
    window.getSelection().removeAllRanges(); // addRange is ignored while a caret range exists
    window.getSelection().addRange(range);
  });
  const tapToClear = async () => {
    await selectInView();
    expect(await selectedText(page)).not.toBe('');
    await page.touchscreen.tap(Math.round(box.x + box.width - 20), y + 80);
    await expect.poll(() => selectedText(page)).toBe('');
    await expect(view).toBeVisible();
  };
  await page.evaluate(() => document.activeElement.blur());
  await tapToClear();
  expect(await focused(page), 'tap that cleared a selection').toBe('body');

  await page.locator('#cin').tap();
  await selectInView();
  expect(await focused(page), 'the compose box is focused when the press starts').toBe('cin');
  await tapToClear();
  expect(await focused(page), 'tap that cleared a selection, from the compose box').toBe('cin');

  expect(readFileSync(logFile).equals(want), 'the taps sent nothing').toBe(true);
  expect(bad).toEqual([]);
  await context.close();
  killSessionSafe(sess);
});
