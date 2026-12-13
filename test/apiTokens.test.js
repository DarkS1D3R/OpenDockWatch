const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// apiTokens.js loads db.js, so keep the real data/ database out of it (see test/db.test.js).
const TEST_DB_PATH = path.join(os.tmpdir(), `opendockwatch-apitokens-test-${process.pid}.db`);
process.env.OPENDOCKWATCH_DB_PATH = TEST_DB_PATH;

const t = require('../server/apiTokens');
const db = require('../server/db');

test.after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(TEST_DB_PATH + suffix, { force: true });
});

test('generateToken: odw_ + 43 base64url chars, distinct each time', () => {
  const a = t.generateToken();
  const b = t.generateToken();
  assert.match(a.token, /^odw_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a.token, b.token);
  assert.equal(a.prefix, a.token.slice(4, 12));
  assert.equal(a.prefix.length, 8);
});

test('hashToken is the SHA-256 hex of the full token, and generateToken agrees', () => {
  const { token, hash } = t.generateToken();
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(t.hashToken(token), hash);
  assert.equal(t.hashToken('odw_x'), require('crypto').createHash('sha256').update('odw_x').digest('hex'));
});

test('hasScope ranks read < logs < admin and rejects unknown scopes', () => {
  assert.ok(t.hasScope('read', 'read'));
  assert.ok(!t.hasScope('read', 'logs'));
  assert.ok(!t.hasScope('read', 'admin'));
  assert.ok(t.hasScope('logs', 'read'));
  assert.ok(t.hasScope('logs', 'logs'));
  assert.ok(!t.hasScope('logs', 'admin'));
  assert.ok(t.hasScope('admin', 'read') && t.hasScope('admin', 'logs') && t.hasScope('admin', 'admin'));
  assert.ok(!t.hasScope('root', 'read'));
  assert.ok(!t.hasScope('admin', 'root'));
});

test('parseBearer accepts only a well-formed token', () => {
  const { token } = t.generateToken();
  assert.equal(t.parseBearer(`Bearer ${token}`), token);
  assert.equal(t.parseBearer(`bearer ${token}`), token);
  for (const bad of [
    undefined,
    '',
    'Bearer',
    'Bearer ',
    token,
    `Basic ${token}`,
    `Bearer ${token}x`,
    `Bearer ${token.slice(0, -1)}`,
    `Bearer ${token.replace('odw_', 'odx_')}`,
    `Bearer ${token.slice(0, -1)}!`,
    `Bearer ${token} extra`,
    `Bearer  ${token}`,
  ]) {
    assert.equal(t.parseBearer(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
});

test('a malformed token never reaches the database lookup', () => {
  const original = db.findActiveTokenByHash;
  let lookups = 0;
  db.findActiveTokenByHash = (...args) => (lookups++, original(...args));
  try {
    const [, authenticate] = t.requireApiToken('read');
    const res = {
      headers: {},
      set(k, v) {
        this.headers[k] = v;
        return this;
      },
      status(c) {
        this.code = c;
        return this;
      },
      json() {
        return this;
      },
    };
    authenticate({ get: () => 'Bearer not-a-token', ip: '127.0.0.1', path: '/token' }, res, () => assert.fail('next must not run'));
    assert.equal(res.code, 401);
    assert.equal(res.headers['WWW-Authenticate'], 'Bearer');
    assert.equal(lookups, 0);
  } finally {
    db.findActiveTokenByHash = original;
  }
});

test('requireApiToken refuses an unknown scope at construction', () => {
  assert.throws(() => t.requireApiToken('root'));
});

test('createTouchThrottle writes at most once per interval per token', () => {
  const writes = [];
  const touch = t.createTouchThrottle((id, ts) => writes.push([id, ts]), 60_000);
  assert.equal(touch(1, 1000), true);
  assert.equal(touch(1, 30_000), false);
  assert.equal(touch(1, 60_999), false);
  assert.equal(touch(2, 31_000), true, 'another token has its own window');
  assert.equal(touch(1, 61_000), true);
  assert.deepEqual(writes, [
    [1, 1000],
    [2, 31_000],
    [1, 61_000],
  ]);
});
