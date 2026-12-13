const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const bcrypt = require('bcryptjs');

// One process, two roles: server/index.js is the agent (listening on its own port, its docker calls
// stubbed) and also the central that monitors it through agentClient. AGENT_ENABLED is read at load.
process.env.AGENT_ENABLED = 'true';
process.env.SESSION_SECRET = 'agent-host-test-secret';
process.env.AUTH_USER = 'host-test-admin';
process.env.AUTH_PASS_HASH = bcrypt.hashSync('host-test-admin-pw', 4);
process.env.VIEWER_USER = 'host-test-viewer';
process.env.VIEWER_PASS_HASH = bcrypt.hashSync('host-test-viewer-pw', 4);
delete process.env.AGENT_HOST_ID;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'odw-agenthost-'));
const HOSTS_PATH = path.join(TMP, 'hosts.json');
const SECRETS_PATH = path.join(TMP, 'secrets.json');
process.env.OPENDOCKWATCH_DB_PATH = path.join(TMP, 'test.db');
process.env.OPENDOCKWATCH_HOSTS_PATH = HOSTS_PATH;
process.env.OPENDOCKWATCH_SECRETS_PATH = SECRETS_PATH;
const SECRETS_KEY = crypto.randomBytes(32).toString('hex');
process.env.SECRETS_KEY = SECRETS_KEY;
fs.writeFileSync(HOSTS_PATH, JSON.stringify([{ id: 'edge-local', name: 'Edge Local', dockerHost: null, edges: [] }]));

const request = require('supertest');
const { app } = require('../server/index');
const db = require('../server/db');
const docker = require('../server/docker');
const hostDriver = require('../server/hostDriver');
const hosts = require('../server/hosts');
const agentClient = require('../server/agentClient');
const metricsCollector = require('../server/metricsCollector');
const eventWatcher = require('../server/eventWatcher');
const { failureLimiter } = require('../server/apiTokens');
const { clearAllSlowCaches } = require('../server/slowCache');

let agentServer;
let agentUrl;
let token;
let adminSession;
let viewerSession;

async function loginAs(username, password) {
  const agent = request.agent(app);
  assert.equal((await agent.post('/login').send({ username, password })).status, 200);
  return agent;
}

test.before(async () => {
  agentServer = http.createServer(app);
  await new Promise((resolve) => agentServer.listen(0, '127.0.0.1', resolve));
  agentUrl = `http://127.0.0.1:${agentServer.address().port}`;
  token = db.createApiToken({ name: 'central', scope: 'admin' }).token;
  adminSession = await loginAs('host-test-admin', 'host-test-admin-pw');
  viewerSession = await loginAs('host-test-viewer', 'host-test-viewer-pw');
});

