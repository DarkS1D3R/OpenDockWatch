const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odw-agentclient-'));
process.env.OPENDOCKWATCH_SECRETS_PATH = path.join(dir, 'secrets.json');
process.env.SECRETS_KEY = crypto.randomBytes(32).toString('hex');

const agentClient = require('../server/agentClient');
const secrets = require('../server/secrets');
const docker = require('../server/docker');

const TOKEN = `odw_${crypto.randomBytes(32).toString('base64url')}`;
const BASE = '/api/agent/v1';
const defaultLimits = { ...agentClient.limits };
const servers = [];

test.before(() => secrets.setToken('edge-01', TOKEN));
test.after(() => {
  for (const s of servers) s.closeAllConnections();
  fs.rmSync(dir, { recursive: true, force: true });
});
test.beforeEach(() => {
  Object.assign(agentClient.limits, defaultLimits);
  agentClient.forgetHost('edge-01');
  docker.noteHostReachable('edge-01');
});

const INFO = {
  agentVersion: '2.9.6',
  apiVersion: 1,
  capabilities: ['info'],
  host: { id: 'local', name: 'Edge' },
  engine: 'docker',
  serverTime: 1,
};

// A fake agent: `routes` maps a path (after /api/agent/v1) to a function(req, res) or a JSON value.
async function startAgent(routes = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const route = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : null;
    requests.push({ path: route, search: url.search, auth: req.headers.authorization });
    const entry = { '/info': INFO, '/token': { name: 'central', scope: 'admin' }, ...routes }[route];
    if (entry === undefined) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end('{"error":"not found"}');
    }
    if (typeof entry === 'function') return entry(req, res, url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(entry));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const host = { id: 'edge-01', type: 'agent', allowInsecure: true, agentUrl: `http://127.0.0.1:${server.address().port}`, edges: [] };
  return { host, requests, server };
}

const json = (status, body) => (req, res) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

