const { test } = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../public/js/lib/problemDismissals.js');
const loadProblem = () => import('../public/js/lib/containerProblem.js');

const exited = (code) => ({ id: 'a', state: 'exited', status: `Exited (${code}) 2 hours ago` });
const restarting = (n) => ({ id: 'a', state: 'running', status: 'Up 1m', unexpectedRestarts1h: n });

test('a dismissed exit stays hidden while the exit code is the same', async () => {
  const { dismissalFor, isDismissed } = await load();
  const { containerProblem } = await loadProblem();
  const c = exited(1);
  const d = dismissalFor(c, containerProblem(c));
  const later = { ...c, status: 'Exited (1) 3 hours ago' };
  assert.equal(isDismissed(d, later, containerProblem(later)), true);
});

test('a different exit code, or a new kind of problem, comes back', async () => {
  const { dismissalFor, isDismissed } = await load();
  const { containerProblem } = await loadProblem();
  const d = dismissalFor(exited(1), containerProblem(exited(1)));
  assert.equal(isDismissed(d, exited(2), containerProblem(exited(2))), false);
  const unhealthy = { id: 'a', state: 'running', health: 'unhealthy' };
  assert.equal(isDismissed(d, unhealthy, containerProblem(unhealthy)), false);
});

test('restart count falling as the window slides stays hidden; a rising one comes back', async () => {
  const { dismissalFor, isDismissed } = await load();
  const { containerProblem } = await loadProblem();
  const d = dismissalFor(restarting(2), containerProblem(restarting(2)));
  assert.equal(isDismissed(d, restarting(1), containerProblem(restarting(1))), true);
  assert.equal(isDismissed(d, restarting(2), containerProblem(restarting(2))), true);
  // 3 is the loop threshold: critical, a different level, so it is back regardless.
  assert.equal(isDismissed(d, restarting(3), containerProblem(restarting(3))), false);
});

test('a rising count inside the critical level comes back too', async () => {
  const { dismissalFor, isDismissed } = await load();
  const { containerProblem } = await loadProblem();
  const d = dismissalFor(restarting(4), containerProblem(restarting(4)));
  assert.equal(isDismissed(d, restarting(5), containerProblem(restarting(5))), false);
});

test('no problem means nothing is dismissed', async () => {
  const { dismissalFor, isDismissed } = await load();
  const { containerProblem } = await loadProblem();
  const d = dismissalFor(exited(1), containerProblem(exited(1)));
  assert.equal(isDismissed(d, exited(0), null), false);
  assert.equal(isDismissed(null, exited(1), containerProblem(exited(1))), false);
});

test('reconcile drops a cleared problem so the next one on that container shows', async () => {
  const { dismissalFor, reconcileDismissals, isDismissed } = await load();
  const { containerProblem } = await loadProblem();
  const host = { a: dismissalFor(exited(1), containerProblem(exited(1))) };
  const running = { id: 'a', state: 'running', status: 'Up 5s' };
  const after = reconcileDismissals(host, [running], { a: null });
  assert.deepEqual(after, {});
  // The same exit code again, after the container ran in between, is a new episode.
  assert.equal(isDismissed(after.a, exited(1), containerProblem(exited(1))), false);
});

test('reconcile keeps dismissals for containers not in the list, and returns the same object when nothing lapsed', async () => {
  const { dismissalFor, reconcileDismissals } = await load();
  const { containerProblem } = await loadProblem();
  const host = { a: dismissalFor(exited(1), containerProblem(exited(1))) };
  assert.equal(reconcileDismissals(host, [], {}), host);
  assert.equal(reconcileDismissals(host, [exited(1)], { a: containerProblem(exited(1)) }), host);
});

test('normalize drops malformed entries and non-object shapes', async () => {
  const { normalizeDismissals } = await load();
  const good = { kind: 'exit', level: 'warning', reason: 'Exited (1)', restarts: 0, at: 1 };
  assert.deepEqual(normalizeDismissals(null), {});
  assert.deepEqual(normalizeDismissals([good]), {});
  assert.deepEqual(
    normalizeDismissals({
      h1: { a: good, b: { ...good, kind: 'bogus' }, c: { ...good, level: 'info' }, d: { ...good, restarts: -1 }, e: 'x' },
      h2: [],
      h3: { z: { ...good, at: 'soon' } },
    }),
    { h1: { a: good } }
  );
});

test('a host keeps only the newest dismissals past the cap', async () => {
  const { withDismissed, MAX_DISMISSALS_PER_HOST } = await load();
  const entries = Array.from({ length: MAX_DISMISSALS_PER_HOST + 5 }, (_, i) => [
    `c${i}`,
    { kind: 'exit', level: 'warning', reason: 'Exited (1)', restarts: 0, at: i },
  ]);
  const host = withDismissed({}, entries);
  assert.equal(Object.keys(host).length, MAX_DISMISSALS_PER_HOST);
  assert.equal(Object.hasOwn(host, 'c0'), false);
  assert.equal(Object.hasOwn(host, `c${MAX_DISMISSALS_PER_HOST + 4}`), true);
});
