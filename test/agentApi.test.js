const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

// Its own file because AGENT_ENABLED is read when server/index.js loads, and node --test gives
// each file a fresh process. test/index.test.js covers the disabled case.
process.env.AGENT_ENABLED = 'true';
const ADMIN_USER = 'agent-test-admin';
const ADMIN_PASSWORD = 'agent-test-admin-pw';
const VIEWER_USER = 'agent-test-viewer';
const VIEWER_PASSWORD = 'agent-test-viewer-pw';
process.env.AUTH_USER = ADMIN_USER;
process.env.AUTH_PASS_HASH = bcrypt.hashSync(ADMIN_PASSWORD, 4);
process.env.VIEWER_USER = VIEWER_USER;
process.env.VIEWER_PASS_HASH = bcrypt.hashSync(VIEWER_PASSWORD, 4);
process.env.SESSION_SECRET = 'agent-test-session-secret';
const TEST_DB_PATH = path.join(os.tmpdir(), `opendockwatch-agent-test-${process.pid}.db`);
process.env.OPENDOCKWATCH_DB_PATH = TEST_DB_PATH;

const request = require('supertest');
const { app } = require('../server/index');
const db = require('../server/db');
const { failureLimiter } = require('../server/apiTokens');

test.after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(TEST_DB_PATH + suffix, { force: true });
});

test.beforeEach(() => {
  failureLimiter.resetKey('::ffff:127.0.0.1');
  failureLimiter.resetKey('127.0.0.1');
});

async function loginAs(username, password) {
  const agent = request.agent(app);
  const res = await agent.post('/login').send({ username, password });
  assert.equal(res.status, 200);
  return agent;
}

async function mintToken(admin, scope, name = `t-${scope}`) {
  const res = await admin.post('/api/api-tokens').send({ name, scope });
  assert.equal(res.status, 201);
  return res.body;
}

test('management routes are admin-only, including the GET', async () => {
  const viewer = await loginAs(VIEWER_USER, VIEWER_PASSWORD);
  assert.equal((await viewer.get('/api/api-tokens')).status, 403);
  assert.equal((await viewer.post('/api/api-tokens').send({ name: 'x', scope: 'read' })).status, 403);
  assert.equal((await viewer.post('/api/api-tokens/1/revoke')).status, 403);
  assert.equal((await request(app).get('/api/api-tokens')).status, 401);
  assert.equal(db.listApiTokens().length, 0, 'a refused create must not write');
});

test('create returns the token once and the list never contains it', async () => {
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  const created = await mintToken(admin, 'logs', '  central  ');
  assert.equal(created.name, 'central');
  assert.equal(created.scope, 'logs');
  assert.match(created.token, /^odw_[A-Za-z0-9_-]{43}$/);
  const list = await admin.get('/api/api-tokens');
  assert.equal(list.status, 200);
  const row = list.body.find((r) => r.id === created.id);
  assert.equal(row.name, 'central');
  assert.equal(row.prefix, created.token.slice(4, 12));
  const dump = JSON.stringify(list.body);
  assert.ok(!dump.includes(created.token));
  assert.ok(!/hash/i.test(dump));
});

