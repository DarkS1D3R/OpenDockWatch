const test = require('node:test');
const assert = require('node:assert/strict');

let m;
test.before(async () => {
  m = await import('../public/js/lib/apiTokens.js');
});

const fmt = (ts) => `t${ts}`;

test('formatTokenRow shows the prefix, "never" for unused and active status', () => {
  const row = m.formatTokenRow(
    { id: 3, name: 'central', scope: 'admin', prefix: 'abcd1234', createdAt: 10, lastUsedAt: null, revokedAt: null },
    fmt
  );
  assert.deepEqual(row, {
    id: 3,
    name: 'central',
    scope: 'admin',
    prefix: 'odw_abcd1234…',
    created: 't10',
    lastUsed: 'never',
    status: 'active',
    revoked: false,
  });
});

test('formatTokenRow marks a revoked token and formats its last use', () => {
  const row = m.formatTokenRow({ id: 1, name: 'x', scope: 'read', prefix: 'zzzzzzzz', createdAt: 1, lastUsedAt: 5, revokedAt: 9 }, fmt);
  assert.equal(row.status, 'revoked');
  assert.equal(row.revoked, true);
  assert.equal(row.lastUsed, 't5');
});

test('every scope has an explanation', () => {
  for (const s of m.TOKEN_SCOPES) assert.ok(m.SCOPE_HELP[s].length > 10);
});