test.describe('version check and errors', () => {
  test('refuses an agent whose API version is not 1, with a clear error, before any data call', async () => {
    const { host, requests } = await startAgent({ '/info': { ...INFO, apiVersion: 2 }, '/stats': {} });
    await assert.rejects(agentClient.getStats(host), {
      code: 'EAGENTVERSION',
      message: /speaks API version 2 but this OpenDockWatch speaks version 1/,
    });
    assert.ok(!requests.some((r) => r.path === '/stats'));
    assert.match(docker.lastCheckError('edge-01'), /API version 2/);
  });

  test('a missing apiVersion is refused too', async () => {
    const { host } = await startAgent({ '/info': { agentVersion: '1.0.0' } });
    await assert.rejects(agentClient.getStats(host), { code: 'EAGENTVERSION' });
  });

  test('a 401 names the token as the problem and feeds the failure reason', async () => {
    const { host } = await startAgent({ '/info': json(401, { error: 'unauthorized' }) });
    await assert.rejects(agentClient.getStats(host), { message: /rejected the token \(401\)/ });
    assert.match(docker.lastCheckError('edge-01'), /rejected the token/);
  });

  test('a refused connection reports ECONNREFUSED', async () => {
    const { host, server } = await startAgent();
    await new Promise((resolve) => server.close(resolve));
    await assert.rejects(agentClient.getStats(host), { code: 'ECONNREFUSED', message: /connection refused \(ECONNREFUSED\)/ });
    assert.match(docker.lastCheckError('edge-01'), /connection refused/);
  });

  test('every call has a timeout', async () => {
    agentClient.limits.requestTimeoutMs = 80;
    const { host } = await startAgent({ '/stats': () => {} });
    await assert.rejects(agentClient.getStats(host), { timedOut: true, message: /did not answer \/stats within 80ms/ });
    assert.match(docker.lastCheckError('edge-01'), /did not answer/);
  });

  test('a redirect is an error and is never followed', async () => {
    const target = await startAgent({ '/stats': {} });
    const { host } = await startAgent({
      '/stats': (req, res) => {
        res.writeHead(302, { Location: `${target.host.agentUrl}${BASE}/stats` });
        res.end();
      },
    });
    await assert.rejects(agentClient.getStats(host), { message: /redirect \(302\); redirects are never followed/ });
    assert.equal(target.requests.length, 0, 'the other host never saw the token');
  });

  test('an error from the agent keeps its text, and a 403 says the scope is too low', async () => {
    const { host } = await startAgent({
      '/stats': json(502, { error: 'Cannot connect to the Docker daemon' }),
      '/containers/abc/top': json(403, { error: 'forbidden' }),
    });
    await assert.rejects(
      agentClient.getStats(host),
      (err) => err.stderr === 'Cannot connect to the Docker daemon' && /answered 502/.test(err.message)
    );
    await assert.rejects(agentClient.getContainerTop(host, 'abc'), { message: /scope is too low/ });
  });

  test('no error message or failure reason contains the token', async () => {
    const cases = [json(401, {}), json(500, { error: 'boom' }), () => {}];
    for (const entry of cases) {
      agentClient.forgetHost('edge-01');
      agentClient.limits.requestTimeoutMs = 60;
      const { host } = await startAgent({ '/info': entry });
      try {
        await agentClient.getStats(host);
        assert.fail('should reject');
      } catch (err) {
        assert.ok(!err.message.includes(TOKEN));
      }
      assert.ok(!String(docker.lastCheckError('edge-01')).includes(TOKEN));
    }
  });

  test('a success after failures clears the failure reason', async () => {
    const { host } = await startAgent({ '/stats': {} });
    docker.noteHostFailure('edge-01', new Error('old'));
    await agentClient.getStats(host);
    assert.equal(docker.lastCheckError('edge-01'), null);
  });

  test('a 4xx about one container is not a reachability failure', async () => {
    const { host } = await startAgent({ '/containers/abc/top': json(409, { error: 'container is not running' }) });
    docker.noteHostFailure('edge-01', new Error('earlier'));
    await assert.rejects(agentClient.getContainerTop(host, 'abc'), (err) => err.stderr === 'container is not running');
    assert.equal(docker.lastCheckError('edge-01'), 'earlier');
  });

  test('a stored-token problem fails with the SECRETS_KEY message and makes no request', async () => {
    const { host, requests } = await startAgent({ '/stats': {} });
    const key = process.env.SECRETS_KEY;
    delete process.env.SECRETS_KEY;
    try {
      await assert.rejects(agentClient.getStats(host), { code: 'no_key' });
    } finally {
      process.env.SECRETS_KEY = key;
    }
    assert.equal(requests.length, 0);
  });

  test('a bad agentUrl in hosts.json fails clearly instead of connecting', async () => {
    await assert.rejects(
      agentClient.getStats({ id: 'edge-01', type: 'agent', allowInsecure: true, agentUrl: 'http://user:pw@example.com' }),
      {
        code: 'EAGENTURL',
      }
    );
  });
});

test.describe('requests', () => {
  test('sends the bearer token on every call and exposes the agent facts', async () => {
    const { host, requests } = await startAgent({ '/stats': {} });
    await agentClient.getStats(host);
    assert.deepEqual(
      requests.map((r) => r.path),
      ['/info', '/token', '/stats']
    );
    assert.ok(requests.every((r) => r.auth === `Bearer ${TOKEN}`));
    assert.deepEqual(agentClient.getFacts('edge-01'), {
      version: '2.9.6',
      apiVersion: 1,
      scope: 'admin',
      engine: 'docker',
      capabilities: ['info'],
      error: null,
    });
  });

  test('the version check runs once, not on every call', async () => {
    const { host, requests } = await startAgent({ '/stats': {} });
    await Promise.all([agentClient.getStats(host), agentClient.getStats(host), agentClient.getStats(host)]);
    await agentClient.getStats(host);
    assert.equal(requests.filter((r) => r.path === '/info').length, 1);
  });

  test('a failure clears the cached check, so an upgraded agent is re-checked', async () => {
    let calls = 0;
    const { host, requests } = await startAgent({
      '/stats': (req, res) => {
        calls += 1;
        return calls === 1 ? json(401, {})(req, res) : json(200, {})(req, res);
      },
    });
    await assert.rejects(agentClient.getStats(host));
    await agentClient.getStats(host);
    assert.equal(requests.filter((r) => r.path === '/info').length, 2);
  });

  test('at most maxConcurrent requests are in flight to one host', async () => {
    agentClient.limits.maxConcurrent = 2;
    let active = 0;
    let peak = 0;
    const { host } = await startAgent({
      '/stats': (req, res) => {
        active += 1;
        peak = Math.max(peak, active);
        setTimeout(() => {
          active -= 1;
          json(200, {})(req, res);
        }, 40);
      },
    });
    await agentClient.getHostInfo(host).catch(() => {}); // primes the version check
    await Promise.all(Array.from({ length: 8 }, () => agentClient.getStats(host)));
    assert.equal(peak, 2);
  });

  test('a request that cannot get a slot in time fails instead of piling up', async () => {
    agentClient.limits.maxConcurrent = 1;
    agentClient.limits.maxQueueWaitMs = 30;
    const { host } = await startAgent({ '/stats': (req, res) => setTimeout(() => json(200, {})(req, res), 200) });
    await agentClient.getHostInfo(host).catch(() => {});
    const slow = agentClient.getStats(host);
    await assert.rejects(agentClient.getStats(host), { message: /busy: 1 requests already in flight/ });
    await slow;
  });

  test('a container id that could be a path is refused before any request', async () => {
    const { host, requests } = await startAgent();
    await assert.rejects(agentClient.getContainerInspect(host, '../token'), { message: /invalid container id/ });
    await assert.rejects(agentClient.getContainerTop(host, 'a/b'), { message: /invalid container id/ });
    assert.equal(requests.length, 0);
    assert.equal(await agentClient.getContainerStatus(host, '-rf'), null);
  });
});

