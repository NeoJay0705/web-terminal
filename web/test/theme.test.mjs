import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  THEME_KEY,
  applyTheme,
  loadTheme,
  nextTheme,
  normalizeTheme,
  saveTheme,
  termTheme,
  themeColor,
} from '../static/theme.mjs';

function memStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
  };
}

const throwingStorage = {
  getItem() { throw new Error('denied'); },
  setItem() { throw new Error('denied'); },
};

test('THEME_KEY is wt.theme', () => {
  assert.equal(THEME_KEY, 'wt.theme');
});

test('loadTheme: missing key -> dark', () => {
  assert.equal(loadTheme(memStorage()), 'dark');
});

test('loadTheme: invalid value -> dark; light kept', () => {
  assert.equal(loadTheme(memStorage({ [THEME_KEY]: 'blue' })), 'dark');
  assert.equal(loadTheme(memStorage({ [THEME_KEY]: '' })), 'dark');
  assert.equal(loadTheme(memStorage({ [THEME_KEY]: 'light' })), 'light');
  assert.equal(normalizeTheme(undefined), 'dark');
  assert.equal(normalizeTheme('LIGHT'), 'dark');
});

test('loadTheme / saveTheme: throwing storage never throws and yields dark', () => {
  assert.doesNotThrow(() => saveTheme(throwingStorage, 'light'));
  assert.equal(loadTheme(throwingStorage), 'dark');
});

test('loadTheme / saveTheme: null storage and unavailable global storage -> dark, no throw', () => {
  assert.equal(loadTheme(null), 'dark');
  assert.doesNotThrow(() => saveTheme(null, 'light'));
  // Node has no globalThis.localStorage by default -> storage undefined falls back safely
  assert.doesNotThrow(() => saveTheme(undefined, 'light'));
  assert.ok(['dark', 'light'].includes(loadTheme(undefined)));
});

test('saveTheme then loadTheme round-trip; invalid saved as dark', () => {
  const st = memStorage();
  saveTheme(st, 'light');
  assert.equal(st.getItem(THEME_KEY), 'light');
  assert.equal(loadTheme(st), 'light');
  saveTheme(st, 'dark');
  assert.equal(loadTheme(st), 'dark');
  saveTheme(st, 'garbage');
  assert.equal(st.getItem(THEME_KEY), 'dark');
});

test('nextTheme toggles', () => {
  assert.equal(nextTheme('dark'), 'light');
  assert.equal(nextTheme('light'), 'dark');
  assert.equal(nextTheme('bogus'), 'light'); // invalid is dark
});

test('termTheme(dark) is exactly the pre-theme object', () => {
  assert.deepEqual(termTheme('dark'), { background: '#1e1e1e', foreground: '#d4d4d4' });
  assert.deepEqual(termTheme('nope'), { background: '#1e1e1e', foreground: '#d4d4d4' });
});

test('termTheme(light): white bg, #333 fg, all 16 ANSI colors; returns a fresh object', () => {
  const t = termTheme('light');
  assert.equal(t.background, '#ffffff');
  assert.equal(t.foreground, '#333333');
  const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  for (const n of names) {
    const bright = 'bright' + n[0].toUpperCase() + n.slice(1);
    assert.match(t[n], /^#[0-9a-f]{6}$/, n);
    assert.match(t[bright], /^#[0-9a-f]{6}$/, bright);
  }
  t.background = '#000000';
  assert.equal(termTheme('light').background, '#ffffff');
});

test('themeColor', () => {
  assert.equal(themeColor('dark'), '#1e1e1e');
  assert.equal(themeColor('light'), '#f3f3f3');
  assert.equal(themeColor('x'), '#1e1e1e');
});

function fakeDoc() {
  const attrs = {};
  const meta = { setAttribute: (k, v) => { attrs[k] = v; } };
  const doc = {
    documentElement: { dataset: {} },
    querySelector: (sel) => (sel === 'meta[name="theme-color"]' ? meta : null),
  };
  return { doc, attrs };
}

test('applyTheme sets data-theme, meta theme-color and term.options.theme', () => {
  const { doc, attrs } = fakeDoc();
  const term = { options: {} };
  applyTheme('light', { doc, term });
  assert.equal(doc.documentElement.dataset.theme, 'light');
  assert.equal(attrs.content, '#f3f3f3');
  assert.deepEqual(term.options.theme, termTheme('light'));
  applyTheme('dark', { doc, term });
  assert.equal(doc.documentElement.dataset.theme, 'dark');
  assert.equal(attrs.content, '#1e1e1e');
  assert.deepEqual(term.options.theme, { background: '#1e1e1e', foreground: '#d4d4d4' });
});

test('applyTheme without term / without meta does not throw', () => {
  const doc = { documentElement: { dataset: {} }, querySelector: () => null };
  assert.doesNotThrow(() => applyTheme('light', { doc }));
  assert.equal(doc.documentElement.dataset.theme, 'light');
});
