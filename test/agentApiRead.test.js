const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');

// Its own file because AGENT_ENABLED is read when server/index.js loads (see test/agentApi.test.js).
process.env.AGENT_ENABLED = 'true';
process.env.SESSION_SECRET = 'agent-read-test-secret';
delete process.env.AGENT_HOST_ID;
const TEST_DB_PATH = path.join(os.tmpdir(), `opendockwatch-agent-read-test-${process.pid}.db`);
process.env.OPENDOCKWATCH_DB_PATH = TEST_DB_PATH;

const request = require('supertest');
const { app, slowThresholdFor } = require('../server/index');
const db = require('../server/db');
const docker = require('../server/docker');
const hosts = require('../server/hosts');
const hostDriver = require('../server/hostDriver');
const metricsCollector = require('../server/metricsCollector');
const eventWatcher = require('../server/eventWatcher');
const agentEvents = require('../server/agentEvents');
const { clearAllSlowCaches } = require('../server/slowCache');
const { failureLimiter } = require('../server/apiTokens');
const { isStreamingPath } = require('../server/routes/middleware');
const { version } = require('../package.json');

const BASE = '/api/agent/v1';
const LOCAL = { id: 'edge-local', name: 'Edge Local' };
const tokens = {
  read: db.createApiToken({ name: 'central-read', scope: 'read' }).token,
  logs: db.createApiToken({ name: 'central-logs', scope: 'logs' }).token,
  admin: db.createApiToken({ name: 'central-admin', scope: 'admin' }).token,
};

test.after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(TEST_DB_PATH + suffix, { force: true });
});

test.beforeEach((t) => {
  failureLimiter.resetKey('::ffff:127.0.0.1');
  failureLimiter.resetKey('127.0.0.1');
  failureLimiter.resetKey('::1');
  clearAllSlowCaches();
  delete process.env.AGENT_HOST_ID;
  t.mock.method(hosts, 'loadHosts', () => [LOCAL]);
  t.mock.method(metricsCollector, 'getSnapshot', () => null);
});

const get = (url, scope = 'read') =>
  request(app)
    .get(BASE + url)
    .set('Authorization', `Bearer ${tokens[scope]}`);
const stubHosts = (t, list) => t.mock.method(hosts, 'loadHosts', () => list);
const stubSnapshot = (t, snapshot) => t.mock.method(metricsCollector, 'getSnapshot', () => snapshot);
const readySnapshot = (extra = {}) => ({ ts: Date.now(), reachable: true, statsTs: Date.now(), containers: [], stats: {}, ...extra });

// A stand-in for the `docker events` child: only stdout/stderr, 'close'/'error' and kill() are used.
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

