const test = require('node:test');
const assert = require('node:assert/strict');
const { hostDisplayName, countContainers, hostStatus, hostOverview, buildHostSpark, sparkWindowStart } = require('../server/overview');

const LOCAL = { id: 'local' };
const REMOTE = { id: 'edge', name: 'Edge box', dockerHost: 'ssh://deploy@edge.example.com' };

function snapshot(overrides = {}) {
  return {
    ts: 1000,
    statsTs: 1000,
    reachable: true,
    containers: [
      { id: 'a', name: 'web', state: 'running', health: 'healthy' },
      { id: 'b', name: 'db', state: 'running', health: null },
      { id: 'c', name: 'job', state: 'exited', health: null },
    ],
    hostInfo: { ncpu: 4, memTotalBytes: 8e9, hostname: 'shop-01' },
    usage: { cpuPercent: 12.5, memUsedBytes: 2e9 },
    ...overrides,
  };
}

test('hostDisplayName', async (t) => {
  await t.test('a configured name wins', () => {
    assert.equal(hostDisplayName(REMOTE, snapshot()), 'Edge box');
  });
  await t.test("a local host with no name uses the daemon's own hostname", () => {
    assert.equal(hostDisplayName(LOCAL, snapshot()), 'shop-01');
  });
  await t.test('a remote host never borrows a hostname, and nothing at all falls back to the id', () => {
    assert.equal(hostDisplayName({ id: 'edge', dockerHost: 'ssh://x' }, snapshot()), 'edge');
    assert.equal(hostDisplayName(LOCAL, null), 'local');
  });
});

test('countContainers', () => {
  const counts = countContainers([
    { state: 'running', health: 'unhealthy' },
    { state: 'running', health: 'healthy' },
    { state: 'restarting', health: null },
    { state: 'exited', health: null },
  ]);
  assert.deepEqual(counts, { total: 4, running: 2, unhealthy: 1, restarting: 1 });
  assert.deepEqual(countContainers(undefined), { total: 0, running: 0, unhealthy: 0, restarting: 0 });
});

test('hostStatus', async (t) => {
  const quiet = { total: 2, running: 2, unhealthy: 0, restarting: 0 };
  await t.test('not polled yet is pending, even if it would otherwise be down', () => {
    assert.equal(hostStatus({ polled: false, reachable: null, openAlerts: 3, containers: null }), 'pending');
  });
  await t.test('unreachable is down, whatever else is true', () => {
    assert.equal(hostStatus({ polled: true, reachable: false, openAlerts: 0, containers: null }), 'down');
  });
  await t.test('an open alert, an unhealthy or a restarting container each make it a warning', () => {
    assert.equal(hostStatus({ polled: true, reachable: true, openAlerts: 1, containers: quiet }), 'warning');
    assert.equal(hostStatus({ polled: true, reachable: true, openAlerts: 0, containers: { ...quiet, unhealthy: 1 } }), 'warning');
    assert.equal(hostStatus({ polled: true, reachable: true, openAlerts: 0, containers: { ...quiet, restarting: 1 } }), 'warning');
  });
  await t.test('stopped containers alone are not a problem - plenty are stopped on purpose', () => {
    assert.equal(hostStatus({ polled: true, reachable: true, openAlerts: 0, containers: { ...quiet, total: 5 } }), 'ok');
  });
});

