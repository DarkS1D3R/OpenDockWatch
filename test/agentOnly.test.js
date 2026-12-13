const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Its own file because AGENT_ONLY is read when server/index.js loads. No AUTH_* and no
// SESSION_SECRET on purpose: agent-only mode must start without them.
process.env.AGENT_ENABLED = 'true';
process.env.AGENT_ONLY = 'true';
process.env.METRICS_TOKEN = 'agent-only-metrics-token';
for (const key of ['AUTH_USER', 'AUTH_PASS_HASH', 'SESSION_SECRET', 'VIEWER_USER', 'VIEWER_PASS_HASH', 'AGENT_PORT'])
  delete process.env[key];
const TEST_DB_PATH = path.join(os.tmpdir(), `opendockwatch-agentonly-test-${process.pid}.db`);
process.env.OPENDOCKWATCH_DB_PATH = TEST_DB_PATH;

const request = require('supertest');
const { app, AGENT_ONLY, parseAgentOnly } = require('../server/index');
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

test('the server loads in agent-only mode with no AUTH_* and no SESSION_SECRET', () => {
  assert.equal(AGENT_ONLY, true);
});

test('the UI, login, session routes and static assets are not served', async () => {
  for (const p of ['/', '/login', '/api/hosts', '/api/settings/hosts', '/api/session', '/assets/js/app.js', '/assets/css/app.css']) {
    const res = await request(app).get(p);
    assert.equal(res.status, 404, p);
    assert.deepEqual(res.body, { error: 'not found' }, p);
  }
  assert.equal((await request(app).post('/login').send({ username: 'a', password: 'b' })).status, 404);
  assert.equal((await request(app).post('/logout')).status, 404);
});

test('no session cookie is ever set', async () => {
  const res = await request(app).get('/healthz');
  assert.equal(res.status, 200);
  assert.equal(res.headers['set-cookie'], undefined);
});

test('/healthz, /metrics (token only) and the agent API are served', async () => {
  assert.equal((await request(app).get('/healthz')).text, 'ok');
  assert.equal((await request(app).get('/metrics')).status, 401);
  assert.equal((await request(app).get('/metrics').set('Authorization', 'Bearer agent-only-metrics-token')).status, 200);
  assert.equal((await request(app).get('/api/agent/v1/token')).status, 401, 'the agent API is mounted and wants a token');
  const { token } = db.createApiToken({ name: 'central', scope: 'read', createdBy: 'test' });
  const res = await request(app).get('/api/agent/v1/token').set('Authorization', `Bearer ${token}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.name, 'central');
});

test('AGENT_ONLY without AGENT_ENABLED refuses to start; otherwise it only follows AGENT_ONLY=true', () => {
  assert.throws(() => parseAgentOnly({ AGENT_ONLY: 'true' }), /AGENT_ENABLED/);
  assert.throws(() => parseAgentOnly({ AGENT_ONLY: 'true', AGENT_ENABLED: 'false' }), /AGENT_ENABLED/);
  assert.equal(parseAgentOnly({ AGENT_ONLY: 'true', AGENT_ENABLED: 'true' }), true);
  assert.equal(parseAgentOnly({ AGENT_ENABLED: 'true' }), false);
  assert.equal(parseAgentOnly({ AGENT_ONLY: 'false' }), false);
  assert.equal(parseAgentOnly({}), false);
});