test.describe('contract: each JSON endpoint returns what the docker function returned', () => {
  const containers = [
    { id: 'abc123def456', name: 'web', image: 'nginx', state: 'running', health: 'healthy', composeProject: 'shop', alertsDisabled: false },
  ];
  const stats = {
    abc123def456: { cpuPerc: '1.00%', memUsage: '10MiB / 1GiB', netRxBytes: 100, netTxBytes: 200, blockReadBytes: 3, blockWriteBytes: 4 },
  };
  const hostInfo = {
    ncpu: 4,
    memTotalBytes: 8e9,
    serverVersion: '27.0.0',
    engine: 'docker',
    containers: 1,
    containersRunning: 1,
    hostname: 'edge',
  };

  test('/containers adds only iconHint to each row', async (t) => {
    t.mock.method(hostDriver, 'listContainers', async () => containers);
    t.mock.method(docker, 'iconHintFor', () => 'nginx');
    const res = await get('/containers');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, [{ ...containers[0], iconHint: 'nginx' }]);
  });

  test('/containers serves the snapshot, and ?fresh=1 bypasses it', async (t) => {
    stubSnapshot(t, readySnapshot({ containers }));
    const live = t.mock.method(hostDriver, 'listContainers', async () => []);
    assert.equal((await get('/containers')).body.length, 1);
    assert.equal(live.mock.callCount(), 0);
    assert.equal((await get('/containers?fresh=1')).body.length, 0);
    assert.equal(live.mock.callCount(), 1);
  });

  test('/containers goes live when the snapshot has no stats poll yet', async (t) => {
    stubSnapshot(t, readySnapshot({ statsTs: undefined, containers: [{ id: 'old' }] }));
    t.mock.method(hostDriver, 'listContainers', async () => containers);
    assert.equal((await get('/containers')).body[0].id, 'abc123def456');
  });

  test('/stats: the snapshot with its raw counters, else the live call', async (t) => {
    const snap = stubSnapshot(t, readySnapshot({ stats: { abc123def456: { ...stats.abc123def456, netRxRate: 5 } } }));
    const live = t.mock.method(hostDriver, 'getStats', async () => stats);
    const served = await get('/stats');
    assert.equal(served.body.abc123def456.netRxBytes, 100);
    assert.equal(served.body.abc123def456.blockWriteBytes, 4);
    assert.equal(live.mock.callCount(), 0);
    snap.mock.mockImplementation(() => null);
    assert.deepEqual((await get('/stats')).body, stats);
  });

  test('/host-info', async (t) => {
    t.mock.method(hostDriver, 'getHostInfo', async () => hostInfo);
    assert.deepEqual((await get('/host-info')).body, hostInfo);
    stubSnapshot(t, readySnapshot({ hostInfo: { ...hostInfo, containers: 9 } }));
    assert.equal((await get('/host-info')).body.containers, 9);
  });

  test('/check', async (t) => {
    t.mock.method(hostDriver, 'checkHost', async () => true);
    assert.deepEqual((await get('/check')).body, { reachable: true });
    stubSnapshot(t, readySnapshot({ reachable: false }));
    assert.deepEqual((await get('/check')).body, { reachable: false });
  });

  test('/disk-usage: {rows, error} from the snapshot, else live', async (t) => {
    const rows = [{ type: 'Images', size: '1GB' }];
    t.mock.method(hostDriver, 'getDiskUsage', async () => rows);
    assert.deepEqual((await get('/disk-usage')).body, { rows, error: null });
    stubSnapshot(t, readySnapshot({ diskUsage: null, diskUsageError: 'timed out' }));
    assert.deepEqual((await get('/disk-usage')).body, { rows: [], error: 'timed out' });
  });

  test('/disk-usage/images, /networks, /topology-meta, /topology', async (t) => {
    const images = [{ id: 'sha256:aa', size: 1 }];
    const networks = [{ id: 'n1', name: 'shop_default', builtin: false }];
    const meta = { ts: 1, signature: 'abc', dependsOnRaw: '', customDependsOnRaw: '', mountsRaw: '' };
    const topology = { nodes: [{ id: 'abc123def456' }], edges: [] };
    t.mock.method(hostDriver, 'getDiskUsageImages', async () => images);
    t.mock.method(hostDriver, 'getNetworks', async () => networks);
    const metaStub = t.mock.method(hostDriver, 'getTopologyMeta', async () => meta);
    const topoStub = t.mock.method(hostDriver, 'getTopology', async () => topology);
    t.mock.method(hostDriver, 'listContainers', async () => containers);
    assert.deepEqual((await get('/disk-usage/images')).body, images);
    assert.deepEqual((await get('/networks')).body, networks);
    assert.deepEqual((await get('/topology-meta')).body, meta);
    assert.deepEqual(metaStub.mock.calls[0].arguments[1], containers, 'meta is built from the agent own containers');
    const snapshot = readySnapshot();
    stubSnapshot(t, snapshot);
    assert.deepEqual((await get('/topology')).body, topology);
    assert.equal(topoStub.mock.calls[0].arguments[1], snapshot);
  });

  test('/inventory/df returns getInventoryDf verbatim and caches it briefly', async (t) => {
    const df = { images: [{ id: 'a' }], volumes: [], buildCache: [] };
    const stub = t.mock.method(hostDriver, 'getInventoryDf', async () => df);
    assert.deepEqual((await get('/inventory/df')).body, df);
    assert.deepEqual((await get('/inventory/df')).body, df);
    assert.equal(stub.mock.callCount(), 1);
  });

  test('/inventory/df answers 202 when the call outlasts the wait, and serves it once it lands', async (t) => {
    const df = { images: [], volumes: [], buildCache: [] };
    let finish;
    t.mock.method(hostDriver, 'getInventoryDf', () => new Promise((resolve) => (finish = () => resolve(df))));
    const { createSlowCache } = require('../server/slowCache');
    const cache = createSlowCache(() => hostDriver.getInventoryDf(LOCAL), { ttlMs: 60_000, waitMs: 20 });
    assert.deepEqual(await cache.get(LOCAL), { pending: true });
    assert.deepEqual(await cache.get(LOCAL), { pending: true }, 'a second caller shares the one call');
    assert.equal(hostDriver.getInventoryDf.mock.callCount(), 1);
    finish();
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(await cache.get(LOCAL), { value: df });
  });

  test('a failing slow call rejects the waiting caller and is retried next time', async (t) => {
    const stub = t.mock.method(hostDriver, 'getNetworks', async () => {
      throw Object.assign(new Error('boom'), { stderr: 'daemon down' });
    });
    const res = await get('/networks');
    assert.equal(res.status, 502);
    assert.equal(res.body.error, 'daemon down');
    await get('/networks');
    assert.equal(stub.mock.callCount(), 2);
  });

  test('/images and /repo-digests send a Map as an object keyed the same way', async (t) => {
    const imgStub = t.mock.method(
      hostDriver,
      'getContainerImages',
      async () => new Map([['abc123def456', { imageId: 'sha256:aa', configImage: 'nginx' }]])
    );
    const digestStub = t.mock.method(hostDriver, 'getImageRepoDigests', async () => new Map([['sha256:aa', ['nginx@sha256:bb']]]));
    const imgs = await get('/images?ids=abc123def456,def456abc123');
    assert.deepEqual(imgs.body, { abc123def456: { imageId: 'sha256:aa', configImage: 'nginx' } });
    assert.deepEqual(imgStub.mock.calls[0].arguments[1], ['abc123def456', 'def456abc123']);
    const digests = await get(`/repo-digests?ids=sha256:${'a'.repeat(64)},${'b'.repeat(12)}`);
    assert.deepEqual(digests.body, { 'sha256:aa': ['nginx@sha256:bb'] });
    assert.equal(digestStub.mock.calls[0].arguments[1].length, 2);
    await get('/images');
    assert.deepEqual(imgStub.mock.calls[1].arguments[1], [], 'no ids reaches the function as an empty list');
  });

  test('/containers/:id/status and /restart-policy', async (t) => {
    t.mock.method(hostDriver, 'getContainerStatus', async () => 'running');
    t.mock.method(hostDriver, 'getRestartPolicy', async () => null);
    assert.equal((await get('/containers/web/status')).body, 'running');
    const policy = await get('/containers/web/restart-policy');
    assert.equal(policy.status, 200);
    assert.equal(policy.body, null);
  });
});

