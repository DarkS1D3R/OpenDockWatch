const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const docker = require('../server/docker');
const { HISTORY_RANGES } = require('../server/historyRanges');
const { VALID_VIEWS } = require('../server/views');

// Two tables forked between server (CommonJS) and public/js/** (native ES modules, no build step
// to share a single file across that boundary) - each pair kept identical here instead of by hand,
// the same "written down and enforced" pattern as test/logger.test.js's no-console scan or
// test/db.test.js's cleared_at filter check.
test('byte-unit table stays identical between server and client', async () => {
  const format = await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'format.js')));
  assert.deepEqual(docker.BYTE_UNIT_MULT, format.MEM_UNIT_BYTES);
});

test('history range slots stay derived from HISTORY_RANGES', async () => {
  const { HISTORY_RANGE_SLOTS } = await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'constants.js')));
  assert.deepEqual(Object.keys(HISTORY_RANGE_SLOTS).sort(), Object.keys(HISTORY_RANGES).sort());
  for (const [key, slots] of Object.entries(HISTORY_RANGE_SLOTS)) {
    const { sinceMs, bucketMs } = HISTORY_RANGES[key];
    assert.equal(slots, sinceMs / bucketMs, `${key}: HISTORY_RANGE_SLOTS should be sinceMs/bucketMs`);
  }
});

// A drifting bucket width here doesn't throw - alignSlots just places every sample at the wrong
// slot, which reads as a plausible-looking chart, so the pair is asserted rather than eyeballed.
test('history range bucket widths stay identical to HISTORY_RANGES', async () => {
  const { HISTORY_RANGE_BUCKET_MS } = await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'constants.js')));
  assert.deepEqual(Object.keys(HISTORY_RANGE_BUCKET_MS).sort(), Object.keys(HISTORY_RANGES).sort());
  for (const [key, bucketMs] of Object.entries(HISTORY_RANGE_BUCKET_MS)) {
    assert.equal(bucketMs, HISTORY_RANGES[key].bucketMs, `${key}: HISTORY_RANGE_BUCKET_MS should match HISTORY_RANGES`);
  }
});

// A view the server accepts but the select never offers can't be chosen; the reverse 400s on Save.
test('the default-tab choices stay identical between server and client', async () => {
  const { VIEWS } = await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'constants.js')));
  assert.deepEqual(
    VIEWS.map((v) => v.value),
    [...VALID_VIEWS]
  );
});

// A rule missing client-side can't be picked for a route; one missing server-side 400s on Save.
// Reads alerts.js's list from source: requiring alerts.js would open the database.
test('the alert rules a webhook route can filter on stay identical between server and client', async () => {
  const { ALERT_RULES } = await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'constants.js')));
  const source = require('fs').readFileSync(path.join(__dirname, '..', 'server', 'alerts.js'), 'utf8');
  const block = source.match(/const ALERT_RULES = \[([\s\S]*?)\];/);
  assert.ok(block, 'ALERT_RULES is no longer a literal array in server/alerts.js - update this test');
  const serverRules = [...block[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual(
    ALERT_RULES.map((r) => r.value),
    serverRules
  );
});

// A scope missing from the select can't be chosen; one missing server-side 400s on create. The CLI
// carries its own copy because loading server/apiTokens.js would open the database. Read from source.
test('the API token scopes stay identical between server, client and CLI', async () => {
  const { TOKEN_SCOPES, SCOPE_HELP } = await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'lib', 'apiTokens.js')));
  const fromSource = (file) => {
    const source = require('fs').readFileSync(path.join(__dirname, '..', file), 'utf8');
    const block = source.match(/const SCOPES = \[([\s\S]*?)\];/);
    assert.ok(block, `SCOPES is no longer a literal array in ${file} - update this test`);
    return [...block[1].matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
  };
  assert.deepEqual(TOKEN_SCOPES, fromSource('server/apiTokens.js'));
  assert.deepEqual(TOKEN_SCOPES, fromSource('scripts/create-token.js'));
  assert.deepEqual(Object.keys(SCOPE_HELP), TOKEN_SCOPES);
});