test('hostOverview', async (t) => {
  await t.test('a healthy host carries counts, usage and memory total', () => {
    const row = hostOverview({ host: LOCAL, snapshot: snapshot(), openAlerts: 0 });
    assert.deepEqual(row, {
      id: 'local',
      name: 'shop-01',
      remote: false,
      type: 'docker',
      agent: null,
      insecure: false,
      engine: null,
      polled: true,
      reachable: true,
      downSince: null,
      containers: { total: 3, running: 2, unhealthy: 0, restarting: 0 },
      cpuPercent: 12.5,
      memUsedBytes: 2e9,
      memTotalBytes: 8e9,
      openAlerts: 0,
      imageUpdates: 0,
      spark: null,
      status: 'ok',
    });
  });

  await t.test('an agent host reports its type, version and token scope', () => {
    const agent = { version: '2.9.6', apiVersion: 1, scope: 'read', engine: 'docker', error: null };
    const row = hostOverview({ host: { id: 'edge-01', type: 'agent' }, snapshot: snapshot(), agentFacts: agent });
    assert.equal(row.type, 'agent');
    assert.deepEqual(row.agent, agent);
    assert.equal(row.remote, false, 'the SSH badge is for ssh:// hosts only');
  });

  await t.test('the spark series rides along for a reachable host and is dropped for pending or down', () => {
    const spark = { cpu: [1], mem: [2] };
    assert.equal(hostOverview({ host: LOCAL, snapshot: snapshot(), spark }).spark, spark);
    assert.equal(hostOverview({ host: LOCAL, snapshot: null, spark }).spark, null);
    assert.equal(hostOverview({ host: LOCAL, snapshot: snapshot({ reachable: false }), spark }).spark, null);
  });

  await t.test('image updates are counted but never make a host need a look', () => {
    const row = hostOverview({ host: LOCAL, snapshot: snapshot(), imageUpdates: 2 });
    assert.equal(row.imageUpdates, 2);
    assert.equal(row.status, 'ok');
    const down = hostOverview({ host: LOCAL, snapshot: snapshot({ reachable: false }), imageUpdates: 2 });
    assert.equal(down.imageUpdates, 0, 'a down host shows none of its stale figures');
  });

  await t.test('the SSH address never leaves the server - only that the host is remote', () => {
    const row = hostOverview({ host: REMOTE, snapshot: snapshot() });
    assert.equal(row.remote, true);
    assert.ok(!JSON.stringify(row).includes('deploy@'), 'the docker host URL carries a user name and address');
  });

  await t.test('the engine comes from host info, and a unix:// socket is not remote', () => {
    const podman = hostOverview({
      host: { id: 'pm', dockerHost: 'unix:///run/podman/podman.sock' },
      snapshot: snapshot({ hostInfo: { memTotalBytes: 8e9, engine: 'podman' } }),
    });
    assert.equal(podman.engine, 'podman');
    assert.equal(podman.remote, false, 'a socket on this machine is not reached over SSH');
    assert.ok(!JSON.stringify(podman).includes('podman.sock'), 'the socket path stays on the server too');
  });

  await t.test('a host with no snapshot yet is pending, with nothing guessed', () => {
    const row = hostOverview({ host: REMOTE, snapshot: null, openAlerts: 2 });
    assert.equal(row.status, 'pending');
    assert.equal(row.reachable, null);
    assert.equal(row.containers, null);
    assert.equal(row.cpuPercent, null);
    assert.equal(row.openAlerts, 2, 'alerts are in sqlite and still worth showing');
  });

  // Reachable but before the first full poll: zero containers would read as "runs nothing".
  await t.test('reachable but without a container list yet shows no counts rather than zero', () => {
    const row = hostOverview({ host: LOCAL, snapshot: snapshot({ statsTs: undefined, containers: [] }) });
    assert.equal(row.containers, null);
  });

  await t.test('a down host reports when it went down, and none of its stale figures', () => {
    const down = snapshot({ reachable: false, containers: [], hostInfo: null, usage: null, statsTs: undefined });
    const row = hostOverview({ host: REMOTE, snapshot: down, openAlerts: 1, lastReachability: { ts: 500, reachable: false } });
    assert.equal(row.status, 'down');
    assert.equal(row.downSince, 500);
    assert.equal(row.containers, null);
    assert.equal(row.cpuPercent, null);
    assert.equal(row.memTotalBytes, null);
  });

  await t.test('down with no transition on record, or a last transition that says up, has no down-since', () => {
    const down = snapshot({ reachable: false });
    assert.equal(hostOverview({ host: REMOTE, snapshot: down, lastReachability: null }).downSince, null);
    assert.equal(hostOverview({ host: REMOTE, snapshot: down, lastReachability: { ts: 500, reachable: true } }).downSince, null);
  });

  await t.test('an up host ignores an old down transition', () => {
    const row = hostOverview({ host: LOCAL, snapshot: snapshot(), lastReachability: { ts: 500, reachable: false } });
    assert.equal(row.downSince, null);
  });
});

test('buildHostSpark', async (t) => {
  // 12:30:45 on a minute grid: the last slot is the 12:30 bucket, the first is 59 minutes before it.
  const now = 1_700_000_000_000 - (1_700_000_000_000 % 60_000) + 45_000;
  const last = now - (now % 60_000);
  const row = (bucket, cpuPercent, memUsedBytes) => ({ bucket, cpuPercent, memUsedBytes });

  await t.test('the window is 60 minute-aligned slots ending at the current minute', () => {
    assert.equal(sparkWindowStart(now), last - 59 * 60_000);
    const { cpu, mem } = buildHostSpark([row(last, 5, 50), row(last - 59 * 60_000, 1, 10)], now);
    assert.equal(cpu.length, 60);
    assert.equal(mem.length, 60);
    assert.equal(cpu[59], 5);
    assert.equal(mem[59], 50);
    assert.equal(cpu[0], 1);
    assert.equal(mem[0], 10);
  });

  await t.test('a missing bucket stays a null gap instead of squeezing neighbours together', () => {
    const { cpu } = buildHostSpark([row(last - 120_000, 3, 30), row(last, 4, 40)], now);
    assert.deepEqual([cpu[57], cpu[58], cpu[59]], [3, null, 4]);
    assert.equal(cpu.filter((v) => v !== null).length, 2);
  });

  await t.test('no rows is all null, and rows outside the window are ignored', () => {
    assert.deepEqual(buildHostSpark([], now).cpu, new Array(60).fill(null));
    assert.deepEqual(buildHostSpark(undefined, now).mem, new Array(60).fill(null));
    const { cpu } = buildHostSpark([row(last - 60 * 60_000, 9, 9), row(last + 60_000, 9, 9)], now);
    assert.ok(cpu.every((v) => v === null));
  });
});

test('an agent host reached over plain HTTP is flagged insecure, an https one is not', () => {
  const row = (agentUrl) => hostOverview({ host: { id: 'edge-01', type: 'agent', agentUrl }, snapshot: null });
  assert.equal(row('http://edge-01.example.com:3000').insecure, true);
  assert.equal(row('https://edge-01.example.com:443').insecure, false);
});