test.describe('shapes', () => {
  test('listContainers drops iconHint from the rows and keeps it for iconHintFor', async () => {
    const rows = [
      { id: 'abc123def456', name: 'web', state: 'running' },
      { id: 'fff000fff000', name: 'db', state: 'running' },
    ];
    const { host } = await startAgent({ '/containers': rows.map((r, i) => ({ ...r, iconHint: i === 0 ? 'nginx' : null })) });
    assert.deepEqual(await agentClient.listContainers(host), rows);
    assert.equal(docker.iconHintFor('edge-01', 'abc123def456'), 'nginx');
    assert.equal(docker.iconHintFor('edge-01', 'fff000fff000'), null);
    docker.forgetHost('edge-01');
  });

  test('getStats drops the agent-computed rates so the central computes its own', async () => {
    const raw = { netRxBytes: 100, netTxBytes: 200, blockReadBytes: 3, blockWriteBytes: 4, cpuPerc: '1.00%' };
    const { host } = await startAgent({ '/stats': { abc: { ...raw, netRxRate: 5, netTxRate: 6, blockReadRate: 7, blockWriteRate: 8 } } });
    assert.deepEqual(await agentClient.getStats(host), { abc: raw });
  });

  test('getHostInfo fills the same cache getHostInfo on docker does', async () => {
    const info = {
      ncpu: 4,
      memTotalBytes: 8,
      serverVersion: '27',
      engine: 'podman',
      containers: 1,
      containersRunning: 1,
      hostname: 'edge',
    };
    const { host } = await startAgent({ '/host-info': info });
    assert.deepEqual(await agentClient.getHostInfo(host), info);
    assert.deepEqual(docker.cachedHostInfo('edge-01'), info);
    assert.equal(docker.hostEngine('edge-01'), 'podman');
    docker.forgetHost('edge-01');
  });

  test('images and repo digests come back as Maps, chunked at 500 ids', async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `c${String(i).padStart(11, '0')}`);
    const { host, requests } = await startAgent({
      '/images': (req, res, url) => {
        const asked = url.searchParams.get('ids').split(',');
        json(200, Object.fromEntries(asked.map((id) => [id, { imageId: `sha256:${'a'.repeat(64)}`, configImage: 'nginx:1' }])))(req, res);
      },
      '/repo-digests': { [`sha256:${'a'.repeat(64)}`]: ['nginx@sha256:abc'] },
    });
    const images = await agentClient.getContainerImages(host, ids);
    assert.ok(images instanceof Map);
    assert.equal(images.size, 1200);
    assert.deepEqual(images.get(ids[0]), { imageId: `sha256:${'a'.repeat(64)}`, configImage: 'nginx:1' });
    assert.equal(requests.filter((r) => r.path === '/images').length, 3);
    const digests = await agentClient.getImageRepoDigests(host, [`sha256:${'a'.repeat(64)}`]);
    assert.ok(digests instanceof Map);
    assert.deepEqual(digests.get(`sha256:${'a'.repeat(64)}`), ['nginx@sha256:abc']);
    await assert.rejects(agentClient.getContainerImages(host, ['bad id']), { message: /invalid id/ });
  });

  test('a 202 from /inventory/df and /networks is asked again until the data is ready', async () => {
    agentClient.limits.pendingPollMs = 5;
    let df = 0;
    let nets = 0;
    const { host } = await startAgent({
      '/inventory/df': (req, res) => (++df < 3 ? json(202, { refreshing: true }) : json(200, { images: [1] }))(req, res),
      '/networks': (req, res) => (++nets < 2 ? json(202, { refreshing: true }) : json(200, [{ name: 'n' }]))(req, res),
    });
    assert.deepEqual(await agentClient.getInventoryDf(host), { images: [1] });
    assert.deepEqual(await agentClient.getNetworks(host), [{ name: 'n' }]);
    assert.equal(df, 3);
    assert.equal(nets, 2);
  });

  test('a 202 that never resolves gives up with a clear error', async () => {
    agentClient.limits.pendingPollMs = 5;
    agentClient.limits.pendingMaxMs = 30;
    const { host } = await startAgent({ '/networks': json(202, { refreshing: true }) });
    await assert.rejects(agentClient.getNetworks(host), { message: /still measuring \/networks/ });
  });

  test('getDiskUsage returns the rows, and throws only when there are none and an error', async () => {
    const { host } = await startAgent({ '/disk-usage': { rows: [{ type: 'Images' }], error: 'x' } });
    assert.deepEqual(await agentClient.getDiskUsage(host), [{ type: 'Images' }]);
    const failing = await startAgent({ '/disk-usage': { rows: [], error: 'df timed out' } });
    await assert.rejects(agentClient.getDiskUsage(failing.host), { message: 'df timed out' });
  });

  test('getTopology swaps the agent’s manual edges for this central’s own', async () => {
    const nodes = [
      { id: 'a1', name: 'api' },
      { id: 'd1', name: 'db' },
    ];
    const { host } = await startAgent({
      '/topology': {
        nodes,
        edges: [
          { source: 'a1', target: 'd1', kind: 'network' },
          { source: 'd1', target: 'a1', kind: 'manual', label: 'theirs' },
        ],
      },
    });
    const out = await agentClient.getTopology({ ...host, edges: [{ from: 'api', to: 'db', label: 'JDBC' }] });
    assert.deepEqual(out.edges, [
      { source: 'a1', target: 'd1', kind: 'network' },
      { source: 'a1', target: 'd1', kind: 'manual', label: 'JDBC' },
    ]);
  });

  test('checkHost is false, with the reason recorded, when the agent cannot reach its daemon', async () => {
    const { host } = await startAgent({ '/check': { reachable: false } });
    assert.equal(await agentClient.checkHost(host), false);
    assert.match(docker.lastCheckError('edge-01'), /its Docker daemon is not/);
    const up = await startAgent({ '/check': { reachable: true } });
    assert.equal(await agentClient.checkHost(up.host), true);
  });

  test('checkHost is false with the real reason when the agent cannot be reached', async () => {
    const { host, server } = await startAgent();
    await new Promise((resolve) => server.close(resolve));
    assert.equal(await agentClient.checkHost(host), false);
    assert.match(docker.lastCheckError('edge-01'), /connection refused/);
  });

  test('testHostConnection re-checks the agent and reports scope and version', async () => {
    const { host } = await startAgent({ '/check': { reachable: true }, '/token': { name: 'central', scope: 'read' } });
    const meta = await agentClient.testHostConnection(host);
    assert.equal(meta.scope, 'read');
    assert.equal(meta.agentVersion, '2.9.6');
  });
});