test.after(() => {
  agentServer.closeAllConnections();
  agentServer.close();
  agentClient.forgetHost('edge-01');
  db.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test.beforeEach((t) => {
  failureLimiter.resetKey('::ffff:127.0.0.1');
  failureLimiter.resetKey('127.0.0.1');
  clearAllSlowCaches();
  // The settings routes would start real polling and event watchers for a host they add.
  t.mock.method(metricsCollector, 'addHost', () => {});
  t.mock.method(eventWatcher, 'addHost', () => {});
});

const fixtures = {
  containers: [
    {
      id: 'abc123def456',
      name: 'web',
      image: 'nginx:1',
      state: 'running',
      status: 'Up 2 hours',
      health: 'healthy',
      composeProject: 'shop',
      composeService: 'web',
      ports: ['80/tcp'],
      networks: ['shop_default'],
      alertsDisabled: false,
      iconOverride: null,
      url: null,
    },
  ],
  stats: {
    abc123def456: {
      cpuPerc: '1.50%',
      memUsage: '10MiB / 1GiB',
      memPerc: '1.00%',
      netIO: '1kB / 2kB',
      blockIO: '0B / 0B',
      netRxBytes: 1000,
      netTxBytes: 2000,
      blockReadBytes: 0,
      blockWriteBytes: 0,
    },
  },
  hostInfo: {
    ncpu: 4,
    memTotalBytes: 8e9,
    serverVersion: '27.0.0',
    engine: 'docker',
    containers: 1,
    containersRunning: 1,
    hostname: 'edge',
  },
  diskUsage: [{ type: 'Images', total: 3, active: 1, size: '1GB', reclaimable: '0B' }],
  diskImages: [{ id: 'sha256:aa', repository: 'nginx', tag: '1', sizeBytes: 100 }],
  inventoryDf: { images: [{ id: 'aa' }], volumes: [], buildCache: { count: 0 } },
  networks: [{ id: 'n1', name: 'shop_default', driver: 'bridge', scope: 'local', internal: false, composeProject: 'shop', builtin: false }],
  topologyMeta: { ts: 1, signature: 'abc123def456', dependsOnRaw: '', customDependsOnRaw: '', mountsRaw: '' },
  topology: { nodes: [{ id: 'abc123def456', name: 'web', group: 'shop' }], edges: [{ source: 'a', target: 'b', kind: 'network' }] },
  inspect: { limits: {}, healthcheck: null, createdAt: '2026-01-01T00:00:00Z', env: [{ key: 'A', value: 'b' }] },
  top: { titles: ['PID'], processes: [['1']] },
};

// What the agent returns for the same stubbed docker call, after JSON, decoded by agentClient.
const viaJson = (value) => JSON.parse(JSON.stringify(value));

test.describe('contract: agentClient returns what docker.js returned on the agent', () => {
  const host = () => ({ id: 'edge-01', type: 'agent', allowInsecure: true, agentUrl, edges: [] });
  test.before(() => secretsFor('edge-01'));
  test.beforeEach((t) => {
    t.mock.method(hosts, 'loadHosts', () => [{ id: 'edge-local', name: 'Edge Local', dockerHost: null, edges: [] }]);
    t.mock.method(docker, 'iconHintFor', () => null);
    t.mock.method(docker, 'listContainers', async () => fixtures.containers);
    agentClient.forgetHost('edge-01');
  });

  async function secretsFor(id) {
    require('../server/secrets').setToken(id, token);
  }

  const cases = [
    ['listContainers', () => [], fixtures.containers],
    ['getStats', () => [], fixtures.stats],
    ['getHostInfo', () => [], fixtures.hostInfo],
    ['getDiskUsage', () => [], fixtures.diskUsage],
    ['getDiskUsageImages', () => [], fixtures.diskImages],
    ['getInventoryDf', () => [], fixtures.inventoryDf],
    ['getNetworks', () => [], fixtures.networks],
    ['getTopologyMeta', () => [[]], fixtures.topologyMeta],
    ['getContainerInspect', () => ['abc123def456'], fixtures.inspect],
    ['getContainerTop', () => ['abc123def456'], fixtures.top],
    ['getContainerStatus', () => ['abc123def456'], 'running'],
    ['getRestartPolicy', () => ['abc123def456'], 'unless-stopped'],
  ];
  for (const [fn, args, fixture] of cases) {
    const dockerFn = fn === 'getRestartPolicy' ? 'getRestartPolicy' : fn;
    test(fn, async (t) => {
      t.mock.method(docker, dockerFn, async () => fixture);
      assert.deepEqual(await hostDriver[fn](host(), ...args()), viaJson(fixture));
    });
  }

  test('checkHost', async (t) => {
    t.mock.method(docker, 'checkHost', async () => true);
    assert.equal(await hostDriver.checkHost(host()), true);
    docker.checkHost.mock.restore();
    t.mock.method(docker, 'checkHost', async () => false);
    assert.equal(await hostDriver.checkHost(host()), false);
  });

  test('getTopology (with no manual edges on either side)', async (t) => {
    t.mock.method(docker, 'getTopology', async () => fixtures.topology);
    assert.deepEqual(await hostDriver.getTopology(host(), null), viaJson(fixtures.topology));
  });

  test('getContainerImages and getImageRepoDigests come back as Maps with the same entries', async (t) => {
    const images = new Map([['abc123def456', { imageId: `sha256:${'a'.repeat(64)}`, configImage: 'nginx:1' }]]);
    const digests = new Map([[`sha256:${'a'.repeat(64)}`, ['nginx@sha256:abc']]]);
    t.mock.method(docker, 'getContainerImages', async () => images);
    t.mock.method(docker, 'getImageRepoDigests', async () => digests);
    assert.deepEqual(await hostDriver.getContainerImages(host(), ['abc123def456']), images);
    assert.deepEqual(await hostDriver.getImageRepoDigests(host(), [`sha256:${'a'.repeat(64)}`]), digests);
  });

  test('the agent’s iconHint becomes an icon hint on the central and is not part of the row', async (t) => {
    t.mock.method(docker, 'listContainers', async () => fixtures.containers);
    docker.iconHintFor.mock.restore();
    t.mock.method(docker, 'iconHintFor', (hostId) => (hostId === 'edge-local' ? 'nginx' : 'central-side'));
    const rows = await hostDriver.listContainers(host());
    assert.ok(!('iconHint' in rows[0]));
    docker.iconHintFor.mock.restore();
    assert.equal(docker.iconHintFor('edge-01', 'abc123def456'), 'nginx');
    docker.forgetHost('edge-01');
  });

  test('a slow agent call (202) is waited out, not surfaced', async (t) => {
    agentClient.limits.pendingPollMs = 10;
    t.after(() => (agentClient.limits.pendingPollMs = 2000));
    let calls = 0;
    t.mock.method(docker, 'getNetworks', async () => {
      calls += 1;
      if (calls === 1) await new Promise((resolve) => setTimeout(resolve, 80));
      return fixtures.networks;
    });
    const slowAgentCache = require('../server/slowCache');
    slowAgentCache.clearAllSlowCaches();
    assert.deepEqual(await hostDriver.getNetworks(host()), viaJson(fixtures.networks));
  });
});

test.describe('Settings > Hosts with agent hosts', () => {
  const files = () => `${fs.readFileSync(HOSTS_PATH, 'utf8')}\n${fs.existsSync(SECRETS_PATH) ? fs.readFileSync(SECRETS_PATH, 'utf8') : ''}`;
  const body = (extra = {}) => ({
    id: 'edge-01',
    name: 'Edge 01',
    type: 'agent',
    address: '127.0.0.1',
    port: Number(new URL(agentUrl).port),
    https: false,
    allowInsecure: true,
    token,
    ...extra,
  });

  test.beforeEach((t) => {
    t.mock.method(docker, 'checkHost', async () => true);
    fs.writeFileSync(HOSTS_PATH, JSON.stringify([{ id: 'edge-local', name: 'Edge Local', dockerHost: null, edges: [] }]));
    fs.rmSync(SECRETS_PATH, { force: true });
    agentClient.forgetHost('edge-01');
    process.env.SECRETS_KEY = SECRETS_KEY;
  });

  test('adds an agent host: stored without the token, answered without the token', async () => {
    const res = await adminSession.post('/api/settings/hosts').send(body());
    assert.equal(res.status, 200);
    const added = res.body.find((h) => h.id === 'edge-01');
    assert.equal(added.type, 'agent');
    assert.equal(added.agentUrl, agentUrl);
    assert.equal(added.tokenSet, true);
    assert.equal(added.tokenError, null);
    assert.ok(!JSON.stringify(res.body).includes(token));
    assert.ok(!files().includes(token), 'neither hosts.json nor secrets.json holds the token in clear');
    assert.ok(!('token' in JSON.parse(fs.readFileSync(HOSTS_PATH, 'utf8')).find((h) => h.id === 'edge-01')));
    assert.ok(!JSON.stringify((await adminSession.get('/api/settings/hosts')).body).includes(token));
    assert.equal(metricsCollector.addHost.mock.callCount(), 1);
    assert.equal(eventWatcher.addHost.mock.callCount(), 1);
  });

  test('an http host saved without the opt-in shows why it is refused, and one with it shows the flag', async () => {
    fs.writeFileSync(
      HOSTS_PATH,
      JSON.stringify([
        { id: 'edge-01', type: 'agent', agentUrl, edges: [], tlsFingerprint: 'sha256:stale' },
        { id: 'edge-02', type: 'agent', agentUrl, allowInsecure: true, edges: [] },
        { id: 'edge-03', type: 'agent', agentUrl: 'https://edge-03.example.com:443', edges: [] },
      ])
    );
    const list = (await adminSession.get('/api/settings/hosts')).body;
    const by = (id) => list.find((h) => h.id === id);
    assert.match(by('edge-01').transportError, /plain HTTP to an agent is refused/);
    assert.equal(by('edge-01').insecure, true);
    assert.equal(by('edge-01').allowInsecure, false);
    assert.equal(by('edge-02').transportError, null);
    assert.equal(by('edge-02').allowInsecure, true);
    assert.equal(by('edge-03').insecure, false);
    assert.equal(by('edge-03').transportError, null);
    const saved = await adminSession.put('/api/settings/hosts/edge-01').send({ name: 'Renamed' });
    assert.equal(saved.status, 400, 'an edit of a refused host cannot keep it plain without the opt-in');
    const ok = await adminSession.put('/api/settings/hosts/edge-01').send({ name: 'Renamed', allowInsecure: true });
    assert.equal(ok.status, 200);
    const stored = JSON.parse(fs.readFileSync(HOSTS_PATH, 'utf8')).find((h) => h.id === 'edge-01');
    assert.equal(stored.allowInsecure, true);
    assert.ok(!('tlsFingerprint' in stored), 'the stale field is dropped on save');
    const rows = (await adminSession.get('/api/overview')).body;
    assert.equal((rows.hosts || rows).find((r) => r.id === 'edge-02').insecure, true);
  });

  test('an agent host does not occupy the local socket slot, and a CLI host still can', async () => {
    fs.writeFileSync(HOSTS_PATH, '[]');
    assert.equal((await adminSession.post('/api/settings/hosts').send(body())).status, 200);
    const local = await adminSession.post('/api/settings/hosts').send({ id: 'local', dockerHost: '' });
    assert.equal(local.status, 200);
  });

  test('address + https with a blank port stores :443, and http stores :3000', async () => {
    for (const port of [undefined, '', null]) {
      fs.writeFileSync(HOSTS_PATH, '[]');
      const res = await adminSession
        .post('/api/settings/hosts')
        .send({ id: 'edge-03', type: 'agent', address: 'edge-03.example.com', port, https: true, token });
      assert.equal(res.status, 200, JSON.stringify(port));
      assert.equal(res.body.find((h) => h.id === 'edge-03').agentUrl, 'https://edge-03.example.com:443');
    }
    fs.writeFileSync(HOSTS_PATH, '[]');
    const plain = await adminSession
      .post('/api/settings/hosts')
      .send({ id: 'edge-04', type: 'agent', address: 'edge-04.example.com', port: '', https: false, allowInsecure: true, token });
    assert.equal(plain.body.find((h) => h.id === 'edge-04').agentUrl, 'http://edge-04.example.com:3000');
  });

  test('the address can also be given as an agentUrl, and the port defaults by scheme', async () => {
    const res = await adminSession
      .post('/api/settings/hosts')
      .send({ id: 'edge-02', type: 'agent', agentUrl: 'https://edge-02.example.com', token });
    assert.equal(res.status, 200);
    assert.equal(res.body.find((h) => h.id === 'edge-02').agentUrl, 'https://edge-02.example.com:443');
  });

  test('validation: address, port, token format, fingerprint, type, duplicate id', async () => {
    const bad = async (extra, pattern) => {
      const res = await adminSession.post('/api/settings/hosts').send(body(extra));
      assert.equal(res.status, 400, JSON.stringify(extra));
      assert.match(res.body.error, pattern);
    };
    await bad({ address: 'user:pw@evil.test/x' }, /agentUrl/);
    await bad({ address: '' }, /address is required/);
    await bad({ port: 99999 }, /port|agentUrl/);
    await bad({ port: 'abc' }, /port/);
    await bad({ token: 'not-a-token' }, /OpenDockWatch API token/);
    await bad({ token: undefined }, /token is required/);
    await bad({ allowInsecure: false }, /plain HTTP to an agent is refused/);
    await bad({ allowInsecure: undefined }, /plain HTTP to an agent is refused/);
    await bad({ allowInsecure: 'true' }, /plain HTTP to an agent is refused/);
    await bad({ type: 'weird' }, /type must be/);
    await bad({ id: 'bad id' }, /id is required/);
    await bad({ agentUrl: 'ftp://example.com' }, /agentUrl/);
    assert.equal(db.listApiTokens !== undefined, true);
    assert.ok(!fs.existsSync(SECRETS_PATH), 'nothing stored for a refused host');
    assert.equal((await adminSession.post('/api/settings/hosts').send(body())).status, 200);
    await bad({}, /already exists/);
  });

  test('without SECRETS_KEY the host is refused whole, with the fix in the message', async () => {
    delete process.env.SECRETS_KEY;
    const res = await adminSession.post('/api/settings/hosts').send(body());
    assert.equal(res.status, 400);
    assert.match(res.body.error, /SECRETS_KEY is not set/);
    assert.ok(!JSON.parse(fs.readFileSync(HOSTS_PATH, 'utf8')).some((h) => h.id === 'edge-01'));
  });

  test('with the wrong key the list says why, and Test connection fails clearly while other hosts are untouched', async () => {
    await adminSession.post('/api/settings/hosts').send(body());
    process.env.SECRETS_KEY = crypto.randomBytes(32).toString('hex');
    const list = (await adminSession.get('/api/settings/hosts')).body;
    const edge = list.find((h) => h.id === 'edge-01');
    assert.equal(edge.tokenSet, true);
    assert.match(edge.tokenError, /not the key it was saved with/);
    const test = await adminSession.post('/api/settings/hosts/edge-01/test');
    assert.equal(test.status, 502);
    assert.match(test.body.error, /SECRETS_KEY/);
    assert.equal(list.find((h) => h.id === 'edge-local').tokenSet, undefined);
  });

  test('Test connection reports the agent version and the token scope', async () => {
    await adminSession.post('/api/settings/hosts').send(body());
    const res = await adminSession.post('/api/settings/hosts/edge-01/test');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.agent.scope, 'admin');
    assert.equal(res.body.agent.apiVersion, 1);
    assert.equal(res.body.agent.version, require('../package.json').version);
    const list = (await adminSession.get('/api/settings/hosts')).body.find((h) => h.id === 'edge-01');
    assert.equal(list.agent.scope, 'admin');
  });

  test('Test connection returns the real error: a bad token, a closed port', async () => {
    const wrong = `odw_${'B'.repeat(43)}`;
    await adminSession.post('/api/settings/hosts').send(body({ token: wrong }));
    let res = await adminSession.post('/api/settings/hosts/edge-01/test');
    assert.equal(res.status, 502);
    assert.match(res.body.error, /rejected the token \(401\)/);
    assert.ok(!res.body.error.includes(wrong));

    const closed = http.createServer();
    await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = closed.address().port;
    await new Promise((resolve) => closed.close(resolve));
    await adminSession.post('/api/settings/hosts').send(body({ id: 'edge-03', port }));
    res = await adminSession.post('/api/settings/hosts/edge-03/test');
    assert.equal(res.status, 502);
    assert.match(res.body.error, /connection refused/);
  });

  test.describe('Test connection before saving', () => {
    const DRAFT = '/api/settings/hosts/test';
    const draft = (extra = {}) => ({
      type: 'agent',
      address: '127.0.0.1',
      port: Number(new URL(agentUrl).port),
      https: false,
      allowInsecure: true,
      token,
      ...extra,
    });
    const snapshotFiles = () => ({ hosts: fs.readFileSync(HOSTS_PATH, 'utf8'), secrets: fs.existsSync(SECRETS_PATH) });

    test('succeeds with the agent facts, and writes and remembers nothing', async () => {
      const before = snapshotFiles();
      const res = await adminSession.post(DRAFT).send(draft());
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.agent.scope, 'admin');
      assert.equal(res.body.agent.apiVersion, 1);
      assert.equal(res.body.agent.version, require('../package.json').version);
      assert.ok(!JSON.stringify(res.body).includes(token));
      assert.deepEqual(snapshotFiles(), before);
      assert.equal(agentClient.getMeta('(draft)'), null, 'no connection state is kept for a draft');
      assert.equal(metricsCollector.addHost.mock.callCount(), 0);
    });

    test('plain HTTP without the opt-in is refused before any request is made', async () => {
      const res = await adminSession.post(DRAFT).send(draft({ allowInsecure: false }));
      assert.equal(res.status, 400);
      assert.match(res.body.error, /plain HTTP to an agent is refused/);
      assert.equal(agentClient.getMeta('(draft)'), null);
    });

    test('a saved host with no token typed is tested with its stored token', async () => {
      await adminSession.post('/api/settings/hosts').send(body());
      const res = await adminSession.post(DRAFT).send({ type: 'agent', id: 'edge-01' });
      assert.equal(res.status, 200);
      assert.equal(res.body.agent.scope, 'admin');
      assert.ok(!JSON.stringify(res.body).includes(token));
    });

    test('a new host with no token is refused', async () => {
      const res = await adminSession.post(DRAFT).send(draft({ token: '' }));
      assert.equal(res.status, 400);
      assert.match(res.body.error, /token is required/);
    });

    test('an agent that rejects the token answers 401 text, without echoing the token', async () => {
      const wrong = `odw_${'B'.repeat(43)}`;
      const res = await adminSession.post(DRAFT).send(draft({ token: wrong }));
      assert.equal(res.status, 502);
      assert.match(res.body.error, /rejected the token \(401\)/);
      assert.ok(!JSON.stringify(res.body).includes(wrong));
    });

    test('a refused connection says so', async () => {
      const closed = http.createServer();
      await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
      const port = closed.address().port;
      await new Promise((resolve) => closed.close(resolve));
      const res = await adminSession.post(DRAFT).send(draft({ port }));
      assert.equal(res.status, 502);
      assert.match(res.body.error, /connection refused/);
    });

    test('invalid input is a 400 before any connection is tried', async () => {
      for (const extra of [
        { type: 'docker' },
        { address: '' },
        { port: 'abc' },
        { token: 'nope' },
        { token: 42 },
        { agentUrl: 'ftp://x' },
      ]) {
        const res = await adminSession.post(DRAFT).send(draft(extra));
        assert.equal(res.status, 400, JSON.stringify(extra));
      }
    });

    test('a viewer gets 403 and nothing is tried or written', async () => {
      const before = snapshotFiles();
      assert.equal((await viewerSession.post(DRAFT).send(draft())).status, 403);
      assert.deepEqual(snapshotFiles(), before);
    });
  });

  test('edit replaces the token only when one is sent, and cannot change the host type', async () => {
    await adminSession.post('/api/settings/hosts').send(body());
    const before = fs.readFileSync(SECRETS_PATH, 'utf8');
    let res = await adminSession.put('/api/settings/hosts/edge-01').send({ name: 'Renamed' });
    assert.equal(res.status, 200);
    assert.equal(res.body.find((h) => h.id === 'edge-01').name, 'Renamed');
    assert.equal(res.body.find((h) => h.id === 'edge-01').agentUrl, agentUrl, 'no address fields keeps the address');
    assert.equal(fs.readFileSync(SECRETS_PATH, 'utf8'), before);
    res = await adminSession.put('/api/settings/hosts/edge-01').send({ name: 'Renamed', token: `odw_${'C'.repeat(43)}` });
    assert.equal(res.status, 200);
    assert.notEqual(fs.readFileSync(SECRETS_PATH, 'utf8'), before);
    res = await adminSession.put('/api/settings/hosts/edge-01').send({ name: 'x', token: 'nope' });
    assert.equal(res.status, 400);
    res = await adminSession.put('/api/settings/hosts/edge-01').send({ type: 'docker', dockerHost: '' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /cannot change type/);
  });

  test('a stored token is only sent to the address it was saved for', async () => {
    await adminSession.post('/api/settings/hosts').send(body());
    const secretsBefore = fs.readFileSync(SECRETS_PATH, 'utf8');
    let hits = 0;
    const sink = http.createServer((req, res) => {
      hits += 1;
      res.end('{}');
    });
    await new Promise((resolve) => sink.listen(0, '127.0.0.1', resolve));
    const moved = { address: '127.0.0.1', port: sink.address().port, https: false };
    try {
      let res = await adminSession.post('/api/settings/hosts/test').send({ type: 'agent', id: 'edge-01', ...moved });
      assert.equal(res.status, 400);
      assert.match(res.body.error, /enter the token/);
      res = await adminSession.put('/api/settings/hosts/edge-01').send(moved);
      assert.equal(res.status, 400);
      assert.equal(hits, 0, 'the new address received no request');
      assert.equal(fs.readFileSync(SECRETS_PATH, 'utf8'), secretsBefore);
      assert.equal(JSON.parse(fs.readFileSync(HOSTS_PATH, 'utf8')).find((h) => h.id === 'edge-01').agentUrl, agentUrl);
      res = await adminSession.put('/api/settings/hosts/edge-01').send({ ...moved, token });
      assert.equal(res.status, 200);
      assert.equal(res.body.find((h) => h.id === 'edge-01').agentUrl, `http://127.0.0.1:${moved.port}`);
    } finally {
      await new Promise((resolve) => sink.close(resolve));
    }
  });

  test('a failed save on an edit leaves the old token and address, and starts nothing', async (t) => {
    const secrets = require('../server/secrets');
    await adminSession.post('/api/settings/hosts').send(body());
    const hostsBefore = fs.readFileSync(HOSTS_PATH, 'utf8');
    const startsBefore = metricsCollector.addHost.mock.callCount();
    const realWrite = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
      if (file === HOSTS_PATH) throw new Error('read-only config dir');
      return realWrite(file, ...rest);
    });
    const newToken = `odw_${'D'.repeat(43)}`;
    const res = await adminSession.put('/api/settings/hosts/edge-01').send(body({ port: 4999, token: newToken }));
    assert.equal(res.status, 500);
    assert.match(res.body.error, /read-only config dir/);
    assert.ok(!JSON.stringify(res.body).includes(newToken));
    assert.equal(secrets.getToken('edge-01'), token, 'the old address still has its own token');
    assert.equal(fs.readFileSync(HOSTS_PATH, 'utf8'), hostsBefore);
    assert.equal(metricsCollector.addHost.mock.callCount(), startsBefore, 'the host was not restarted');
    const noToken = await adminSession.put('/api/settings/hosts/edge-01').send({ name: 'Renamed' });
    assert.equal(noToken.status, 500, 'a failed save answers 500 even when no token was replaced');
    assert.equal(secrets.getToken('edge-01'), token);
  });

  test('a failed save with no readable old token removes the new one', async (t) => {
    const secrets = require('../server/secrets');
    await adminSession.post('/api/settings/hosts').send(body());
    fs.rmSync(SECRETS_PATH, { force: true });
    const realWrite = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
      if (file === HOSTS_PATH) throw new Error('disk full');
      return realWrite(file, ...rest);
    });
    const res = await adminSession.put('/api/settings/hosts/edge-01').send(body({ port: 4999, token: `odw_${'E'.repeat(43)}` }));
    assert.equal(res.status, 500);
    assert.throws(() => secrets.getToken('edge-01'), /no token is stored/);
  });

  test('a failed save on adding a docker host answers 500 and starts nothing', async (t) => {
    const hostsBefore = fs.readFileSync(HOSTS_PATH, 'utf8');
    const startsBefore = metricsCollector.addHost.mock.callCount();
    const realWrite = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
      if (file === HOSTS_PATH) throw new Error('disk full');
      return realWrite(file, ...rest);
    });
    const res = await adminSession.post('/api/settings/hosts').send({ id: 'plain-01', dockerHost: 'ssh://ops@plain-01' });
    assert.equal(res.status, 500);
    assert.match(res.body.error, /disk full/);
    assert.equal(fs.readFileSync(HOSTS_PATH, 'utf8'), hostsBefore);
    assert.equal(metricsCollector.addHost.mock.callCount(), startsBefore, 'the host was not started');
    assert.equal(eventWatcher.addHost.mock.callCount(), startsBefore);
  });

  test('a failed save on removing a host keeps it running, its token and its alerts', async (t) => {
    const secrets = require('../server/secrets');
    await adminSession.post('/api/settings/hosts').send(body());
    const hostsBefore = fs.readFileSync(HOSTS_PATH, 'utf8');
    const removeMetrics = t.mock.method(metricsCollector, 'removeHost', () => {});
    const removeEvents = t.mock.method(eventWatcher, 'removeHost', () => {});
    const clearAlerts = t.mock.method(db, 'clearAlerts');
    const realWrite = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
      if (file === HOSTS_PATH) throw new Error('read-only config dir');
      return realWrite(file, ...rest);
    });
    const res = await adminSession.delete('/api/settings/hosts/edge-01');
    assert.equal(res.status, 500);
    assert.match(res.body.error, /read-only config dir/);
    assert.equal(fs.readFileSync(HOSTS_PATH, 'utf8'), hostsBefore);
    assert.equal(secrets.getToken('edge-01'), token, 'the token is still stored');
    assert.equal(removeMetrics.mock.callCount(), 0);
    assert.equal(removeEvents.mock.callCount(), 0);
    assert.equal(clearAlerts.mock.callCount(), 0, 'its alerts were not cleared');
  });

  test('removing the host removes its stored token', async () => {
    await adminSession.post('/api/settings/hosts').send(body());
    await adminSession.post('/api/settings/hosts').send(body({ id: 'edge-02' }));
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(SECRETS_PATH, 'utf8')).tokens).length, 2);
    assert.equal((await adminSession.delete('/api/settings/hosts/edge-01')).status, 200);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(SECRETS_PATH, 'utf8')).tokens), ['edge-02']);
  });

  test('a viewer cannot manage hosts, and nothing is written', async () => {
    assert.equal((await viewerSession.post('/api/settings/hosts').send(body())).status, 403);
    assert.equal((await viewerSession.get('/api/settings/hosts')).status, 403);
    assert.equal((await viewerSession.post('/api/settings/hosts/edge-local/test')).status, 403);
    assert.ok(!fs.existsSync(SECRETS_PATH));
  });

  test('the overview row carries the agent type, version and scope for the UI', async (t) => {
    await adminSession.post('/api/settings/hosts').send(body());
    await adminSession.post('/api/settings/hosts/edge-01/test');
    const rows = (await adminSession.get('/api/overview')).body;
    const row = rows.find((r) => r.id === 'edge-01');
    assert.equal(row.type, 'agent');
    assert.equal(row.remote, false);
    assert.equal(row.agent.scope, 'admin');
    assert.equal(row.agent.version, require('../package.json').version);
    assert.equal(rows.find((r) => r.id === 'edge-local').type, 'docker');
    assert.equal(rows.find((r) => r.id === 'edge-local').agent, null);
    assert.ok(t);
  });
});

