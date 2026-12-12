const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

// Its own file because AGENT_PORT is read when server/index.js loads. The listener itself is only
// opened by `node server/index.js`; here agentApp is driven directly, as the other index tests do.
process.env.AGENT_ENABLED = 'true';
process.env.AGENT_PORT = '47123';
process.env.AUTH_USER = 'port-test-admin';
process.env.AUTH_PASS_HASH = bcrypt.hashSync('port-test-admin-pw', 4);
process.env.SESSION_SECRET = 'agent-port-test-secret';
const TEST_DB_PATH = path.join(os.tmpdir(), `opendockwatch-agentport-test-${process.pid}.db`);
process.env.OPENDOCKWATCH_DB_PATH = TEST_DB_PATH;

const request = require('supertest');
const { app, agentApp, parseAgentListener } = require('../server/index');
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

async function mintToken() {
  const admin = request.agent(app);
  assert.equal((await admin.post('/login').send({ username: 'port-test-admin', password: 'port-test-admin-pw' })).status, 200);
  const res = await admin.post('/api/api-tokens').send({ name: 'central', scope: 'read' });
  assert.equal(res.status, 201);
  return res.body.token;
}

test('with AGENT_PORT set, the agent API answers on the agent listener and 404s on the main one', async () => {
  const token = await mintToken();
  const onAgent = await request(agentApp).get('/api/agent/v1/token').set('Authorization', `Bearer ${token}`);
  assert.equal(onAgent.status, 200);
  assert.equal(onAgent.body.name, 'central');
  const onMain = await request(app).get('/api/agent/v1/token').set('Authorization', `Bearer ${token}`);
  assert.equal(onMain.status, 404);
  assert.match(onMain.body.error, /AGENT_PORT/);
});

test('the agent listener serves nothing but the agent API and /healthz', async () => {
  assert.equal((await request(agentApp).get('/healthz')).status, 200);
  assert.equal((await request(app).get('/healthz')).status, 200, 'the main port keeps its health check');
  for (const p of ['/', '/login', '/api/settings/hosts', '/api/hosts', '/metrics', '/assets/js/app.js']) {
    assert.equal((await request(agentApp).get(p)).status, 404, p);
  }
  assert.equal((await request(agentApp).get('/api/agent/v1/token')).status, 401, 'a missing token is still refused there');
});

test('AGENT_PORT is validated, and ignored unless the agent API is enabled', () => {
  assert.deepEqual(parseAgentListener({ AGENT_ENABLED: 'true', AGENT_PORT: '3001' }), { port: 3001, bind: undefined });
  assert.deepEqual(parseAgentListener({ AGENT_ENABLED: 'true', AGENT_PORT: '3001', AGENT_BIND: '127.0.0.1' }), {
    port: 3001,
    bind: '127.0.0.1',
  });
  assert.equal(parseAgentListener({ AGENT_ENABLED: 'true' }), null);
  assert.equal(parseAgentListener({ AGENT_ENABLED: 'false', AGENT_PORT: '3001' }), null);
  for (const bad of ['abc', '0', '70000', '30.5', '-1', '3000']) {
    assert.throws(() => parseAgentListener({ AGENT_ENABLED: 'true', AGENT_PORT: bad }), /AGENT_PORT/, bad);
  }
});