test.describe('/info', () => {
  test('reports version, api version, capabilities, host, engine and time', async (t) => {
    stubSnapshot(t, readySnapshot({ hostInfo: { engine: 'podman', hostname: 'edge' } }));
    const before = Date.now();
    const res = await get('/info');
    assert.equal(res.status, 200);
    assert.equal(res.body.agentVersion, version);
    assert.equal(res.body.apiVersion, 1);
    assert.ok(res.body.capabilities.includes('events'));
    assert.ok(res.body.capabilities.includes('actions'));
    assert.deepEqual(res.body.host, { id: 'edge-local', name: 'Edge Local' });
    assert.equal(res.body.engine, 'podman');
    assert.ok(res.body.serverTime >= before);
  });

  test('engine is null while unknown', async () => {
    assert.equal((await get('/info')).body.engine, null);
  });
});

test.describe('scopes', () => {
  test('top needs admin; a read or logs token gets 403 and admin gets 200', async (t) => {
    const top = t.mock.method(hostDriver, 'getContainerTop', async () => ({ titles: ['PID'], rows: [['1']] }));
    assert.equal((await get('/containers/web/top', 'read')).status, 403);
    assert.equal((await get('/containers/web/top', 'logs')).status, 403);
    assert.equal(top.mock.callCount(), 0);
    const ok = await get('/containers/web/top', 'admin');
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { titles: ['PID'], rows: [['1']] });
  });

  test('top: a stopped container is a 409', async (t) => {
    t.mock.method(hostDriver, 'getContainerTop', async () => {
      throw Object.assign(new Error('x'), { stderr: 'Container abc is not running' });
    });
    assert.equal((await get('/containers/web/top', 'admin')).status, 409);
  });

  test('inspect is masked for read and unmasked for admin', async (t) => {
    const inspect = { env: ['DB_PASSWORD=hunter2'], healthcheck: { command: 'curl -u a:b x' } };
    t.mock.method(hostDriver, 'getContainerInspect', async () => inspect);
    const masked = await get('/containers/web/inspect', 'read');
    assert.equal(masked.status, 200);
    assert.ok(!JSON.stringify(masked.body).includes('hunter2'));
    assert.deepEqual(masked.body, docker.maskInspectForViewer(inspect));
    assert.deepEqual((await get('/containers/web/inspect', 'admin')).body, inspect);
  });

  test('every data endpoint refuses a missing token', async () => {
    for (const url of ['/info', '/check', '/containers', '/stats', '/events', '/containers/web/top']) {
      assert.equal((await request(app).get(BASE + url)).status, 401, url);
    }
  });
});