test('create validates name and scope', async () => {
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  for (const body of [
    {},
    { scope: 'read' },
    { name: '   ', scope: 'read' },
    { name: 'x'.repeat(65), scope: 'read' },
    { name: 42, scope: 'read' },
    { name: 'ok' },
    { name: 'ok', scope: 'root' },
    { name: 'ok', scope: ['read'] },
  ]) {
    const res = await admin.post('/api/api-tokens').send(body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal((await admin.post('/api/api-tokens').send({ name: 'x'.repeat(64), scope: 'read' })).status, 201);
});

test('create and revoke write audit rows that the manual-action counters cannot match', async () => {
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  const { id } = await mintToken(admin, 'read', 'audited');
  assert.equal((await admin.post(`/api/api-tokens/${id}/revoke`)).status, 200);
  const rows = db.getAuditLog(null, { limit: 50 }).filter((r) => r.container_name === 'audited');
  assert.deepEqual(rows.map((r) => r.action).sort(), ['api_token_create', 'api_token_revoke']);
  for (const r of rows) {
    assert.equal(r.username, ADMIN_USER);
    assert.equal(r.container_id, null);
    assert.equal(r.result, 'ok');
  }
  assert.equal(db.countManualStopsSince('app', 'audited', 0), 0);
});

test('revoke: 404 for unknown, malformed or already-revoked ids', async () => {
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  assert.equal((await admin.post('/api/api-tokens/999999/revoke')).status, 404);
  assert.equal((await admin.post('/api/api-tokens/abc/revoke')).status, 404);
  const { id } = await mintToken(admin, 'read');
  assert.equal((await admin.post(`/api/api-tokens/${id}/revoke`)).status, 200);
  assert.equal((await admin.post(`/api/api-tokens/${id}/revoke`)).status, 404);
});

test('agent route: missing, malformed and unknown tokens get 401 with WWW-Authenticate', async () => {
  const none = await request(app).get('/api/agent/v1/token');
  assert.equal(none.status, 401);
  assert.equal(none.headers['www-authenticate'], 'Bearer');
  assert.ok(none.body.error);
  const malformed = await request(app).get('/api/agent/v1/token').set('Authorization', 'Bearer nope');
  assert.equal(malformed.status, 401);
  const unknown = await request(app)
    .get('/api/agent/v1/token')
    .set('Authorization', `Bearer odw_${'A'.repeat(43)}`);
  assert.equal(unknown.status, 401);
  assert.equal(unknown.headers['www-authenticate'], 'Bearer');
});

test('agent route: a valid token answers with its name and scope, and last_used is recorded', async () => {
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  const { id, token } = await mintToken(admin, 'read', 'edge-01.example.com');
  const res = await request(app).get('/api/agent/v1/token').set('Authorization', `Bearer ${token}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { name: 'edge-01.example.com', scope: 'read' });
  assert.ok(db.listApiTokens().find((r) => r.id === id).lastUsedAt > 0);
});

test('agent route: a revoked token gets 401', async () => {
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  const { id, token } = await mintToken(admin, 'admin');
  assert.equal((await request(app).get('/api/agent/v1/token').set('Authorization', `Bearer ${token}`)).status, 200);
  assert.equal((await admin.post(`/api/api-tokens/${id}/revoke`)).status, 200);
  assert.equal((await request(app).get('/api/agent/v1/token').set('Authorization', `Bearer ${token}`)).status, 401);
});

test('agent route ignores the session cookie entirely', async () => {
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  assert.equal((await admin.get('/api/session')).status, 200, 'the session itself is valid');
  assert.equal((await admin.get('/api/agent/v1/token')).status, 401);
});

test('a bearer token is not accepted on the session API', async () => {
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  const { token } = await mintToken(admin, 'admin');
  for (const url of ['/api/session', '/api/hosts', '/api/api-tokens']) {
    assert.equal((await request(app).get(url).set('Authorization', `Bearer ${token}`)).status, 401, url);
  }
  assert.equal(
    (await request(app).post('/api/api-tokens').set('Authorization', `Bearer ${token}`).send({ name: 'x', scope: 'read' })).status,
    401
  );
});

test('insufficient scope is 403, not 401', async () => {
  const { requireApiToken } = require('../server/apiTokens');
  const express = require('express');
  const probe = express();
  probe.get('/needs-logs', requireApiToken('logs'), (req, res) => res.json(req.apiToken));
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  const read = await mintToken(admin, 'read');
  const logs = await mintToken(admin, 'logs');
  assert.equal((await request(probe).get('/needs-logs').set('Authorization', `Bearer ${read.token}`)).status, 403);
  const ok = await request(probe).get('/needs-logs').set('Authorization', `Bearer ${logs.token}`);
  assert.equal(ok.status, 200);
  assert.deepEqual(Object.keys(ok.body).sort(), ['id', 'name', 'scope']);
});

// Must run before the rate-limit test below, which spends this IP's whole failure budget.
test('errors behind a valid token (403/404/500) do not count toward the failure limit', async () => {
  const { requireApiToken } = require('../server/apiTokens');
  const express = require('express');
  const probe = express();
  probe.get('/missing', requireApiToken('read'), (req, res) => res.status(404).json({ error: 'no such container' }));
  probe.get('/broken', requireApiToken('read'), (req, res) => res.status(500).json({ error: 'docker failed' }));
  probe.get('/needs-admin', requireApiToken('admin'), (req, res) => res.json({}));
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  const { token } = await mintToken(admin, 'read');
  const auth = (r) => r.set('Authorization', `Bearer ${token}`);
  for (let i = 0; i < 5; i++) {
    assert.equal((await auth(request(probe).get('/missing'))).status, 404);
    assert.equal((await auth(request(probe).get('/broken'))).status, 500);
    assert.equal((await auth(request(probe).get('/needs-admin'))).status, 403);
  }
  assert.equal((await auth(request(app).get('/api/agent/v1/token'))).status, 200, 'a valid token was locked out by non-401 errors');
});

test('failed token attempts are rate limited per IP, successes are not counted', async () => {
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  const { token } = await mintToken(admin, 'read');
  for (let i = 0; i < 15; i++) {
    assert.equal((await request(app).get('/api/agent/v1/token').set('Authorization', `Bearer ${token}`)).status, 200);
  }
  for (let i = 0; i < 10; i++) {
    assert.equal((await request(app).get('/api/agent/v1/token')).status, 401);
  }
  const blocked = await request(app).get('/api/agent/v1/token').set('Authorization', `Bearer ${token}`);
  assert.equal(blocked.status, 429);
});

// The agent router's counterpart of index.test.js's requireAdmin walk: every non-GET route is guarded by
// the bearer scope check. There is no CSRF layer to exempt: a bearer header is never sent by a browser on its own.
test('every non-GET agent route refuses a logs and a read token with 403 and no token with 401', async () => {
  const agentRouter = require('../server/routes/agent');
  const routes = [];
  for (const layer of agentRouter.stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods))
      if (method !== 'get' && method !== 'head') routes.push({ method, path: layer.route.path });
  }
  assert.ok(routes.length >= 2, `expected the action routes, found ${routes.length}`);
  const admin = await loginAs(ADMIN_USER, ADMIN_PASSWORD);
  const logs = await mintToken(admin, 'logs', 'walk-logs');
  const read = await mintToken(admin, 'read', 'walk-read');
  for (const { method, path: routePath } of routes) {
    const url = `/api/agent/v1${routePath.replace(/:\w+/g, 'abc')}`;
    assert.equal((await request(app)[method](url)).status, 401, `${method} ${routePath} without a token`);
    assert.equal(
      (await request(app)[method](url).set('Authorization', `Bearer ${logs.token}`)).status,
      403,
      `${method} ${routePath} with logs`
    );
    assert.equal(
      (await request(app)[method](url).set('Authorization', `Bearer ${read.token}`)).status,
      403,
      `${method} ${routePath} with read`
    );
  }
});
