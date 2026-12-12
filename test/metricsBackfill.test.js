const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let seedMetricsHistory;
before(async () => {
  ({ seedMetricsHistory } = await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'lib', 'metricsBackfill.js'))));
});

test('seedMetricsHistory', async (t) => {
  await t.test('fills an empty buffer with the server rows, oldest first, keeping only cpu/mem', () => {
    const history = {};
    seedMetricsHistory(
      history,
      {
        web: [
          { cpu: 1, mem: 10, extra: 'x' },
          { cpu: 2, mem: 20 },
        ],
      },
      23
    );
    assert.deepEqual(history, {
      web: [
        { cpu: 1, mem: 10 },
        { cpu: 2, mem: 20 },
      ],
    });
  });

  await t.test('never touches a buffer the poll loop has already started', () => {
    const history = { web: [{ cpu: 5, mem: 50 }] };
    seedMetricsHistory(history, { web: [{ cpu: 1, mem: 10 }] }, 23);
    assert.deepEqual(history.web, [{ cpu: 5, mem: 50 }]);
  });

  await t.test('keeps only the newest maxLen rows', () => {
    const history = {};
    const rows = Array.from({ length: 30 }, (_, i) => ({ cpu: i, mem: i }));
    seedMetricsHistory(history, { web: rows }, 23);
    assert.equal(history.web.length, 23);
    assert.equal(history.web[0].cpu, 7);
    assert.equal(history.web[22].cpu, 29);
  });

  await t.test('drops malformed rows and ignores a missing or junk payload', () => {
    const history = {};
    seedMetricsHistory(history, { web: [null, { cpu: 'a', mem: 1 }, { cpu: 1, mem: 2 }], db: 'nope', cache: [{ cpu: null, mem: 1 }] }, 23);
    assert.deepEqual(history, { web: [{ cpu: 1, mem: 2 }] });
    seedMetricsHistory(history, undefined, 23);
    seedMetricsHistory(history, null, 23);
    assert.deepEqual(history, { web: [{ cpu: 1, mem: 2 }] });
  });

  // A container id comes from docker, but the lookup must not be fooled by an inherited key.
  await t.test('a key that only exists on the prototype is still seeded', () => {
    const history = {};
    seedMetricsHistory(history, { constructor: [{ cpu: 1, mem: 1 }] }, 23);
    assert.deepEqual(history.constructor, [{ cpu: 1, mem: 1 }]);
  });
});