test.describe('host selection', () => {
  test('defaults to the host with no dockerHost', async (t) => {
    stubHosts(t, [{ id: 'remote', dockerHost: 'ssh://u@h' }, LOCAL]);
    assert.equal((await get('/info')).body.host.id, 'edge-local');
  });

  test('AGENT_HOST_ID picks a unix:// host', async (t) => {
    stubHosts(t, [LOCAL, { id: 'podman', name: 'Podman', dockerHost: 'unix:///run/podman/podman.sock' }]);
    process.env.AGENT_HOST_ID = 'podman';
    const stub = t.mock.method(hostDriver, 'listContainers', async () => []);
    assert.equal((await get('/info')).body.host.id, 'podman');
    await get('/containers');
    assert.equal(stub.mock.calls[0].arguments[0].dockerHost, 'unix:///run/podman/podman.sock');
  });

  test('an ssh:// host is refused with 503 and nothing is called', async (t) => {
    stubHosts(t, [LOCAL, { id: 'far', dockerHost: 'ssh://u@h' }]);
    process.env.AGENT_HOST_ID = 'far';
    const stub = t.mock.method(hostDriver, 'listContainers', async () => []);
    const res = await get('/containers');
    assert.equal(res.status, 503);
    assert.match(res.body.error, /far/);
    assert.equal(stub.mock.callCount(), 0);
  });

  test('an unknown AGENT_HOST_ID, and no eligible host at all, are 503', async (t) => {
    process.env.AGENT_HOST_ID = 'nope';
    assert.equal((await get('/stats')).status, 503);
    delete process.env.AGENT_HOST_ID;
    stubHosts(t, [{ id: 'far', dockerHost: 'ssh://u@h' }]);
    const res = await get('/stats');
    assert.equal(res.status, 503);
    assert.match(res.body.error, /no eligible host/);
    stubHosts(t, [{ id: 'c', type: 'agent', agentUrl: 'https://x' }]);
    assert.equal((await get('/stats')).status, 503);
  });
});

