// The log viewer's text-size preference: one CSS custom property (--log-font-size) on the root that
// every .log-view reads, stored per browser like logTheme.js's colours. Kept separate from the colour
// pair so "Follow app theme" (which clears the colours) doesn't also reset the size.
// See docs/architecture/frontend.md "Log viewer colours".

const STORAGE_KEY = 'odw:logFontSize';

// From the app's type scale (test/typeScale.test.js), stopping where a log line stops fitting a pane.
export const LOG_FONT_SIZES = [11, 12, 13, 14, 16];
export const DEFAULT_LOG_FONT_SIZE = 12;

// Validated on the way out: anything not in the list (a hand-edited entry, a removed size) is the default.
export function normalizeLogFontSize(raw) {
  const n = Number(raw);
  return LOG_FONT_SIZES.includes(n) ? n : DEFAULT_LOG_FONT_SIZE;
}

export function loadLogFontSize() {
  try {
    return normalizeLogFontSize(localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_LOG_FONT_SIZE;
  }
}

export function saveLogFontSize(size) {
  const normalized = normalizeLogFontSize(size);
  try {
    localStorage.setItem(STORAGE_KEY, String(normalized));
  } catch {
    /* localStorage unavailable or full - the preference just won't survive a reload */
  }
  return normalized;
}

export function applyLogFontSize(size) {
  const normalized = normalizeLogFontSize(size);
  document.documentElement.style.setProperty('--log-font-size', `${normalized}px`);
  return normalized;
}
