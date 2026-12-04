const { test } = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../public/js/lib/containerProblem.js');

test('unhealthy is critical', async () => {
  const { containerProblem } = await load();
  assert.deepEqual(containerProblem({ state: 'running', status: 'Up 5m (unhealthy)', health: 'unhealthy' }), {
    level: 'critical',
    reason: 'Unhealthy',
    kind: 'health',
  });
});

test('restarting and dead states are critical', async () => {
  const { containerProblem } = await load();
  assert.equal(containerProblem({ state: 'restarting', status: 'Restarting (1) 3s ago' }).reason, 'Restarting');
  assert.equal(containerProblem({ state: 'dead', status: 'Dead' }).level, 'critical');
});

test('restart loop at the threshold is critical and names the count', async () => {
  const { containerProblem, RESTART_LOOP_THRESHOLD } = await load();
  const p = containerProblem({ state: 'running', status: 'Up 1m', unexpectedRestarts1h: RESTART_LOOP_THRESHOLD });
  assert.equal(p.level, 'critical');
  assert.equal(p.reason, `${RESTART_LOOP_THRESHOLD} restarts in 1h`);
  assert.equal(p.kind, 'restarts');
});

test('restarts below the threshold are a warning', async () => {
  const { containerProblem } = await load();
  assert.deepEqual(containerProblem({ state: 'running', unexpectedRestarts1h: 1 }), {
    level: 'warning',
    reason: '1 restart in 1h',
    kind: 'restarts',
  });
  assert.equal(containerProblem({ state: 'running', unexpectedRestarts1h: 2 }).reason, '2 restarts in 1h');
});

test('exited with a non-zero code is a warning; Exited (0) is not a problem', async () => {
  const { containerProblem } = await load();
  assert.deepEqual(containerProblem({ state: 'exited', status: 'Exited (137) 2 hours ago' }), {
    level: 'warning',
    reason: 'Killed (137)',
    kind: 'exit',
  });
  assert.equal(containerProblem({ state: 'exited', status: 'Exited (1) 2 hours ago' }).reason, 'Exited (1)');
  assert.equal(containerProblem({ state: 'exited', status: 'Exited (0) 2 hours ago' }), null);
});

test('paused, created, starting and healthy are not problems', async () => {
  const { containerProblem } = await load();
  assert.equal(containerProblem({ state: 'paused', status: 'Up 1h (Paused)' }), null);
  assert.equal(containerProblem({ state: 'created', status: 'Created' }), null);
  assert.equal(containerProblem({ state: 'running', status: 'Up 5s (health: starting)', health: 'starting' }), null);
  assert.equal(containerProblem({ state: 'running', status: 'Up 5m (healthy)', health: 'healthy', unexpectedRestarts1h: 0 }), null);
});

test('missing fields and unparseable status do not throw', async () => {
  const { containerProblem } = await load();
  assert.equal(containerProblem(null), null);
  assert.equal(containerProblem({}), null);
  assert.equal(containerProblem({ state: 'exited' }), null);
  assert.equal(containerProblem({ state: 'exited', status: 'Exited' }), null);
  assert.equal(containerProblem({ state: 'running', unexpectedRestarts1h: 'x' }), null);
});

test('the most severe problem wins, then the most specific', async () => {
  const { containerProblem } = await load();
  assert.equal(containerProblem({ state: 'exited', status: 'Exited (1) 1m ago', unexpectedRestarts1h: 1 }).reason, 'Exited (1)');
  assert.equal(containerProblem({ state: 'exited', status: 'Exited (1) 1m ago', health: 'unhealthy' }).level, 'critical');
  assert.equal(containerProblem({ state: 'running', health: 'unhealthy', unexpectedRestarts1h: 9 }).reason, 'Unhealthy');
  assert.equal(containerProblem({ state: 'restarting', unexpectedRestarts1h: 12 }).reason, '12 restarts in 1h');
});

test('problemSummary counts and takes the worst level', async () => {
  const { problemSummary } = await load();
  assert.equal(problemSummary([null, null]), null);
  assert.deepEqual(problemSummary([{ level: 'warning' }, null]), { level: 'warning', count: 1, label: '1 problem' });
  assert.deepEqual(problemSummary([{ level: 'warning' }, { level: 'critical' }]), { level: 'critical', count: 2, label: '2 problems' });
});

test('exit 143 and 130 (SIGTERM/SIGINT) are normal stops', async () => {
  const { containerProblem } = await load();
  assert.equal(containerProblem({ state: 'exited', status: 'Exited (143) 2 hours ago' }), null);
  assert.equal(containerProblem({ state: 'exited', status: 'Exited (130) 2 hours ago' }), null);
});

test('manual restarts do not count: only unexpectedRestarts1h is read', async () => {
  const { containerProblem } = await load();
  assert.equal(containerProblem({ state: 'running', restartCount1h: 9, unexpectedRestarts1h: 0 }), null);
  assert.equal(containerProblem({ state: 'running', restartCount1h: 9 }), null);
});
