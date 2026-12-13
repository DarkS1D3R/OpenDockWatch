const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');

// Its own file because AGENT_ENABLED is read when server/index.js loads (see test/agentApi.test.js).
process.env.AGENT_ENABLED = 'true';
process.env.SESSION_SECRET = 'agent-logs-test-secret';
delete process.env.AGENT_HOST_ID;
const TEST_DB_PATH = path.join(os.tmpdir(), `opendockwatch-agent-logs-test-${process.pid}.db`);
process.env.OPENDOCKWATCH_DB_PATH = TEST_DB_PATH;

const request = require('supertest');
const { app, slowThresholdFor } = require('../server/index');
const db = require('../server/db');
const hosts = require('../server/hosts');
const hostDriver = require('../server/hostDriver');
const metricsCollector = require('../server/metricsCollector');
const agentLogs = require('../server/agentLogs');
const logger = require('../server/logger');
const { failureLimiter } = require('../server/apiTokens');
const { isStreamingPath } = require('../server/routes/middleware');

const BASE = '/api/agent/v1';
const LOCAL = { id: 'edge-local', name: 'Edge Local' };
const tokens = {
  read: db.createApiToken({ name: 'central-read', scope: 'read' }).token,
  logs: db.createApiToken({ name: 'central-logs', scope: 'logs' }).token,
  admin: db.createApiToken({ name: 'central-admin', scope: 'admin' }).token,
  logs2: db.createApiToken({ name: 'central-logs-2', scope: 'logs' }).token,
};

test.after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(TEST_DB_PATH + suffix, { force: true });
});

test.beforeEach((t) => {
  failureLimiter.resetKey('::ffff:127.0.0.1');
  failureLimiter.resetKey('127.0.0.1');
  failureLimiter.resetKey('::1');
  t.mock.method(hosts, 'loadHosts', () => [LOCAL]);
  t.mock.method(metricsCollector, 'getSnapshot', () => null);
});

const get = (url, scope = 'logs') =>
  request(app)
    .get(BASE + url)
    .set('Authorization', `Bearer ${tokens[scope]}`);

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

const until = async (cond) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), 'condition not met in time');
};

test.describe('scope and guards', () => {
  const urls = [
    '/containers/web/logs',
    '/containers/web/logs/history?before=2026-01-01T00:00:00Z',
    '/containers/web/logs/download',
    '/containers/web/logs/search?q=x&since=2026-01-01T00:00:00Z',
    '/compose/shop/logs/search?q=x',
  ];

  test('a read token gets 403 on every log endpoint, and nothing is spawned', async (t) => {
    const stream = t.mock.method(hostDriver, 'streamLogs', () => fakeChild());
    const download = t.mock.method(hostDriver, 'downloadLogs', () => fakeChild());
    const search = t.mock.method(hostDriver, 'searchLogs', async () => ({}));
    for (const url of urls) assert.equal((await get(url, 'read')).status, 403, url);
    assert.equal(stream.mock.callCount() + download.mock.callCount() + search.mock.callCount(), 0);
  });

  test('no token is a 401, and logs and admin tokens pass the scope check', async (t) => {
    t.mock.method(hostDriver, 'getLogsBefore', async () => ({ lines: [], more: false }));
    assert.equal((await request(app).get(BASE + urls[1])).status, 401);
    assert.equal((await get(urls[1], 'logs')).status, 200);
    assert.equal((await get(urls[1], 'admin')).status, 200);
  });

  test('/info lists the logs capability', async () => {
    assert.ok((await get('/info', 'read')).body.capabilities.includes('logs'));
  });

  test('an id that could be read as a flag is refused before docker is called', async (t) => {
    const stream = t.mock.method(hostDriver, 'streamLogs', () => fakeChild());
    for (const url of ['/containers/-rf/logs', '/containers/-rf/logs/download', '/containers/-rf/logs/history?before=x']) {
      assert.equal((await get(url)).status, 400, url);
    }
    assert.equal(stream.mock.callCount(), 0);
  });

  test('the streams are exempt from requestTimeout; history and search are not, and search is allowed to run long', () => {
    assert.equal(isStreamingPath(`${BASE}/containers/abc/logs`), true);
    assert.equal(isStreamingPath(`${BASE}/containers/abc/logs/download`), true);
    assert.equal(isStreamingPath(`${BASE}/containers/abc/logs/history`), false);
    assert.equal(isStreamingPath(`${BASE}/containers/abc/logs/search`), false);
    assert.equal(isStreamingPath(`${BASE}/compose/shop/logs/search`), false);
    assert.ok(slowThresholdFor(`${BASE}/compose/shop/logs/search`) > 5000);
    assert.ok(slowThresholdFor(`${BASE}/containers/abc/logs/search`) > 5000, 'the per-container scan runs to its own deadline too');
  });
});

