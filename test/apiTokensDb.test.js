const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_DB_PATH = path.join(os.tmpdir(), `opendockwatch-apitokens-db-test-${process.pid}.db`);
process.env.OPENDOCKWATCH_DB_PATH = TEST_DB_PATH;

const db = require('../server/db');
const { hashToken } = require('../server/apiTokens');

test.after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(TEST_DB_PATH + suffix, { force: true });
});

test('createApiToken returns the plaintext once; list shows metadata and never a hash', () => {
  const { id, token } = db.createApiToken({ name: 'central', scope: 'admin', createdBy: 'alice' });
  assert.match(token, /^odw_[A-Za-z0-9_-]{43}$/);
  const row = db.listApiTokens().find((r) => r.id === id);
  assert.equal(row.name, 'central');
  assert.equal(row.scope, 'admin');
  assert.equal(row.createdBy, 'alice');
  assert.equal(row.prefix, token.slice(4, 12));
  assert.equal(row.lastUsedAt, null);
  assert.equal(row.revokedAt, null);
  const dump = JSON.stringify(db.listApiTokens());
  assert.ok(!dump.includes(token));
  assert.ok(!dump.includes(hashToken(token)));
  assert.ok(!Object.keys(row).some((k) => /hash/i.test(k)));
});

test('findActiveTokenByHash finds by hash and returns no hash or plaintext', () => {
  const { id, token } = db.createApiToken({ name: 'finder', scope: 'logs' });
  assert.deepEqual(db.findActiveTokenByHash(hashToken(token)), { id, name: 'finder', scope: 'logs' });
  assert.equal(db.findActiveTokenByHash(hashToken('odw_nope')), null);
});

test('revokeApiToken keeps the row, hides it from lookup, and reports whether it changed anything', () => {
  const { id, token } = db.createApiToken({ name: 'doomed', scope: 'read' });
  assert.equal(db.revokeApiToken(id), true);
  assert.equal(db.findActiveTokenByHash(hashToken(token)), null);
  const row = db.listApiTokens().find((r) => r.id === id);
  assert.ok(row.revokedAt > 0);
  assert.equal(db.revokeApiToken(id), false, 'already revoked');
  assert.equal(db.revokeApiToken(999999999), false, 'unknown id');
});

test('touchApiToken sets last_used_at', () => {
  const { id } = db.createApiToken({ name: 'toucher', scope: 'read' });
  db.touchApiToken(id, 1234567);
  assert.equal(db.listApiTokens().find((r) => r.id === id).lastUsedAt, 1234567);
});

test('the hash lookup and the list are index walks with no temp b-tree', () => {
  const lookup = db.client
    .prepare(`EXPLAIN QUERY PLAN SELECT id, name, scope FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL`)
    .all('x');
  const lookupPlan = lookup.map((r) => r.detail).join(' | ');
  assert.match(lookupPlan, /USING (COVERING )?INDEX sqlite_autoindex_api_tokens_1/);
  assert.doesNotMatch(lookupPlan, /SCAN/);
  const list = db.client.prepare(`EXPLAIN QUERY PLAN SELECT id FROM api_tokens ORDER BY id DESC`).all();
  assert.doesNotMatch(list.map((r) => r.detail).join(' | '), /TEMP B-TREE/);
});

test('token_hash is unique', () => {
  const { token } = db.createApiToken({ name: 'a', scope: 'read' });
  assert.throws(() =>
    db.client
      .prepare(`INSERT INTO api_tokens (name, scope, token_hash, token_prefix, created_at) VALUES ('b', 'read', ?, 'x', 1)`)
      .run(hashToken(token))
  );
});