test.describe('a central monitors an agent host end to end', () => {
  const central = () => ({ id: 'edge-09', name: 'Edge 09', type: 'agent', allowInsecure: true, agentUrl, edges: [] });

  test.before(() => require('../server/secrets').setToken('edge-09', token));
  test.beforeEach((t) => {
    agentClient.forgetHost('edge-09');
    t.mock.method(hosts, 'loadHosts', () => [{ id: 'edge-local', name: 'Edge Local', dockerHost: null, edges: [] }]);
    t.mock.method(docker, 'listContainers', async () => fixtures.containers);
    t.mock.method(docker, 'getStats', async () => fixtures.stats);
    t.mock.method(docker, 'getHostInfo', async () => fixtures.hostInfo);
    t.mock.method(docker, 'checkHost', async () => true);
    t.mock.method(docker, 'iconHintFor', () => null);
  });

  test('a poll fills the snapshot, computes I/O rates from the raw counters, and marks the host reachable', async (t) => {
    const host = central();
    await metricsCollector.pollHost(host);
    let snap = metricsCollector.getSnapshot('edge-09');
    assert.equal(snap.reachable, true);
    assert.deepEqual(snap.containers, viaJson(fixtures.containers));
    assert.equal(snap.hostInfo.ncpu, 4);
    assert.equal(snap.usage.memUsedBytes > 0, true);
    assert.equal(snap.stats.abc123def456.netRxRate, null, 'no earlier sample, so no rate yet');

    docker.getStats.mock.restore();
    t.mock.method(docker, 'getStats', async () => ({
      abc123def456: { ...fixtures.stats.abc123def456, netRxBytes: 6000, blockReadBytes: 500 },
    }));
    snap.statsTs -= 5000;
    await metricsCollector.pollHost(host);
    snap = metricsCollector.getSnapshot('edge-09');
    assert.ok(snap.stats.abc123def456.netRxRate > 0, 'rate computed on the central');
    assert.ok(snap.stats.abc123def456.blockReadRate > 0);
    assert.equal(snap.stats.abc123def456.netTxRate, 0);
    const history = db.getRecentContainerMetrics('edge-09', ['abc123def456'], 0, Date.now() + 1000, 10);
    assert.equal(history.abc123def456.length, 2, 'both polls wrote history');
    metricsCollector.removeHost('edge-09');
  });

  test('an unreachable agent becomes an unreachable host with the reason, and recovers', async () => {
    const closed = http.createServer();
    await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const host = { ...central(), id: 'edge-10', agentUrl: `http://127.0.0.1:${closed.address().port}` };
    await new Promise((resolve) => closed.close(resolve));
    require('../server/secrets').setToken('edge-10', token);
    await metricsCollector.pollHost(host);
    const snap = metricsCollector.getSnapshot('edge-10');
    assert.equal(snap.reachable, false);
    assert.match(docker.lastCheckError('edge-10'), /connection refused/);
    assert.ok(!db.getLastHostReachability('edge-10').reachable);

    const recovered = { ...host, agentUrl };
    await metricsCollector.pollHost(recovered);
    assert.equal(metricsCollector.getSnapshot('edge-10').reachable, true);
    assert.equal(docker.lastCheckError('edge-10'), null);
    metricsCollector.removeHost('edge-10');
  });

  test('the central never runs its own Podman health check or icon inspect for an agent host', async (t) => {
    const podman = t.mock.method(docker, 'refreshPodmanHealth', async () => {});
    const icons = t.mock.method(docker, 'refreshIconHints', async () => {});
    await metricsCollector.pollHost(central());
    assert.equal(podman.mock.callCount(), 0);
    assert.equal(icons.mock.callCount(), 0);
    metricsCollector.removeHost('edge-09');
  });

  test('events from the agent are ingested by the central’s watcher, and nothing is replayed after a reconnect', async (t) => {
    const lines = [];
    const children = [];
    t.mock.method(docker, 'streamEvents', () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => child.emit('close', 0);
      children.push(child);
      return child;
    });
    eventWatcher.addHost.mock.restore();
    const host = { ...central(), id: 'edge-09' };
    const when = Date.now();
    const ev = (action, offsetMs) =>
      JSON.stringify({
        Type: 'container',
        Action: action,
        Actor: { ID: 'abc123def456aa', Attributes: { name: 'web' } },
        time: Math.floor((when + offsetMs) / 1000),
        timeNano: (when + offsetMs) * 1e6,
      });
    eventWatcher.addHost(host);
    const deadline = Date.now() + 3000;
    while (children.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(children.length, 1, 'the agent opened its docker events stream for the central');
    children[0].stdout.emit('data', Buffer.from(`${ev('die', 0)}\n`));
    while (db.getEvents('edge-09').length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    lines.push(...db.getEvents('edge-09'));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].action, 'die');
    assert.equal(lines[0].container_name, 'web');
    eventWatcher.removeHost('edge-09');
  });
});

