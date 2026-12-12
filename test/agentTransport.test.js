const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odw-agenttransport-'));
process.env.OPENDOCKWATCH_SECRETS_PATH = path.join(dir, 'secrets.json');
process.env.SECRETS_KEY = crypto.randomBytes(32).toString('hex');

const agentClient = require('../server/agentClient');
const secrets = require('../server/secrets');

// A self-signed certificate for localhost, generated once with openssl and checked in. Test-only: it
// protects nothing and is trusted nowhere. Node's crypto cannot create certificates.
const FIXTURES = path.join(__dirname, 'fixtures');
const CERT_FILE = path.join(FIXTURES, 'test-only-self-signed.crt');
const KEY_FILE = path.join(FIXTURES, 'test-only-self-signed.key');

const TOKEN = `odw_${crypto.randomBytes(32).toString('base64url')}`;
const INFO = {
  agentVersion: '2.9.6',
  apiVersion: 1,
  capabilities: ['info', 'events'],
  host: { id: 'local', name: 'Edge' },
  engine: 'docker',
  serverTime: 1,
};
const servers = [];

test.before(() => secrets.setToken('edge-01', TOKEN));
test.after(() => {
  for (const s of servers) s.closeAllConnections();
  fs.rmSync(dir, { recursive: true, force: true });
});
test.beforeEach(() => agentClient.forgetHost('edge-01'));