test.describe('validation', () => {
  test('bad container ids are 400 on every :id route', async () => {
    for (const suffix of ['inspect', 'status', 'restart-policy']) {
      assert.equal((await get(`/containers/-rf/${suffix}`)).status, 400, suffix);
    }
    assert.equal((await get('/containers/-rf/top', 'admin')).status, 400);
  });

  test('bad ids, bad separators and too many ids are 400 and never reach docker', async (t) => {
    const imgs = t.mock.method(hostDriver, 'getContainerImages', async () => new Map());
    const digs = t.mock.method(hostDriver, 'getImageRepoDigests', async () => new Map());
    for (const url of [
      '/images?ids=-x',
      '/images?ids=a,,b',
      '/images?ids=a&ids=b',
      '/images?ids=a%20b',
      '/repo-digests?ids=--help',
      '/repo-digests?ids=sha256:zz',
      '/repo-digests?ids=abc',
    ]) {
      assert.equal((await get(url)).status, 400, url);
    }
    const many = Array.from({ length: 501 }, (_, i) => `c${i}`).join(',');
    assert.equal((await get(`/images?ids=${many}`)).status, 400);
    const ok = Array.from({ length: 500 }, (_, i) => `c${i}`).join(',');
    assert.equal((await get(`/images?ids=${ok}`)).status, 200);
    assert.equal(imgs.mock.callCount(), 1);
    assert.equal(digs.mock.callCount(), 0);
  });

  test('events: a garbled since is a 400', async () => {
    for (const since of ['abc', '-5', '1.5', '1e3', '12345678901234567']) {
      assert.equal((await get(`/events?since=${since}`)).status, 400, since);
    }
  });
});

test.describe('timeouts', () => {
  test('the event stream is exempt from requestTimeout, the UI events list is not', () => {
    assert.equal(isStreamingPath('/api/agent/v1/events'), true);
    assert.equal(isStreamingPath('/api/hosts/h1/events'), false);
    assert.equal(isStreamingPath('/api/agent/v1/containers'), false);
  });

  test('slow agent paths get a long slow-request threshold', () => {
    assert.ok(slowThresholdFor('/api/agent/v1/disk-usage') > 5000);
    assert.ok(slowThresholdFor('/api/agent/v1/inventory/df') > 5000);
    assert.ok(slowThresholdFor('/api/agent/v1/networks') > 5000);
    assert.equal(slowThresholdFor('/api/agent/v1/stats'), 5000);
  });
});