test('the agent host list never carries a token even if hosts.json has a stray token field', async () => {
  fs.writeFileSync(
    HOSTS_PATH,
    JSON.stringify([{ id: 'edge-01', type: 'agent', allowInsecure: true, agentUrl, token: 'odw_leaked', edges: [] }])
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const res = await adminSession.get('/api/settings/hosts');
  assert.ok(!JSON.stringify(res.body).includes('odw_leaked'));
});

test.describe('logs through an agent host, end to end', () => {
  const { getOpenLogStreams } = require('../server/routes/containers');
  const central = () => ({ id: 'edge-11', name: 'Edge 11', type: 'agent', allowInsecure: true, agentUrl, edges: [] });
  let readToken;
  let cookie;

  // The UI routes resolve the host through hosts.js's own cache, which a loadHosts stub cannot reach.
  const savedHosts = [{ id: 'edge-local', name: 'Edge Local', dockerHost: null, edges: [] }];
  test.before(async () => {
    hosts.saveHosts([...savedHosts, central()]);
    require('../server/secrets').setToken('edge-11', token);
    readToken = db.createApiToken({ name: 'central-ro', scope: 'read' }).token;
    const login = await request(app).post('/login').send({ username: 'host-test-admin', password: 'host-test-admin-pw' });
    cookie = login.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ');
  });
  test.beforeEach((t) => {
    agentClient.forgetHost('edge-11');
    t.mock.method(docker, 'listContainers', async () => fixtures.containers);
    t.mock.method(docker, 'iconHintFor', () => null);
    t.mock.method(metricsCollector, 'getSnapshot', () => null);
  });
  test.after(() => {
    hosts.saveHosts(savedHosts);
    agentClient.forgetHost('edge-11');
  });

  // A stand-in for the agent's `docker logs` child: stdout/stderr emitters, kill(), and 'close'.
  function agentChild(t, fn) {
    const children = [];
    t.mock.method(docker, fn, () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
      };
      children.push(child);
      return child;
    });
    return children;
  }
  const until = async (cond) => {
    for (let i = 0; i < 300 && !cond(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(cond(), 'condition not met in time');
  };
  function browser(urlPath) {
    return new Promise((resolve) => {
      const out = { text: '', ended: false };
      const req = http.get(`${agentUrl}${urlPath}`, { headers: { Cookie: cookie } }, (res) => {
        out.status = res.statusCode;
        out.headers = res.headers;
        res.setEncoding('utf8');
        res.on('data', (d) => (out.text += d));
        res.on('end', () => (out.ended = true));
        res.on('close', () => (out.ended = true));
        resolve(out);
      });
      out.close = () => req.destroy();
      req.on('error', () => {});
    });
  }

  test('a stream flows through, and kill() on the central closes the agent’s docker child', async (t) => {
    const children = agentChild(t, 'streamLogs');
    const child = hostDriver.streamLogs(central(), 'abc123def456', { tail: 20 });
    let text = '';
    child.stdout.on('data', (c) => (text += c));
    const spawned = new Promise((resolve) => child.on('spawn', resolve));
    await spawned;
    await until(() => children.length === 1);
    children[0].stdout.emit('data', Buffer.from('2026-01-01T00:00:01Z hello\n'));
    children[0].stderr.emit('data', Buffer.from('2026-01-01T00:00:02Z oops\n'));
    await until(() => text.includes('oops'));
    assert.equal(text, '2026-01-01T00:00:01Z hello\n2026-01-01T00:00:02Z oops\n');
    const closed = new Promise((resolve) => child.on('close', resolve));
    child.kill();
    await closed;
    await until(() => children[0].killed);
  });

  test('the Logs route on the central re-emits an agent stream as SSE and counts it in openLogStreams', async (t) => {
    const children = agentChild(t, 'streamLogs');
    const before = getOpenLogStreams();
    const page = await browser('/api/hosts/edge-11/containers/abc123def456/logs?tail=10');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /text\/event-stream/);
    await until(() => children.length === 1);
    assert.equal(getOpenLogStreams(), before + 1);
    children[0].stdout.emit('data', Buffer.from('2026-01-01T00:00:01Z hello\n'));
    await until(() => page.text.includes('hello'));
    assert.match(page.text, /data: 2026-01-01T00:00:01Z hello\n\n/);
    page.close();
    await until(() => getOpenLogStreams() === before);
    await until(() => children[0].killed);
  });

  test('the agent ending the stream ends the pane’s stream, and a failure reaches the pane as the usual text', async (t) => {
    const children = agentChild(t, 'streamLogs');
    const page = await browser('/api/hosts/edge-11/containers/abc123def456/logs');
    await until(() => children.length === 1);
    children[0].emit('close', 0);
    await until(() => page.ended);
    await until(() => getOpenLogStreams() === 0);

    agentClient.forgetHost('edge-11');
    require('../server/secrets').setToken('edge-11', 'odw_not-the-right-token');
    const refused = await browser('/api/hosts/edge-11/containers/abc123def456/logs');
    await until(() => refused.ended);
    assert.match(refused.text, /data: \[opendockwatch\] failed to stream logs: .*rejected the token \(401\)/);
    require('../server/secrets').setToken('edge-11', token);
  });

  test('history pages both ways and a compose search merges across containers, through the UI routes', async (t) => {
    const page = { lines: ['2026-01-01T00:00:01.000000000Z a'], more: true };
    t.mock.method(docker, 'getLogsBefore', async () => page);
    t.mock.method(docker, 'getLogsAfter', async () => ({ lines: [], more: false }));
    const found = { lines: ['2026-01-01T00:00:05.000000000Z needle here'], matched: 4, timedOut: false };
    const search = t.mock.method(docker, 'searchLogs', async () => found);
    const lines = [];
    t.mock.method(require('../server/logger'), 'info', (event, fields) => lines.push({ event, fields }));

    const older = await adminSession.get('/api/hosts/edge-11/containers/abc123def456/logs/history?before=2026-01-01T00:00:09Z&limit=5');
    assert.deepEqual(older.body, page);
    const newer = await adminSession.get('/api/hosts/edge-11/containers/abc123def456/logs/history?after=2026-01-01T00:00:00Z');
    assert.deepEqual(newer.body, { lines: [], more: false });

    const res = await adminSession.get('/api/hosts/edge-11/compose/shop/logs/search?q=needle&sinceMinutes=10');
    assert.equal(res.status, 200);
    assert.equal(res.body.searched, 1);
    assert.equal(res.body.matched, 4);
    assert.equal(res.body.matches[0].containerName, 'web');
    assert.equal(res.body.matches[0].line, found.lines[0]);
    const call = search.mock.calls[0].arguments;
    assert.equal(call[2].query, 'needle');
    assert.ok(!JSON.stringify(lines).includes('needle'), 'the query is logged on neither side');
  });

  test('a download streams through before docker has finished, and a docker failure shows in the file as it does locally', async (t) => {
    const children = agentChild(t, 'downloadLogs');
    // The route sends its headers with the first byte, so the browser only answers once docker has printed.
    const pending = browser('/api/hosts/edge-11/containers/abc123def456/logs/download?tail=7');
    await until(() => children.length === 1);
    children[0].stdout.emit('data', Buffer.from('2026-01-01T00:00:01Z first\n'));
    const d = await pending;
    assert.equal(d.status, 200);
    assert.match(d.headers['content-disposition'], /edge-11-abc123def456-logs\.txt/);
    await until(() => d.text.includes('first'));
    assert.equal(d.ended, false, 'the first line arrived while the agent was still reading');
    children[0].stdout.emit('data', Buffer.from('2026-01-01T00:00:02Z second\n'));
    children[0].emit('close', 0);
    await until(() => d.ended);
    assert.equal(d.text, '2026-01-01T00:00:01Z first\n2026-01-01T00:00:02Z second\n');
  });

  test('a read token fails every log call cleanly, with the scope as the reason', async () => {
    require('../server/secrets').setToken('edge-11', readToken);
    agentClient.forgetHost('edge-11');
    try {
      const child = hostDriver.streamLogs(central(), 'abc123def456', {});
      const error = await new Promise((resolve) => child.on('error', resolve));
      assert.match(error.message, /\(403\).*scope is too low/);
      await assert.rejects(
        hostDriver.getLogsBefore(central(), 'abc123def456', { before: '2026-01-01T00:00:00Z', limit: 5 }),
        /scope is too low/
      );
      await assert.rejects(
        hostDriver.searchLogs(central(), 'abc123def456', {
          since: '2026-01-01T00:00:00.000Z',
          query: 'x',
          limit: 5,
          deadline: Date.now() + 5000,
        }),
        /scope is too low/
      );
      const download = await browser('/api/hosts/edge-11/containers/abc123def456/logs/download');
      await until(() => download.ended);
      assert.match(download.text, /\[opendockwatch\] failed to fetch logs: .*scope is too low/);
    } finally {
      require('../server/secrets').setToken('edge-11', token);
      agentClient.forgetHost('edge-11');
    }
  });

  test('/api/hosts carries the agent’s capabilities so the UI can tell an old agent', async () => {
    await hostDriver.getContainerStatus(central(), 'abc123def456'); // any call: learns the facts
    const res = await adminSession.get('/api/hosts');
    const row = res.body.find((h) => h.id === 'edge-11');
    assert.ok(row.agent.capabilities.includes('logs'));
  });
});