test.describe('history', () => {
  test('returns what getLogsBefore and getLogsAfter returned, with the same parameters', async (t) => {
    const page = { lines: ['2026-01-01T00:00:01.000000000Z a', '2026-01-01T00:00:02.000000000Z b'], more: true };
    const before = t.mock.method(hostDriver, 'getLogsBefore', async () => page);
    const after = t.mock.method(hostDriver, 'getLogsAfter', async () => ({ lines: [], more: false }));
    const res = await get('/containers/web/logs/history?before=2026-01-01T00:00:03.000000000Z&limit=50');
    assert.deepEqual(res.body, page);
    assert.deepEqual(before.mock.calls[0].arguments.slice(1), ['web', { before: '2026-01-01T00:00:03.000000000Z', limit: 50 }]);
    assert.deepEqual((await get('/containers/web/logs/history?after=2026-01-01T00:00:00Z')).body, { lines: [], more: false });
    assert.deepEqual(after.mock.calls[0].arguments.slice(1), ['web', { after: '2026-01-01T00:00:00Z', limit: 10000 }]);
  });

  test('the same guards as the UI route: one cursor, a docker timestamp, a clamped limit', async (t) => {
    const before = t.mock.method(hostDriver, 'getLogsBefore', async () => ({ lines: [], more: false }));
    assert.equal((await get('/containers/web/logs/history')).status, 400);
    assert.equal((await get('/containers/web/logs/history?before=2026-01-01T00:00:00Z&after=2026-01-01T00:00:00Z')).status, 400);
    assert.equal((await get('/containers/web/logs/history?before=--since')).status, 400);
    await get('/containers/web/logs/history?before=2026-01-01T00:00:00Z&limit=99999999');
    assert.equal(before.mock.calls[0].arguments[2].limit, 20000);
  });

  test('a docker failure is a 502 carrying its stderr', async (t) => {
    t.mock.method(hostDriver, 'getLogsBefore', async () => {
      throw Object.assign(new Error('x'), { stderr: 'Error: No such container: web' });
    });
    const res = await get('/containers/web/logs/history?before=2026-01-01T00:00:00Z');
    assert.equal(res.status, 502);
    assert.equal(res.body.error, 'Error: No such container: web');
  });
});