test.describe('events', () => {
  const ev = (timeNano, action) =>
    JSON.stringify({
      Type: 'container',
      Action: action,
      Actor: { ID: 'abc', Attributes: { name: 'web' } },
      time: Math.floor(timeNano / 1e9),
      timeNano,
    });

  function collect(child) {
    const lines = [];
    child.stdout.on('data', (chunk) => lines.push(...chunk.toString().split('\n').filter(Boolean)));
    const events = { spawned: false, error: null };
    child.on('spawn', () => (events.spawned = true));
    child.on('error', (err) => (events.error = err));
    const closed = new Promise((resolve) => child.on('close', resolve));
    return { lines, events, closed };
  }

  test('streams lines, resumes with since=<last event ms>, and drops the repeated boundary event', async () => {
    const t1 = 1_700_000_000_000_000_000;
    const t2 = 1_700_000_005_123_000_000;
    let connection = 0;
    const { host, requests } = await startAgent({
      '/events': (req, res) => {
        connection += 1;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        if (connection === 1) res.write(`${ev(t1, 'start')}\n\n${ev(t2, 'die')}\n`);
        else res.write(`${ev(t2, 'die')}\n${ev(t2 + 1_000_000, 'start')}\n`);
        res.end();
      },
    });
    const first = collect(agentClient.streamEvents(host));
    await first.closed;
    assert.equal(first.events.spawned, true);
    assert.equal(first.events.error, null);
    assert.deepEqual(first.lines, [ev(t1, 'start'), ev(t2, 'die')]);

    const second = collect(agentClient.streamEvents(host));
    await second.closed;
    const eventReqs = requests.filter((r) => r.path === '/events');
    assert.equal(eventReqs[0].search, '');
    assert.equal(eventReqs[1].search, `?since=${Math.floor(t2 / 1e6)}`);
    assert.deepEqual(second.lines, [ev(t2 + 1_000_000, 'start')], 'only the new event gets through');
  });

  test('an explicit since wins over the remembered one', async () => {
    const { host, requests } = await startAgent({ '/events': (req, res) => res.end() });
    await collect(agentClient.streamEvents(host, { since: 1234 })).closed;
    assert.equal(requests.find((r) => r.path === '/events').search, '?since=1234');
  });

  test('a refused stream ends with an error, then close, so the watcher backs off and retries', async () => {
    const { host } = await startAgent({ '/events': json(429, { error: 'too many event streams (max 4)' }) });
    const run = collect(agentClient.streamEvents(host));
    await run.closed;
    assert.match(run.events.error.message, /429/);
    assert.equal(run.events.spawned, false);
  });

  test('a refused version ends the stream with the version error', async () => {
    const { host } = await startAgent({ '/info': { ...INFO, apiVersion: 3 } });
    const run = collect(agentClient.streamEvents(host));
    await run.closed;
    assert.equal(run.events.error.code, 'EAGENTVERSION');
  });

  test('an unreachable agent ends the stream with the network error', async () => {
    const { host, server } = await startAgent();
    await new Promise((resolve) => server.close(resolve));
    const run = collect(agentClient.streamEvents(host));
    await run.closed;
    assert.match(run.events.error.message, /connection refused/);
  });

  test('kill closes a stream that is open, once', async () => {
    const { host } = await startAgent({
      '/events': (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write('\n');
      },
    });
    const child = agentClient.streamEvents(host);
    let closes = 0;
    child.on('close', () => (closes += 1));
    await new Promise((resolve) => child.on('spawn', resolve));
    child.kill();
    child.kill();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(closes, 1);
  });

  test('a stream that goes silent is dropped after the idle limit', async () => {
    agentClient.limits.eventIdleMs = 60;
    const { host } = await startAgent({
      '/events': (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write('\n');
      },
    });
    const run = collect(agentClient.streamEvents(host));
    await run.closed;
    assert.match(run.events.error.message, /sent nothing/);
  });
});