test.describe('actions through an agent host, end to end', () => {
  const composeScripts = require('../server/composeScripts');
  const agentCompose = require('../server/agentCompose');
  const logger = require('../server/logger');
  const central = () => ({ id: 'edge-12', name: 'Edge 12', type: 'agent', allowInsecure: true, agentUrl, edges: [] });
  const savedHosts = [{ id: 'edge-local', name: 'Edge Local', dockerHost: null, edges: [] }];
  const CID = 'abc123def456';
  let logsToken;
  let scriptsDir;

  const auditFor = (hostId) => db.getAuditLog(hostId, { limit: 50 });
  const until = async (cond) => {
    for (let i = 0; i < 300 && !cond(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(cond(), 'condition not met in time');
  };
  // A raw POST at the agent, the way a client other than the central would send it.
  function postAgent(urlPath, bearer, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        `${agentUrl}${urlPath}`,
        { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, ...headers } },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (d) => (text += d));
          res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
        }
      );
      req.on('error', reject);
      req.end();
    });
  }

  test.before(() => {
    hosts.saveHosts([...savedHosts, central()]);
    require('../server/secrets').setToken('edge-12', token);
    logsToken = db.createApiToken({ name: 'central-logs', scope: 'logs' }).token;
    scriptsDir = fs.mkdtempSync(path.join(TMP, 'scripts-'));
    fs.mkdirSync(path.join(scriptsDir, 'edge-local', 'shop'), { recursive: true });
    fs.writeFileSync(path.join(scriptsDir, 'edge-local', 'shop', 'stop.sh'), '#!/bin/sh\nexit 0\n');
  });
  test.after(() => {
    hosts.saveHosts(savedHosts);
    agentClient.forgetHost('edge-12');
    delete process.env.COMPOSE_SCRIPTS_DIR;
  });
  test.beforeEach((t) => {
    agentClient.forgetHost('edge-12');
    delete process.env.COMPOSE_SCRIPTS_DIR;
    t.mock.method(docker, 'listContainers', async () => fixtures.containers);
    t.mock.method(docker, 'iconHintFor', () => null);
    t.mock.method(docker, 'getTopologyMeta', async () => fixtures.topologyMeta);
    t.mock.method(metricsCollector, 'getSnapshot', () => null);
  });

  test('a stop round-trips: audit rows on both sides, the agent’s naming the central user', async (t) => {
    const calls = [];
    t.mock.method(docker, 'containerAction', async (h, id, action) => calls.push([h.id, id, action]));
    const res = await adminSession.post(`/api/hosts/edge-12/containers/${CID}/stop`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true });
    assert.deepEqual(calls, [['edge-local', CID, 'stop']], 'the agent ran it once, against its own host');
    const mine = auditFor('edge-12').find((r) => r.action === 'stop');
    assert.equal(mine.username, 'host-test-admin');
    assert.equal(mine.result, 'ok');
    const theirs = auditFor('edge-local').find((r) => r.action === 'stop' && r.container_id === CID);
    assert.equal(theirs.username, 'central (via host-test-admin)');
    assert.equal(theirs.result, 'ok');
  });

  test('a failed action carries the agent’s docker error back, and both rows say error', async (t) => {
    t.mock.method(docker, 'containerAction', async () => {
      throw Object.assign(new Error('x'), { stderr: 'No such container: abc' });
    });
    const res = await adminSession.post(`/api/hosts/edge-12/containers/${CID}/restart`);
    assert.equal(res.status, 502);
    assert.match(res.body.error, /No such container/);
    assert.equal(auditFor('edge-12').find((r) => r.action === 'restart').result, 'error');
    assert.equal(auditFor('edge-local').find((r) => r.action === 'restart').result, 'error');
  });

  test('a compose action reaches the agent once; the central writes a pending row per container first', async (t) => {
    const calls = [];
    t.mock.method(docker, 'containerAction', async (h, id, action) => {
      // At this moment the central's row must already exist and still be pending.
      calls.push([id, action, auditFor('edge-12').find((r) => r.action === 'restart' && r.container_id === id).result]);
    });
    const res = await adminSession.post('/api/hosts/edge-12/compose/shop/restart');
    assert.equal(res.status, 200);
    assert.equal(res.body.project, 'shop');
    assert.deepEqual(
      res.body.results.map((r) => [r.containerId, r.ok]),
      [[CID, true]]
    );
    assert.deepEqual(calls, [[CID, 'restart', 'pending']]);
    assert.equal(auditFor('edge-12').find((r) => r.action === 'restart').result, 'ok');
    assert.equal(auditFor('edge-local').find((r) => r.action === 'restart').username, 'central (via host-test-admin)');
  });

  test('a compose script runs on the agent from its own COMPOSE_SCRIPTS_DIR, and the central rows resolve when it ends', async (t) => {
    process.env.COMPOSE_SCRIPTS_DIR = scriptsDir;
    agentCompose.timing.pollMs = 20;
    t.after(() => (agentCompose.timing.pollMs = 2000));
    const started = [];
    t.mock.method(composeScripts, 'runScript', ({ host, project, action, scriptPath, onDone }) => {
      started.push({ host: host.id, scriptPath });
      const run = {
        action,
        running: true,
        startedAt: Date.now(),
        finishedAt: null,
        exitCode: null,
        signal: null,
        timedOut: false,
        error: null,
        output: '',
      };
      composeScripts._runs.set(`${host.id}\0${project}`, run);
      setTimeout(() => {
        Object.assign(run, { running: false, finishedAt: Date.now(), exitCode: 0 });
        onDone(run);
      }, 80);
      return run;
    });
    t.mock.method(docker, 'containerAction', async () => assert.fail('a script replaces the per-container actions'));
    const res = await adminSession.post('/api/hosts/edge-12/compose/shop/stop');
    assert.equal(res.status, 202);
    assert.equal(res.body.script.running, true);
    assert.equal(started.length, 1);
    assert.equal(started[0].host, 'edge-local');
    assert.ok(started[0].scriptPath.startsWith(fs.realpathSync(scriptsDir)), 'the script came from the agent’s directory');
    const pending = auditFor('edge-12').find((r) => r.action === 'stop' && r.container_id === CID);
    assert.equal(pending.result, 'pending');
    const status = await adminSession.get('/api/hosts/edge-12/compose/shop/script/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.run.action, 'stop');
    await until(() => auditFor('edge-12').find((r) => r.action === 'stop' && r.container_id === CID).result === 'ok');
    await until(() => auditFor('edge-local').find((r) => r.action === 'stop' && r.container_id === CID).result === 'ok');
  });

  test('a logs-scope token is refused on both action routes and nothing runs', async (t) => {
    t.mock.method(docker, 'containerAction', async () => assert.fail('must not run'));
    assert.equal((await postAgent(`/api/agent/v1/containers/${CID}/stop`, logsToken)).status, 403);
    assert.equal((await postAgent('/api/agent/v1/compose/shop/stop', logsToken)).status, 403);
    const readToken = db.createApiToken({ name: 'ro', scope: 'read' }).token;
    assert.equal((await postAgent(`/api/agent/v1/containers/${CID}/stop`, readToken)).status, 403);
    assert.equal((await postAgent(`/api/agent/v1/containers/${CID}/stop`, 'odw_nope')).status, 401);
    assert.equal(docker.containerAction.mock.callCount(), 0);
  });

  test('through the central, a logs token reads as a clean refusal naming the scope', async (t) => {
    t.mock.method(docker, 'containerAction', async () => assert.fail('must not run'));
    require('../server/secrets').setToken('edge-12', logsToken);
    try {
      const res = await adminSession.post(`/api/hosts/edge-12/containers/${CID}/stop`);
      assert.equal(res.status, 502);
      assert.match(res.body.error, /403.*scope is too low/);
      assert.equal(auditFor('edge-12').find((r) => r.action === 'stop' && r.result === 'error') !== undefined, true);
    } finally {
      require('../server/secrets').setToken('edge-12', token);
    }
  });

  test('a bad X-ODW-Actor is dropped: the action runs, the audit row carries the token name only, the logs never echo it', async (t) => {
    t.mock.method(docker, 'containerAction', async () => {});
    const seen = [];
    t.mock.method(logger, 'info', (event, fields) => seen.push(JSON.stringify({ event, fields })));
    const evil = 'x; DROP TABLE<script>';
    const res = await postAgent(`/api/agent/v1/containers/${CID}/start`, token, { 'X-ODW-Actor': evil });
    assert.equal(res.status, 200);
    const row = auditFor('edge-local').find((r) => r.action === 'start' && r.container_id === CID);
    assert.equal(row.username, 'central');
    assert.ok(!seen.join('\n').includes('DROP'));
    const ok = await postAgent(`/api/agent/v1/containers/${CID}/start`, token, { 'X-ODW-Actor': 'alice@example.com' });
    assert.equal(ok.status, 200);
    assert.ok(auditFor('edge-local').some((r) => r.username === 'central (via alice@example.com)'));
  });

  test('an action that outlasts the central’s wait says the result is unknown, and is not retried', async (t) => {
    let runs = 0;
    t.mock.method(docker, 'containerAction', async () => {
      runs += 1;
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    const saved = agentClient.limits.actionTimeoutMs;
    agentClient.limits.actionTimeoutMs = 80;
    t.after(() => (agentClient.limits.actionTimeoutMs = saved));
    const res = await adminSession.post(`/api/hosts/edge-12/containers/${CID}/stop`);
    assert.equal(res.status, 502);
    assert.match(res.body.error, /result is unknown, check the container's state/);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(runs, 1);
    assert.equal(auditFor('edge-12').find((r) => r.action === 'stop' && r.result === 'error').container_id, CID);
  });

  test('an agent without the actions capability is refused with the upgrade message', async () => {
    const stub = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url.endsWith('/info'))
        return res.end(JSON.stringify({ agentVersion: '0.1.0', apiVersion: 1, capabilities: ['info', 'logs'] }));
      if (req.url.endsWith('/token')) return res.end(JSON.stringify({ name: 'old', scope: 'admin' }));
      res.statusCode = 500;
      res.end('{}');
    });
    await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
    try {
      const old = { id: 'edge-13', type: 'agent', allowInsecure: true, agentUrl: `http://127.0.0.1:${stub.address().port}`, edges: [] };
      require('../server/secrets').setToken('edge-13', token);
      await assert.rejects(hostDriver.containerAction(old, CID, 'stop'), { message: /does not run actions; upgrade it/ });
      await assert.rejects(agentClient.composeGroupAction(old, 'shop', 'stop'), { message: /does not run actions; upgrade it/ });
    } finally {
      agentClient.forgetHost('edge-13');
      stub.closeAllConnections();
      stub.close();
    }
  });
});

