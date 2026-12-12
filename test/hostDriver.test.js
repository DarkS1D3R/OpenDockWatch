const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const docker = require('../server/docker');
const hostDriver = require('../server/hostDriver');

const HOST_FUNCTIONS = Object.keys(hostDriver).filter((k) => k !== 'driverFor');
const host = { id: 'h1', name: 'Host One' };

test('hostDriver exports the host-touching functions, and each exists on docker', () => {
  assert.ok(HOST_FUNCTIONS.length > 20);
  for (const name of HOST_FUNCTIONS) assert.equal(typeof docker[name], 'function', name);
});

test('driverFor returns the docker module for any host', () => {
  assert.equal(hostDriver.driverFor(host), docker);
  assert.equal(hostDriver.driverFor({ id: 'h2', dockerHost: 'ssh://u@h' }), docker);
});

test('every wrapper passes all arguments through and returns the result', (t) => {
  for (const name of HOST_FUNCTIONS) {
    const calls = [];
    const result = Promise.resolve({ name });
    t.mock.method(docker, name, (...args) => {
      calls.push(args);
      return result;
    });
    const extra = { opt: 1 };
    const out = hostDriver[name](host, 'c1', extra, () => {});
    assert.equal(out, result, name);
    assert.equal(calls.length, 1, name);
    assert.equal(calls[0][0], host, name);
    assert.equal(calls[0][1], 'c1', name);
    assert.equal(calls[0][2], extra, name);
    assert.equal(calls[0].length, 4, name);
    docker[name].mock.restore();
  }
});

test('a stream-like return value is handed back unchanged', (t) => {
  const child = { stdout: {}, kill() {} };
  t.mock.method(docker, 'streamLogs', () => child);
  assert.equal(hostDriver.streamLogs(host, 'c1', { tail: 5 }), child);
});

test('a stub placed on docker after hostDriver was required is the one called', (t) => {
  const stub = t.mock.method(docker, 'listContainers', async () => ['stubbed']);
  return hostDriver.listContainers(host).then((out) => {
    assert.deepEqual(out, ['stubbed']);
    assert.equal(stub.mock.callCount(), 1);
  });
});

test('errors from the implementation propagate unchanged', async (t) => {
  const err = new Error('boom');
  t.mock.method(docker, 'getStats', async () => {
    throw err;
  });
  await assert.rejects(hostDriver.getStats(host), (e) => e === err);
});

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith('.js') ? [p] : [];
  });
}

test('no server file calls a host-touching function directly on docker', () => {
  const serverDir = path.join(__dirname, '..', 'server');
  const alt = HOST_FUNCTIONS.join('|');
  // docker.X(...) and an inline require('./docker').X(...) both count as direct calls.
  const direct = new RegExp(`(\\bdocker|require\\(['"](?:\\.\\./|\\./)docker['"]\\))\\s*\\.\\s*(${alt})\\b`);
  const destructured = new RegExp(`(?:const|let|var)\\s*\\{[^}]*\\b(${alt})\\b[^}]*\\}\\s*=\\s*require\\(['"](\\.\\./|\\./)docker['"]\\)`);
  const offenders = [];
  for (const file of sourceFiles(serverDir)) {
    const base = path.basename(file);
    if (base === 'docker.js' || base === 'hostDriver.js') continue;
    const code = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join('\n');
    if (direct.test(code) || destructured.test(code)) offenders.push(path.relative(serverDir, file));
  }
  assert.deepEqual(offenders, [], 'route these through server/hostDriver.js (see docs/architecture/server.md#host-driver)');
});
