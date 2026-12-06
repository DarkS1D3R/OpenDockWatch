const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Every font-size in style.css comes from one scale. Rationale and the two exemptions:
// docs/architecture/frontend.md "Type scale".
const SCALE = new Set([11, 12, 13, 14, 16, 20, 26]);

// Log pane header controls: their widths feed the measured @container log-panel breakpoints, so
// changing a size means re-measuring them. Matched by exact selector.
const LOG_HEADER_EXEMPT = [
  '.log-status-badge',
  '.log-paused-badge',
  '.log-filter-icon',
  '.filter-clear-btn',
  '.log-download-btn .btn-icon',
  '.log-pause-btn .btn-icon',
  '.search-hits-box',
  '.search-hits-btn',
  '.log-level-toggle button',
  '.log-pane-main-btn',
];
// Flow node labels and service badges live in graph space (scale with zoom, mirrored by svgExport.js).
const GRAPH_SPACE = ['.cy-node', '.svc-badge'];

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

// Every rule body with its selector list; inner rules of @media/@container match too because the
// prelude of a rule cannot cross a '{'.
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selectors: m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' ')),
  body: m[2],
}));

const isExempt = (selectors) => selectors.every((s) => GRAPH_SPACE.some((g) => s.includes(g)) || LOG_HEADER_EXEMPT.includes(s));

test('every font-size in style.css is on the type scale', () => {
  const violations = [];
  let checked = 0;
  for (const { selectors, body } of rules) {
    for (const m of body.matchAll(/font-size:\s*([\d.]+)px/g)) {
      checked++;
      if (!SCALE.has(Number(m[1])) && !isExempt(selectors)) violations.push(`${selectors.join(', ')}: ${m[1]}px`);
    }
  }
  assert.ok(checked > 20, 'parsed suspiciously few font-size declarations');
  assert.deepEqual(violations, [], `font-size off the scale [${[...SCALE].join(', ')}]px`);
});

test('the log header exemption list has no stale entries', () => {
  const known = new Set(rules.flatMap((r) => r.selectors));
  const stale = LOG_HEADER_EXEMPT.filter((s) => !known.has(s));
  assert.deepEqual(stale, [], 'exempt selectors that no longer exist in style.css');
});