test.describe('a forwarded compose script outliving its host entry', () => {
  const agentCompose = require('../server/agentCompose');
  const composeScripts = require('../server/composeScripts');
  const savedHosts = [{ id: 'edge-local', name: 'Edge Local', dockerHost: null, edges: [] }];
  const entry = (url) => ({ id: 'edge-14', name: 'Edge 14', type: 'agent', allowInsecure: true, agentUrl: url, edges: [] });
  test.beforeEach((t) => {
    agentCompose.timing.pollMs = 20;
    t.after(() => {
      agentCompose.timing.pollMs = 2000;
      hosts.saveHosts(savedHosts);
      agentClient.forgetHost('edge-14');
    });
    t.mock.method(composeScripts, 'getRun', () => ({ running: true }));
    t.mock.method(docker, 'listContainers', async () => fixtures.containers);
    t.mock.method(docker, 'iconHintFor', () => null);
    t.mock.method(metricsCollector, 'getSnapshot', () => null);
  });

  async function start(newEntry) {
    hosts.saveHosts([...savedHosts, entry(agentUrl)]);
    require('../server/secrets').setToken('edge-14', token);
    agentClient.forgetHost('edge-14');
    const started = hosts.getHost('edge-14');
    // Drive watchScript through forwardGroupAction's own 202 path.
    const orig = agentClient.composeGroupAction;
    agentClient.composeGroupAction = async () => ({ status: 202, body: { script: {} } });
    try {
      await agentCompose.forwardGroupAction({
        host: started,
        project: 'shop',
        action: 'stop',
        groupContainers: fixtures.containers,
        username: 'u',
      });
    } finally {
      agentClient.composeGroupAction = orig;
    }
    hosts.saveHosts(newEntry === null ? savedHosts : [...savedHosts, newEntry]);
  }
  const rows = () => db.getAuditLog('edge-14', { limit: 50 }).filter((r) => r.action === 'stop');
  const settled = async () => {
    for (let i = 0; i < 100 && rows().some((r) => r.result === 'pending'); i++) await new Promise((r) => setTimeout(r, 20));
  };

  test('removed: rows resolve to error and no client state is recreated', async () => {
    await start(null);
    await settled();
    assert.ok(rows().every((r) => r.result === 'error' && /removed or changed/.test(r.error)));
    assert.equal(agentClient._states.has('edge-14'), false);
  });

  test('re-added at another URL: the new host’s live state is untouched', async () => {
    await start(entry('http://127.0.0.1:9'));
    const live = agentClient._states;
    agentClient.forgetHost('edge-14');
    hosts.saveHosts([...savedHosts, entry('http://127.0.0.1:9')]);
    await hostDriver.checkHost(hosts.getHost('edge-14')).catch(() => {});
    const before = live.get('edge-14');
    await settled();
    assert.equal(agentClient._states.get('edge-14'), before, 'the poller did not replace the live state');
    assert.ok(rows().every((r) => r.result === 'error'));
  });
});