test.describe('search', () => {
  const quiet = (t) => {
    const lines = [];
    t.mock.method(logger, 'info', (event, fields) => lines.push({ event, fields }));
    return lines;
  };

  test('per container: the searchLogs result as is, with a relative budget turned into a deadline', async (t) => {
    const found = { lines: ['2026-01-01T00:00:01.000000000Z needle'], matched: 3, timedOut: false };
    const stub = t.mock.method(hostDriver, 'searchLogs', async () => found);
    const lines = quiet(t);
    const res = await get('/containers/web/logs/search?q=%20needle%20&since=2026-01-01T00:00:00.000Z&limit=7&budgetMs=5000');
    assert.deepEqual(res.body, found);
    const [, id, opts] = stub.mock.calls[0].arguments;
    assert.equal(id, 'web');
    assert.deepEqual(
      { since: opts.since, query: opts.query, limit: opts.limit },
      { since: '2026-01-01T00:00:00.000Z', query: 'needle', limit: 7 }
    );
    assert.ok(opts.deadline > Date.now() + 3000 && opts.deadline <= Date.now() + 5000);
    const audit = lines.find((l) => l.event === 'logs.search');
    assert.equal(audit.fields.token, 'central-logs');
    assert.ok(!JSON.stringify(lines).includes('needle'), 'the query is never logged');
  });

  test('per container: q and since are validated, and a budget is capped at the UI deadline', async (t) => {
    const stub = t.mock.method(hostDriver, 'searchLogs', async () => ({ lines: [], matched: 0, timedOut: false }));
    assert.equal((await get('/containers/web/logs/search?since=2026-01-01T00:00:00Z')).status, 400);
    assert.equal((await get(`/containers/web/logs/search?q=${'x'.repeat(201)}&since=2026-01-01T00:00:00Z`)).status, 400);
    assert.equal((await get('/containers/web/logs/search?q=x&since=--since')).status, 400);
    assert.equal((await get('/containers/web/logs/search?q=x')).status, 400);
    assert.equal(stub.mock.callCount(), 0);
    await get('/containers/web/logs/search?q=x&since=2026-01-01T00:00:00Z&budgetMs=99999999');
    assert.ok(stub.mock.calls[0].arguments[2].deadline <= Date.now() + 30_000);
  });

  test('compose: the dashboard route’s answer, merged across the project’s containers', async (t) => {
    const lines = quiet(t);
    t.mock.method(hostDriver, 'listContainers', async () => [
      { id: 'aaa111', name: 'web', composeProject: 'shop' },
      { id: 'bbb222', name: 'db', composeProject: 'shop' },
      { id: 'ccc333', name: 'other', composeProject: 'blog' },
    ]);
    const stub = t.mock.method(hostDriver, 'searchLogs', async (host, id) => ({
      lines: [`2026-01-01T00:00:0${id === 'aaa111' ? 2 : 1}.000000000Z hit ${id}`],
      matched: 1,
      timedOut: false,
    }));
    const res = await get('/compose/shop/logs/search?q=hit&sinceMinutes=30&limit=10');
    assert.equal(res.status, 200);
    assert.equal(stub.mock.callCount(), 2);
    assert.equal(res.body.project, 'shop');
    assert.equal(res.body.query, 'hit');
    assert.equal(res.body.sinceMinutes, 30);
    assert.equal(res.body.searched, 2);
    assert.deepEqual(
      res.body.matches.map((m) => m.containerName),
      ['db', 'web']
    );
    assert.deepEqual(Object.keys(res.body).sort(), [
      'failed',
      'matched',
      'matches',
      'project',
      'query',
      'searched',
      'sinceMinutes',
      'timedOut',
      'truncated',
    ]);
    const audit = lines.find((l) => l.event === 'logs.search');
    assert.equal(audit.fields.token, 'central-logs');
    assert.ok(!JSON.stringify(lines).includes('hit'));
  });

  test('compose: a missing q is 400, an unknown project 404, and a third concurrent search 429', async (t) => {
    t.mock.method(hostDriver, 'listContainers', async () => [{ id: 'aaa111', name: 'web', composeProject: 'shop' }]);
    assert.equal((await get('/compose/shop/logs/search')).status, 400);
    assert.equal((await get('/compose/nope/logs/search?q=x')).status, 404);
    const release = [];
    t.mock.method(hostDriver, 'searchLogs', () => new Promise((resolve) => release.push(() => resolve({ lines: [], matched: 0 }))));
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const fire = () =>
      new Promise((resolve) =>
        http.get(
          {
            port: server.address().port,
            path: `${BASE}/compose/shop/logs/search?q=x`,
            headers: { Authorization: `Bearer ${tokens.logs}` },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          }
        )
      );
    const first = fire();
    const second = fire();
    await until(() => release.length === 2);
    assert.equal((await get('/compose/shop/logs/search?q=x')).status, 429);
    release.forEach((r) => r());
    assert.deepEqual(await Promise.all([first, second]), [200, 200]);
    server.close();
  });
});

