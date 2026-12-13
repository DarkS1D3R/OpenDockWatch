const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let lib;
before(async () => {
  lib = await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'lib', 'logFontSize.js')));
});

// Minimal stand-ins for the two browser globals the module touches.
let store;
let rootProps;
beforeEach(() => {
  store = new Map();
  rootProps = {};
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  globalThis.document = { documentElement: { style: { setProperty: (k, v) => (rootProps[k] = v) } } };
});

test('every offered size is on the app type scale (test/typeScale.test.js)', () => {
  const SCALE = new Set([11, 12, 13, 14, 16, 20, 26]);
  for (const s of lib.LOG_FONT_SIZES) assert.ok(SCALE.has(s), `${s}px is off the type scale`);
  assert.ok(lib.LOG_FONT_SIZES.includes(lib.DEFAULT_LOG_FONT_SIZE));
});

test('normalizeLogFontSize keeps listed sizes and degrades anything else to the default', () => {
  assert.equal(lib.normalizeLogFontSize(14), 14);
  assert.equal(lib.normalizeLogFontSize('16'), 16);
  for (const junk of [null, undefined, '', 'big', 15, 0, -12, '12px', 1e9]) {
    assert.equal(lib.normalizeLogFontSize(junk), lib.DEFAULT_LOG_FONT_SIZE, `accepted ${junk}`);
  }
});

test('load returns the default until a size is saved, then the saved size', () => {
  assert.equal(lib.loadLogFontSize(), lib.DEFAULT_LOG_FONT_SIZE);
  assert.equal(lib.saveLogFontSize(14), 14);
  assert.equal(lib.loadLogFontSize(), 14);
});

test('a hand-edited stored value is validated on the way out', () => {
  store.set('odw:logFontSize', '72');
  assert.equal(lib.loadLogFontSize(), lib.DEFAULT_LOG_FONT_SIZE);
});

test('save refuses an unlisted size rather than storing it', () => {
  assert.equal(lib.saveLogFontSize(99), lib.DEFAULT_LOG_FONT_SIZE);
  assert.equal(store.get('odw:logFontSize'), String(lib.DEFAULT_LOG_FONT_SIZE));
});

test('storage that throws falls back to the default instead of breaking the page', () => {
  globalThis.localStorage = {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
  };
  assert.equal(lib.loadLogFontSize(), lib.DEFAULT_LOG_FONT_SIZE);
  assert.equal(lib.saveLogFontSize(13), 13);
});

test('apply sets --log-font-size on the root, normalized', () => {
  lib.applyLogFontSize(16);
  assert.equal(rootProps['--log-font-size'], '16px');
  lib.applyLogFontSize('nope');
  assert.equal(rootProps['--log-font-size'], `${lib.DEFAULT_LOG_FONT_SIZE}px`);
});