test('forgetHost rejects calls still queued for a slot instead of leaving them hanging', async () => {
  agentClient.limits.maxConcurrent = 1;
  agentClient.limits.maxQueueWaitMs = 60_000;
  const { host } = await startAgent({ '/stats': () => {} });
  agentClient.limits.requestTimeoutMs = 300;
  await agentClient.getHostInfo(host).catch(() => {});
  const running = agentClient.getStats(host).catch(() => {});
  const queued = agentClient.getStats(host);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const startedAt = Date.now();
  agentClient.forgetHost('edge-01');
  await assert.rejects(queued, { message: /was removed or changed/ });
  assert.ok(Date.now() - startedAt < 200, 'rejected promptly, not at the queue timeout');
  await running;
});

test.describe('logs', () => {
  const LOGS_INFO = { ...INFO, capabilities: ['info', 'logs'] };
  const textRoute =
    (chunks, { status = 200, end = true } = {}) =>
    (req, res) => {
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      for (const c of chunks) res.write(c);
      if (end) res.end();
    };

  function collect(child) {
    const out = { text: '', events: { spawned: false, error: null } };
    child.stdout.on('data', (chunk) => (out.text += chunk.toString()));
    child.stderr.on('data', () => assert.fail('stderr stays silent: the agent merges both streams'));
    child.on('spawn', () => (out.events.spawned = true));
    child.on('error', (err) => (out.events.error = err));
    out.closed = new Promise((resolve) => child.on('close', resolve));
    return out;
  }

  test('streamLogs: whole lines through stdout, heartbeat blanks dropped, a split line rejoined, the query carries the tail', async () => {
    const { host, requests } = await startAgent({
      '/info': LOGS_INFO,
      '/containers/abc/logs': textRoute(['2026-01-01T00:00:01Z one\n\n', '2026-01-01T00:00:02Z tw', 'o\n\n']),
    });
    const run = collect(agentClient.streamLogs(host, 'abc', { tail: 50 }));
    await run.closed;
    assert.equal(run.text, '2026-01-01T00:00:01Z one\n2026-01-01T00:00:02Z two\n');
    assert.equal(run.events.spawned, true);
    assert.equal(run.events.error, null);
    assert.equal(requests.find((r) => r.path === '/containers/abc/logs').search, '?tail=50');
  });

  test('downloadLogs: bytes pass through untouched, and the first chunk arrives before the response ends', async () => {
    let finish;
    const { host } = await startAgent({
      '/info': LOGS_INFO,
      '/containers/abc/logs/download': (req, res) => {
        res.writeHead(200);
        res.write('2026-01-01T00:00:01Z a\n\n2026-01-01T00:00:02Z b');
        finish = () => res.end('\n');
      },
    });
    const child = agentClient.downloadLogs(host, 'abc', { tail: 'all' });
    const run = collect(child);
    for (let i = 0; i < 100 && !run.text; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(run.text, '2026-01-01T00:00:01Z a\n\n2026-01-01T00:00:02Z b', 'a blank line in a download is kept');
    finish();
    await run.closed;
    assert.equal(run.text.endsWith('b\n'), true);
  });

  test('kill() destroys the request so the agent sees the disconnect, and closes without an error', async () => {
    let agentSawClose = false;
    const { host } = await startAgent({
      '/info': LOGS_INFO,
      '/containers/abc/logs': (req, res) => {
        res.writeHead(200);
        res.write('2026-01-01T00:00:01Z hello\n');
        res.on('close', () => (agentSawClose = true));
      },
    });
    const child = agentClient.streamLogs(host, 'abc');
    const run = collect(child);
    for (let i = 0; i < 100 && !run.text; i++) await new Promise((r) => setTimeout(r, 10));
    child.kill();
    await run.closed;
    for (let i = 0; i < 100 && !agentSawClose; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(agentSawClose, true);
    assert.equal(run.events.error, null);
  });

  test('a quiet stream survives while heartbeats arrive, and is dropped once they stop', async () => {
    agentClient.limits.logIdleMs = 150;
    const { host } = await startAgent({
      '/info': LOGS_INFO,
      '/containers/abc/logs': (req, res) => {
        res.writeHead(200);
        const beat = setInterval(() => res.write('\n'), 50);
        setTimeout(() => clearInterval(beat), 400);
        res.on('close', () => clearInterval(beat));
      },
    });
    const startedAt = Date.now();
    const run = collect(agentClient.streamLogs(host, 'abc'));
    await run.closed;
    assert.match(run.events.error.message, /sent nothing/);
    assert.ok(Date.now() - startedAt >= 450, 'heartbeats kept it open past the idle limit');
  });

  test('a redirect is never followed and a refusal is reported with its reason', async () => {
    const { host } = await startAgent({
      '/info': LOGS_INFO,
      '/containers/abc/logs': (req, res) => {
        res.writeHead(302, { Location: 'http://elsewhere.invalid/' });
        res.end();
      },
      '/containers/abc/logs/download': json(429, { error: 'too many log downloads (max 4)' }),
    });
    const redirected = collect(agentClient.streamLogs(host, 'abc'));
    await redirected.closed;
    assert.match(redirected.events.error.message, /redirect \(302\); redirects are never followed/);
    const refused = collect(agentClient.downloadLogs(host, 'abc'));
    await refused.closed;
    assert.match(refused.events.error.message, /429.*too many log downloads/);
    assert.equal(refused.text, '');
  });

  test('a connection cut mid-download is an error, not a short file that looks complete', async () => {
    const { host } = await startAgent({
      '/info': LOGS_INFO,
      '/containers/abc/logs/download': (req, res) => {
        res.writeHead(200);
        res.write('2026-01-01T00:00:01Z a\n');
        setTimeout(() => res.destroy(), 30);
      },
    });
    const run = collect(agentClient.downloadLogs(host, 'abc'));
    await run.closed;
    assert.ok(run.events.error, 'the route is told, so it can say the download is incomplete');
    assert.equal(run.text, '2026-01-01T00:00:01Z a\n');
  });

  test('an agent without the logs capability fails every log call cleanly, before any log request', async () => {
    const { host, requests } = await startAgent({
      '/containers/abc/logs': textRoute(['x\n']),
      '/containers/abc/logs/history': json(200, {}),
    });
    const message = /this agent's version does not serve logs; upgrade it/;
    const stream = collect(agentClient.streamLogs(host, 'abc'));
    await stream.closed;
    assert.match(stream.events.error.message, message);
    const download = collect(agentClient.downloadLogs(host, 'abc'));
    await download.closed;
    assert.match(download.events.error.message, message);
    await assert.rejects(agentClient.getLogsBefore(host, 'abc', { before: 'x', limit: 5 }), message);
    await assert.rejects(agentClient.getLogsAfter(host, 'abc', { after: 'x', limit: 5 }), message);
    await assert.rejects(agentClient.searchLogs(host, 'abc', { since: 'x', query: 'q', limit: 5, deadline: Date.now() + 5000 }), message);
    assert.ok(!requests.some((r) => r.path.includes('/logs')));
    assert.deepEqual(agentClient.getFacts('edge-01').capabilities, ['info']);
  });

  test('history and search send their parameters and return the agent’s JSON; the deadline becomes a relative budget', async () => {
    const page = { lines: ['2026-01-01T00:00:01Z a'], more: false };
    const found = { lines: ['2026-01-01T00:00:01Z needle'], matched: 1, timedOut: false };
    const { host, requests } = await startAgent({
      '/info': LOGS_INFO,
      '/containers/abc/logs/history': json(200, page),
      '/containers/abc/logs/search': json(200, found),
    });
    assert.deepEqual(await agentClient.getLogsBefore(host, 'abc', { before: '2026-01-01T00:00:02Z', limit: 20 }), page);
    assert.deepEqual(await agentClient.getLogsAfter(host, 'abc', { after: '2026-01-01T00:00:00Z', limit: 30 }), page);
    assert.deepEqual(
      await agentClient.searchLogs(host, 'abc', {
        since: '2026-01-01T00:00:00.000Z',
        query: 'needle',
        limit: 9,
        deadline: Date.now() + 20_000,
      }),
      found
    );
    const searches = requests.filter((r) => r.path.endsWith('/logs/search'));
    const params = new URLSearchParams(searches[0].search);
    assert.equal(params.get('q'), 'needle');
    assert.equal(params.get('limit'), '9');
    assert.ok(Number(params.get('budgetMs')) > 15_000 && Number(params.get('budgetMs')) <= 20_000);
    assert.deepEqual(
      requests.filter((r) => r.path.endsWith('/logs/history')).map((r) => r.search),
      ['?before=2026-01-01T00%3A00%3A02Z&limit=20', '?after=2026-01-01T00%3A00%3A00Z&limit=30']
    );
  });

  test('a search whose deadline has passed answers timed out without calling the agent', async () => {
    const { host, requests } = await startAgent({ '/info': LOGS_INFO });
    assert.deepEqual(await agentClient.searchLogs(host, 'abc', { since: 's', query: 'q', limit: 5, deadline: Date.now() - 1 }), {
      lines: [],
      matched: 0,
      timedOut: true,
    });
    assert.equal(requests.length, 0);
  });

  test('saturated log queries never delay the poll’s calls, and forgetHost rejects their waiters', async () => {
    agentClient.limits.maxLogConcurrent = 2;
    agentClient.limits.maxQueueWaitMs = 60_000;
    const { host } = await startAgent({
      '/info': LOGS_INFO,
      '/containers/abc/logs/history': () => {},
      '/containers': json(200, []),
    });
    const slow = [0, 1, 2, 3].map(() => agentClient.getLogsBefore(host, 'abc', { before: 'x', limit: 1 }).catch((err) => err));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const startedAt = Date.now();
    assert.deepEqual(await agentClient.listContainers(host), []);
    assert.ok(Date.now() - startedAt < 500, 'the poll did not wait behind the log queries');
    agentClient.forgetHost('edge-01');
    const results = await Promise.all(slow.slice(2));
    assert.match(results[0].message, /was removed or changed/);
    assert.match(results[1].message, /was removed or changed/);
  });

  test('with both pools full, a further main request still gets a socket instead of waiting in the keep-alive agent', async () => {
    agentClient.limits.requestTimeoutMs = 1_000;
    agentClient.limits.maxQueueWaitMs = 60_000;
    const { host } = await startAgent({
      '/info': LOGS_INFO,
      '/containers/abc/logs/history': () => {},
      '/stats': () => {},
      '/containers': json(200, []),
    });
    assert.deepEqual(await agentClient.listContainers(host), []);
    const held = [
      ...Array.from({ length: agentClient.limits.maxLogConcurrent }, () =>
        agentClient.getLogsBefore(host, 'abc', { before: 'x', limit: 1 })
      ),
      ...Array.from({ length: agentClient.limits.maxConcurrent - 1 }, () => agentClient.getStats(host)),
    ].map((p) => p.catch((err) => err));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const startedAt = Date.now();
    assert.deepEqual(await agentClient.listContainers(host), []);
    assert.ok(Date.now() - startedAt < 500, 'the request did not wait for a free socket');
    agentClient.forgetHost('edge-01');
    await Promise.all(held);
  });

  test('an invalid container id is refused before any request', async () => {
    const { host, requests } = await startAgent({ '/info': LOGS_INFO });
    await assert.rejects(agentClient.getLogsBefore(host, '-rf', { before: 'x', limit: 1 }), /invalid container id/);
    const run = collect(agentClient.streamLogs(host, '../x'));
    await run.closed;
    assert.match(run.events.error.message, /invalid container id/);
    assert.equal(requests.length, 0);
  });

  test('the token is never in an error message', async () => {
    const { host } = await startAgent({ '/info': LOGS_INFO, '/containers/abc/logs': json(401, { error: 'no' }) });
    const run = collect(agentClient.streamLogs(host, 'abc'));
    await run.closed;
    assert.ok(!run.events.error.message.includes(TOKEN));
  });
});

test.describe('an action whose answer was lost on the way', () => {
  const ACTIONS = { ...INFO, capabilities: ['info', 'actions'] };
  const page = (status) => (req, res) => {
    res.writeHead(status, { 'Content-Type': 'text/html' });
    res.end('<html>gateway</html>');
  };
  const act = async (answer) => {
    const { host, requests } = await startAgent({ '/info': ACTIONS, '/containers/abc/stop': answer });
    const err = await agentClient.containerAction(host, 'abc', 'stop').then(
      () => null,
      (e) => e
    );
    assert.equal(requests.filter((r) => r.path === '/containers/abc/stop').length, 1, 'never retried');
    return err;
  };

  test('a proxy error page, any 504 and an unreadable success all report the result as unknown', async () => {
    for (const answer of [page(502), page(504), page(200), json(504, { error: 'timed out waiting for the docker daemon' })]) {
      const err = await act(answer);
      assert.equal(err.resultUnknown, true, err.message);
      assert.match(err.message, /result is unknown/);
    }
  });

  test("the agent's own error stays a definite failure with its reason", async () => {
    for (const [status, error] of [
      [502, 'No such container: abc'],
      [409, 'a script is still running for shop'],
    ]) {
      const err = await act(json(status, { error }));
      assert.equal(err.resultUnknown, undefined);
      assert.equal(err.stderr, error);
    }
  });
});