test.describe('streams and downloads', () => {
  let server;
  let port;
  test.before(async () => {
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    port = server.address().port;
  });
  test.after(() => {
    agentLogs.closeAll();
    server.closeAllConnections();
    server.close();
  });
  test.afterEach(async () => {
    agentLogs.closeAll();
    await until(() => agentLogs.openCount() === 0);
  });

  function open(url, scope = 'logs') {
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
  function stub(t, fn) {
    const calls = [];
    const children = [];
    t.mock.method(hostDriver, fn, (...args) => {
      const child = fakeChild();
      calls.push(args);
      children.push(child);
      return child;
    });
    return { calls, children };
  }

  test('a stream sends whole lines only, stdout and stderr merged, blanks dropped, a trailing partial line flushed at close', async (t) => {
    const { calls, children } = stub(t, 'streamLogs');
    const s = await open('/containers/web/logs');
    assert.equal(s.status, 200);
    assert.match(s.res.headers['content-type'], /text\/plain/);
    await until(() => children.length === 1);
    assert.equal(calls[0][1], 'web');
    assert.deepEqual(calls[0][2], { tail: 200 });
    const [c] = children;
    c.stdout.emit('data', Buffer.from('2026-01-01T00:00:01Z one\n2026-01-01T00:00:02Z tw'));
    c.stderr.emit('data', Buffer.from('2026-01-01T00:00:03Z err\n\n'));
    c.stdout.emit('data', Buffer.from('o\n2026-01-01T00:00:04Z last'));
    await until(() => s.chunks.includes('two'));
    assert.equal(s.chunks, '2026-01-01T00:00:01Z one\n2026-01-01T00:00:03Z err\n2026-01-01T00:00:02Z two\n');
    c.emit('close', 0);
    await until(() => s.ended);
    assert.ok(s.chunks.endsWith('2026-01-01T00:00:04Z last\n'));
    assert.ok(c.killed);
  });

  test('tail: a number, "all", or the default for anything else', async (t) => {
    const { calls } = stub(t, 'streamLogs');
    const opened = [];
    for (const tail of ['50', 'all', 'zzz', '-3']) opened.push(await open(`/containers/web/logs?tail=${tail}`));
    await until(() => calls.length === 4);
    assert.deepEqual(
      calls.map((c) => c[2].tail),
      [50, 'all', 200, 200]
    );
    opened.forEach((o) => o.destroy());
  });

  test('the docker child is killed when the client disconnects, and the slot frees', async (t) => {
    const { children } = stub(t, 'streamLogs');
    const s = await open('/containers/web/logs');
    await until(() => children.length === 1);
    assert.equal(agentLogs.openCount('stream'), 1);
    s.destroy();
    await until(() => children[0].killed);
    await until(() => agentLogs.openCount() === 0);
  });

  test('a child that errors puts the reason in the stream and ends it; shutdown ends the rest', async (t) => {
    const { children } = stub(t, 'streamLogs');
    const a = await open('/containers/web/logs');
    const b = await open('/containers/db/logs');
    await until(() => children.length === 2);
    children[0].emit('error', new Error('spawn docker ENOENT'));
    await until(() => a.ended);
    assert.match(a.chunks, /\[opendockwatch\] failed to stream logs: spawn docker ENOENT/);
    agentLogs.closeAll();
    await until(() => b.ended);
    assert.ok(children.every((c) => c.killed));
  });

  test('a throwing chunk cannot escape the child’s handler', async (t) => {
    const { children } = stub(t, 'streamLogs');
    const s = await open('/containers/web/logs');
    await until(() => children.length === 1);
    assert.doesNotThrow(() =>
      children[0].stdout.emit('data', {
        toString: () => {
          throw new Error('bad chunk');
        },
      })
    );
    children[0].stdout.emit('data', Buffer.from('2026-01-01T00:00:01Z ok\n'));
    await until(() => s.chunks.includes('ok'));
    s.destroy();
  });

  test('at the global stream cap every further request gets 429, whoever holds the slots, and nothing is evicted or spawned', async (t) => {
    const { children } = stub(t, 'streamLogs');
    const held = [];
    const fill = async (scope, n) => {
      for (let i = 0; i < n; i++) held.push(await open('/containers/web/logs', scope));
    };
    await fill('logs', agentLogs.MAX_LOG_STREAMS_PER_TOKEN);
    await fill('admin', agentLogs.MAX_LOG_STREAMS - agentLogs.MAX_LOG_STREAMS_PER_TOKEN);
    await until(() => children.length === agentLogs.MAX_LOG_STREAMS);
    for (const scope of ['logs2', 'admin']) {
      const over = await get('/containers/web/logs', scope);
      assert.equal(over.status, 429);
      assert.match(over.body.error, /too many open log streams on this agent/);
    }
    assert.equal(children.length, agentLogs.MAX_LOG_STREAMS);
    assert.ok(
      children.every((c) => !c.killed),
      'no stream was replaced'
    );
    assert.equal(held[0].ended, false);
    held[0].destroy();
    await until(() => agentLogs.openCount('stream') === agentLogs.MAX_LOG_STREAMS - 1);
    const again = await open('/containers/web/logs', 'logs2');
    assert.equal(again.status, 200);
    held.forEach((h) => h.destroy());
    again.destroy();
  });

  test('one token is refused at its own stream cap while another token can still open a stream', async (t) => {
    const { children } = stub(t, 'streamLogs');
    const held = [];
    for (let i = 0; i < agentLogs.MAX_LOG_STREAMS_PER_TOKEN; i++) held.push(await open('/containers/web/logs'));
    await until(() => children.length === agentLogs.MAX_LOG_STREAMS_PER_TOKEN);
    const over = await get('/containers/web/logs');
    assert.equal(over.status, 429);
    assert.match(over.body.error, /for this token \(max 24\)/);
    assert.ok(!over.body.error.includes(tokens.logs));
    assert.equal(children.length, agentLogs.MAX_LOG_STREAMS_PER_TOKEN);
    assert.ok(
      children.every((c) => !c.killed),
      'nothing was evicted'
    );
    const other = await open('/containers/web/logs', 'logs2');
    assert.equal(other.status, 200);
    await until(() => children.length === agentLogs.MAX_LOG_STREAMS_PER_TOKEN + 1);
    held.forEach((h) => h.destroy());
    other.destroy();
  });

  test('a download sends the same bytes, defaults to 5000 lines, audits with the token name, and never heartbeats', async (t) => {
    const lines = [];
    t.mock.method(logger, 'info', (event, fields) => lines.push({ event, fields }));
    const { calls, children } = stub(t, 'downloadLogs');
    const d = await open('/containers/web/logs/download');
    assert.equal(d.status, 200);
    await until(() => children.length === 1);
    assert.deepEqual(calls[0][2], { tail: 5000 });
    children[0].stdout.emit('data', Buffer.from('2026-01-01T00:00:01Z a\n2026-01-01T00:00:02Z b'));
    children[0].stderr.emit('data', Buffer.from('2026-01-01T00:00:03Z c\n'));
    children[0].emit('close', 0);
    await until(() => d.ended);
    assert.equal(d.chunks, '2026-01-01T00:00:01Z a\n2026-01-01T00:00:03Z c\n2026-01-01T00:00:02Z b\n');
    const audit = lines.find((l) => l.event === 'logs.download');
    assert.deepEqual(
      { host: audit.fields.host, container: audit.fields.container, token: audit.fields.token },
      { host: 'edge-local', container: 'web', token: 'central-logs' }
    );
  });

  test('downloads are capped per token and in total, and the client disconnecting kills the child', async (t) => {
    const { children } = stub(t, 'downloadLogs');
    const held = [];
    for (let i = 0; i < agentLogs.MAX_LOG_DOWNLOADS_PER_TOKEN; i++) held.push(await open('/containers/web/logs/download'));
    await until(() => children.length === agentLogs.MAX_LOG_DOWNLOADS_PER_TOKEN);
    const mine = await get('/containers/web/logs/download');
    assert.equal(mine.status, 429);
    assert.match(mine.body.error, /for this token \(max 3\)/);
    held.push(await open('/containers/web/logs/download', 'admin'));
    await until(() => children.length === agentLogs.MAX_LOG_DOWNLOADS);
    const total = await get('/containers/web/logs/download', 'logs2');
    assert.equal(total.status, 429);
    assert.match(total.body.error, /on this agent \(max 4\)/);
    held[0].destroy();
    await until(() => children[0].killed);
    assert.equal((await open('/containers/web/logs/download')).status, 200);
  });
});
