// Classic (non-module) script, loaded synchronously in <head> after style.css, so the saved theme is
// applied before first paint. Keep in sync with theme.mjs (THEME_KEY, theme-color values).
(function () {
  var theme = 'dark';
  try {
    if (window.localStorage.getItem('wt.theme') === 'light') theme = 'light';
  } catch (e) { /* storage unavailable: stay dark */ }
  document.documentElement.setAttribute('data-theme', theme);
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#f3f3f3' : '#1e1e1e');
})();
