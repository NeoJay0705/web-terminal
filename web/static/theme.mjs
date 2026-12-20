// Dark / light theme helpers (pure; storage and document are injected for tests).
// Stored per device in localStorage; nothing is sent to the server.
export const THEME_KEY = 'wt.theme';
export const THEMES = ['dark', 'light'];

const THEME_COLORS = { dark: '#1e1e1e', light: '#f3f3f3' };

// xterm themes. dark is exactly what the app used before themes existed.
const TERM_DARK = { background: '#1e1e1e', foreground: '#d4d4d4' };
// VS Code Light terminal palette.
const TERM_LIGHT = {
  background: '#ffffff',
  foreground: '#333333',
  cursor: '#333333',
  cursorAccent: '#ffffff',
  selectionBackground: '#add6ff',
  black: '#000000',
  red: '#cd3131',
  green: '#00bc00',
  yellow: '#949800',
  blue: '#0451a5',
  magenta: '#bc05bc',
  cyan: '#0598bc',
  white: '#555555',
  brightBlack: '#666666',
  brightRed: '#cd3131',
  brightGreen: '#14ce14',
  brightYellow: '#b5ba00',
  brightBlue: '#0451a5',
  brightMagenta: '#bc05bc',
  brightCyan: '#0598bc',
  brightWhite: '#a5a5a5',
};

function defaultStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

export function normalizeTheme(t) {
  return t === 'light' ? 'light' : 'dark';
}

// Never throws; missing / invalid / unreadable -> 'dark'.
export function loadTheme(storage) {
  try {
    const st = storage === undefined ? defaultStorage() : storage;
    if (!st) return 'dark';
    return normalizeTheme(st.getItem(THEME_KEY));
  } catch {
    return 'dark';
  }
}

export function saveTheme(storage, t) {
  try {
    const st = storage === undefined ? defaultStorage() : storage;
    if (st) st.setItem(THEME_KEY, normalizeTheme(t));
  } catch { /* ignore */ }
}

export function nextTheme(t) {
  return normalizeTheme(t) === 'dark' ? 'light' : 'dark';
}

// Fresh object each call (xterm may keep a reference).
export function termTheme(t) {
  return { ...(normalizeTheme(t) === 'light' ? TERM_LIGHT : TERM_DARK) };
}

export function themeColor(t) {
  return THEME_COLORS[normalizeTheme(t)];
}

// Sets <html data-theme>, <meta name="theme-color"> and (if given) the live xterm theme.
export function applyTheme(t, { doc, term } = {}) {
  const theme = normalizeTheme(t);
  const d = doc === undefined ? globalThis.document : doc;
  if (d) {
    if (d.documentElement) d.documentElement.dataset.theme = theme;
    const meta = d.querySelector ? d.querySelector('meta[name="theme-color"]') : null;
    if (meta) meta.setAttribute('content', themeColor(theme));
  }
  if (term && term.options) term.options.theme = termTheme(theme);
  return theme;
}