function handler(requests) {
  return (req, res) => {
    requests.push({ path: req.url, auth: req.headers.authorization });
    const body = req.url.endsWith('/info') ? INFO : req.url.endsWith('/token') ? { name: 'central', scope: 'admin' } : { reachable: true };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

async function startTls() {
  const requests = [];
  const tlsErrors = [];
  const server = https.createServer({ cert: fs.readFileSync(CERT_FILE), key: fs.readFileSync(KEY_FILE) }, handler(requests));
  server.on('tlsClientError', (err) => tlsErrors.push(err.code || err.message));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const agentUrl = `https://127.0.0.1:${server.address().port}`;
  return { agentUrl, host: { id: 'edge-01', type: 'agent', agentUrl, edges: [] }, requests, tlsErrors };
}

async function startPlain() {
  const requests = [];
  const server = http.createServer(handler(requests));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const agentUrl = `http://127.0.0.1:${server.address().port}`;
  return { agentUrl, host: { id: 'edge-01', type: 'agent', agentUrl, edges: [] }, requests };
}

test.describe('certificate verification is always on', () => {
  const NOT_TRUSTED =
    /the agent's certificate is not trusted \(self-signed certificate\).*reverse proxy with a CA-signed certificate.*NODE_EXTRA_CA_CERTS/;

  test('a pooled call to an agent with an untrusted certificate is refused and sends no token', async () => {
    const { host, requests } = await startTls();
    await assert.rejects(agentClient.getStats(host), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT', message: NOT_TRUSTED });
    assert.equal(requests.length, 0, 'no HTTP request, so no Authorization header, reached the server');
  });

  test('the draft test is refused the same way', async () => {
    const { agentUrl, requests } = await startTls();
    await assert.rejects(agentClient.testDraftConnection(agentUrl, TOKEN), { message: NOT_TRUSTED });
    assert.equal(requests.length, 0);
  });

  test('the events stream is refused the same way', async () => {
    const { host, requests } = await startTls();
    const child = agentClient.streamEvents(host, {});
    const err = await new Promise((resolve) => child.once('error', resolve));
    assert.match(err.message, NOT_TRUSTED);
    child.kill();
    assert.equal(requests.length, 0);
  });

  test('the log stream is refused the same way', async () => {
    const { host, requests } = await startTls();
    const child = agentClient.streamLogs(host, 'abc123', { tail: 10 });
    const err = await new Promise((resolve) => child.once('error', resolve));
    assert.match(err.message, NOT_TRUSTED);
    child.kill();
    assert.equal(requests.length, 0);
  });

  test('the action path is refused the same way, and never retried', async () => {
    const { host, requests, tlsErrors } = await startTls();
    await assert.rejects(agentClient.containerAction(host, 'abc123', 'restart'), { message: NOT_TRUSTED });
    assert.equal(requests.length, 0);
    assert.ok(tlsErrors.length <= 1, 'one handshake at most');
  });

  test('a private CA is trusted through NODE_EXTRA_CA_CERTS, with no code of ours', async () => {
    const { agentUrl, requests } = await startTls();
    const script = `
      process.env.OPENDOCKWATCH_SECRETS_PATH = ${JSON.stringify(path.join(dir, 'child-secrets.json'))};
      const c = require(${JSON.stringify(path.join(__dirname, '../server/agentClient'))});
      c.testDraftConnection(process.env.AGENT_URL, process.env.TOKEN).then((m) => console.log('OK ' + m.scope), (e) => { console.log('ERR ' + e.message); process.exit(1); });`;
    const out = await new Promise((resolve, reject) => {
      require('child_process').execFile(
        process.execPath,
        ['-e', script],
        { env: { ...process.env, NODE_EXTRA_CA_CERTS: CERT_FILE, AGENT_URL: agentUrl, TOKEN }, timeout: 20_000 },
        (err, stdout) => (err ? reject(new Error(`${err.message}\n${stdout}`)) : resolve(stdout))
      );
    });
    assert.match(out, /OK admin/);
    assert.ok(requests.some((r) => r.auth === `Bearer ${TOKEN}`));
  });

  test('no code path disables verification', () => {
    const source = fs.readFileSync(path.join(__dirname, '../server/agentClient.js'), 'utf8');
    const code = source.replace(/\/\/.*$/gm, '');
    for (const name of ['rejectUnauthorized', 'checkServerIdentity', 'NODE_TLS_REJECT_UNAUTHORIZED']) {
      assert.ok(!code.includes(name), `agentClient never sets ${name}`);
    }
  });

  test('every certificate failure reads as clear text with the way out', () => {
    const state = { url: new URL('https://edge-01.example.com:443') };
    for (const code of [
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'SELF_SIGNED_CERT_IN_CHAIN',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
      'CERT_HAS_EXPIRED',
      'CERT_NOT_YET_VALID',
      'ERR_TLS_CERT_ALTNAME_INVALID',
    ]) {
      const err = agentClient._networkError(state, Object.assign(new Error('raw'), { code }));
      assert.match(
        err.message,
        /certificate is not trusted \(.+\): put the agent behind a reverse proxy with a CA-signed certificate, or add your private CA with NODE_EXTRA_CA_CERTS/,
        code
      );
      assert.equal(err.transport, true);
      assert.equal(err.code, code);
    }
  });
});

test.describe('plain HTTP needs the per-host opt-in', () => {
  test('a saved http host without allowInsecure fails with the message and sends nothing', async () => {
    const { host, requests } = await startPlain();
    for (const entry of [host, { ...host, allowInsecure: false }, { ...host, allowInsecure: 'true' }]) {
      await assert.rejects(agentClient.getStats(entry), { code: 'EINSECURE', message: /plain HTTP to an agent is refused/ });
      await assert.rejects(agentClient.testHostConnection(entry), { code: 'EINSECURE' });
    }
    const events = agentClient.streamEvents(host, {});
    const err = await new Promise((resolve) => events.once('error', resolve));
    assert.equal(err.code, 'EINSECURE');
    events.kill();
    await assert.rejects(agentClient.containerAction(host, 'abc123', 'stop'), { code: 'EINSECURE' });
    assert.equal(requests.length, 0, 'the token never went over plain HTTP');
  });

  test('with allowInsecure the token is sent over plain HTTP', async () => {
    const { host, requests } = await startPlain();
    const meta = await agentClient.testHostConnection({ ...host, allowInsecure: true });
    assert.equal(meta.scope, 'admin');
    assert.ok(requests.length >= 2);
    assert.ok(requests.every((r) => r.auth === `Bearer ${TOKEN}`));
  });

  test('the draft test refuses http unless the opt-in is passed', async () => {
    const { agentUrl, requests } = await startPlain();
    await assert.rejects(agentClient.testDraftConnection(agentUrl, TOKEN), { code: 'EINSECURE' });
    assert.equal(requests.length, 0);
    assert.equal((await agentClient.testDraftConnection(agentUrl, TOKEN, { allowInsecure: true })).scope, 'admin');
  });

  test('a stale tlsFingerprint in hosts.json is ignored, not an error', async () => {
    const { host } = await startPlain();
    const meta = await agentClient.testHostConnection({ ...host, allowInsecure: true, tlsFingerprint: `sha256:${'ab'.repeat(32)}` });
    assert.equal(meta.scope, 'admin');
  });
});