test.describe('/events', () => {
  let server;
  let port;
  test.before(async () => {
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    port = server.address().port;
  });
  test.after(() => {
    agentEvents.closeAll();
    server.closeAllConnections();
    server.close();
  });

  function openStream(url = '/events', scope = 'read') {
    return new Promise((resolve) => {
      const out = { chunks: '', ended: false };
      const req = http.get({ port, path: BASE + url, headers: { Authorization: `Bearer ${tokens[scope]}` } }, (res) => {
        out.res = res;
        out.status = res.statusCode;
        res.setEncoding('utf8');
        res.on('data', (d) => (out.chunks += d));
        res.on('end', () => (out.ended = true));
        res.on('close', () => (out.ended = true));
        resolve(out);
      });
      out.destroy = () => req.destroy();
      req.on('error', () => {});
    });
  }
  const until = async (cond) => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(cond(), 'condition not met in time');
  };
  function stubStream(t) {
    const calls = [];
    const children = [];
    t.mock.method(hostDriver, 'streamEvents', (...args) => {
      const child = fakeChild();
      calls.push(args);
      children.push(child);
      return child;
    });
    return { calls, children };
  }

  test('raw NDJSON lines reach the client unchanged, whole lines only, blanks dropped', async (t) => {
    const { children } = stubStream(t);
    const s = await openStream();
    assert.equal(s.status, 200);
    assert.match(s.res.headers['content-type'], /application\/x-ndjson/);
    await until(() => children.length === 1);
    const a = '{"Type":"container","Action":"start","Actor":{"ID":"abc","Attributes":{"name":"web"}},"time":1700000000}';
    const b = '{"Type":"container","Action":"die","time":1700000001}';
    children[0].stdout.emit('data', Buffer.from(`${a}\n\n${b.slice(0, 20)}`));
    children[0].stdout.emit('data', Buffer.from(`${b.slice(20)}\n`));
    await until(() => s.chunks.includes('die'));
    assert.equal(s.chunks, `${a}\n${b}\n`);
    s.destroy();
    await until(() => children[0].killed);
  });

  test('no since leaves streamEvents with just the host; since is passed as a number', async (t) => {
    const { calls, children } = stubStream(t);
    const one = await openStream();
    await until(() => calls.length === 1);
    assert.equal(calls[0].length, 1);
    assert.equal(calls[0][0].id, 'edge-local');
    const two = await openStream('/events?since=1700000000123');
    await until(() => calls.length === 2);
    assert.deepEqual(calls[1][1], { since: 1700000000123 });
    one.destroy();
    two.destroy();
    await until(() => children.every((c) => c.killed));
  });

  test('the child is killed when the client disconnects, and the slot frees', async (t) => {
    const { children } = stubStream(t);
    const s = await openStream();
    await until(() => children.length === 1);
    assert.equal(agentEvents.openCount(), 1);
    s.destroy();
    await until(() => children[0].killed);
    await until(() => agentEvents.openCount() === 0);
  });

  test('the response ends and the child is killed when the child closes or errors', async (t) => {
    const { children } = stubStream(t);
    const a = await openStream();
    const b = await openStream();
    await until(() => children.length === 2);
    children[0].emit('close', 0, null);
    children[1].emit('error', new Error('spawn docker ENOENT'));
    await until(() => a.ended && b.ended);
    assert.ok(children[0].killed && children[1].killed);
    await until(() => agentEvents.openCount() === 0);
  });

  test('a throwing stdout chunk cannot escape the handler', async (t) => {
    const { children } = stubStream(t);
    const s = await openStream();
    await until(() => children.length === 1);
    assert.doesNotThrow(() =>
      children[0].stdout.emit('data', {
        toString: () => {
          throw new Error('bad chunk');
        },
      })
    );
    children[0].stdout.emit('data', Buffer.from('{"Type":"container"}\n'));
    await until(() => s.chunks.includes('container'));
    s.destroy();
  });

  test('reconnecting more often than the failure limit never locks the central out', async (t) => {
    stubStream(t);
    for (let i = 0; i < 14; i++) {
      const s = await openStream();
      assert.equal(s.status, 200, 'stream ' + i);
      s.destroy();
      await until(() => agentEvents.openCount() === 0);
    }
    assert.equal((await get('/info')).status, 200);
  });

  // The same gap for an ordinary request: a central that gives up on a slow call never lets the
  // response 'finish', so without the early refund each abandoned call would count as a failure.
  test('abandoning slow requests more often than the failure limit never locks the central out', async (t) => {
    const pending = [];
    t.mock.method(docker, 'getContainerStatus', () => new Promise((resolve) => pending.push(resolve)));
    for (let i = 0; i < 14; i++) {
      const s = await new Promise((resolve) => {
        const req = http.get({ port, path: BASE + '/containers/abc123def456/status', headers: { Authorization: `Bearer ${tokens.read}` } });
        req.on('error', () => {});
        resolve({ destroy: () => req.destroy() });
      });
      await until(() => pending.length === i + 1);
      s.destroy();
    }
    pending.forEach((resolve) => resolve('running'));
    assert.equal((await get('/info')).status, 200, 'abandoned requests with a valid token were counted as failures');
  });

  test('at the stream cap another token gets 429 and spawns nothing', async (t) => {
    const { children } = stubStream(t);
    const held = [];
    for (let i = 0; i < agentEvents.MAX_EVENT_STREAMS; i++) held.push(await openStream());
    await until(() => children.length === agentEvents.MAX_EVENT_STREAMS);
    const over = await get('/events', 'admin');
    assert.equal(over.status, 429);
    assert.equal(children.length, agentEvents.MAX_EVENT_STREAMS);
    held[0].destroy();
    await until(() => agentEvents.openCount() === agentEvents.MAX_EVENT_STREAMS - 1);
    const again = await openStream('/events', 'admin');
    assert.equal(again.status, 200);
    held.forEach((h) => h.destroy());
    again.destroy();
    await until(() => agentEvents.openCount() === 0);
  });

  // A central that vanished without closing leaves half-open streams; its reconnect must not be refused.
  test('at the stream cap the same token replaces its own oldest stream', async (t) => {
    const { children } = stubStream(t);
    const held = [];
    for (let i = 0; i < agentEvents.MAX_EVENT_STREAMS; i++) held.push(await openStream());
    await until(() => children.length === agentEvents.MAX_EVENT_STREAMS);
    const fresh = await openStream();
    assert.equal(fresh.status, 200);
    await until(() => children.length === agentEvents.MAX_EVENT_STREAMS + 1);
    await until(() => held[0].ended);
    assert.equal(children[0].killed, true, 'the oldest stream was not ended');
    assert.equal(agentEvents.openCount(), agentEvents.MAX_EVENT_STREAMS);
    held.forEach((h) => h.destroy());
    fresh.destroy();
    await until(() => agentEvents.openCount() === 0);
  });

  test('a synthesized Podman health transition appears as a docker-shaped line, only for its host', async (t) => {
    const { children } = stubStream(t);
    const s = await openStream();
    await until(() => children.length === 1);
    const container = { id: 'abc123def456', name: 'web', composeProject: 'shop' };
    const event = eventWatcher.healthTransitionEvent(LOCAL, container, 'unhealthy', 1700000005678);
    eventWatcher.synthesizedEvents.emit(
      'host:someone-else',
      eventWatcher.healthTransitionEvent({ id: 'someone-else' }, container, 'healthy')
    );
    eventWatcher.synthesizedEvents.emit(`host:${LOCAL.id}`, event);
    await until(() => s.chunks.includes('health_status'));
    const lines = s.chunks.trim().split('\n');
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.equal(line.Type, 'container');
    assert.equal(line.Action, 'health_status: unhealthy');
    assert.equal(line.Actor.ID, 'abc123def456');
    assert.equal(line.Actor.Attributes.name, 'web');
    assert.equal(line.time, 1700000005);
    assert.ok(line.timeNano > 0);
    // The central's own line parser reads it as the transition it is.
    const parsed = eventWatcher.parseEventLine(lines[0], LOCAL);
    assert.equal(parsed.action, 'health_status: unhealthy');
    assert.equal(parsed.containerId, 'abc123def456');
    assert.equal(eventWatcher.isBareHealthEvent(parsed), false);
    s.destroy();
    await until(() => children[0].killed);
    assert.equal(eventWatcher.synthesizedEvents.listenerCount(`host:${LOCAL.id}`), 0, 'the listener must be removed');
  });

  test('ingestEvent republishes only synthesized events', (t) => {
    t.mock.method(db, 'insertEvent', () => {});
    const seen = [];
    const listener = (e) => seen.push(e);
    eventWatcher.synthesizedEvents.on('host:ing-host', listener);
    const c = { id: 'abc123def456', name: 'web' };
    eventWatcher.ingestEvent(eventWatcher.healthTransitionEvent({ id: 'ing-host' }, c, 'healthy'));
    eventWatcher.ingestEvent({
      hostId: 'ing-host',
      containerId: 'abc123def456',
      action: 'start',
      ts: 1,
      raw: { Type: 'container', Action: 'start' },
    });
    eventWatcher.synthesizedEvents.off('host:ing-host', listener);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].action, 'health_status: healthy');
  });

  test('blank heartbeat lines are skipped by the central-side line handling', () => {
    assert.equal(eventWatcher.parseEventLine('', LOCAL), null);
    assert.ok(agentEvents.HEARTBEAT_MS < 60_000, 'must beat a default 60s proxy idle timeout');
  });
});

test('streamEvents argv: unchanged without options, --since in fractional unix seconds with', () => {
  const base = ['events', '--format', '{{json .}}'];
  assert.deepEqual(docker.eventsArgs({ id: 'h' }), base);
  assert.deepEqual(docker.eventsArgs({ id: 'h' }, {}), base);
  assert.deepEqual(docker.eventsArgs({ id: 'h', dockerHost: 'ssh://u@h' }), ['-H', 'ssh://u@h', ...base]);
  assert.deepEqual(docker.eventsArgs({ id: 'h' }, { since: 1700000000123 }), [...base, '--since', '1700000000.123']);
  assert.deepEqual(docker.eventsArgs({ id: 'h' }, { since: 'x' }), base);
});
