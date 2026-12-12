const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const hosts = require('../server/hosts');
const secrets = require('../server/secrets');
const agentClient = require('../server/agentClient');
const docker = require('../server/docker');
const hostDriver = require('../server/hostDriver');

const { parseAgentUrl, hasLocalHost, isAgentHost, isValidAgentFingerprint } = hosts;

test.describe('agent URL validation', () => {
  test('accepts http and https, and defaults the port to 3000', () => {
    assert.deepEqual(parseAgentUrl('http://edge-01.example.com'), { url: 'http://edge-01.example.com:3000' });
    assert.deepEqual(parseAgentUrl('https://edge-01.example.com:8443'), { url: 'https://edge-01.example.com:8443' });
    assert.deepEqual(parseAgentUrl('  http://10.0.0.5:3000/  '), { url: 'http://10.0.0.5:3000' });
    assert.deepEqual(parseAgentUrl('http://[::1]:3100'), { url: 'http://[::1]:3100' });
  });

  test('keeps an explicit port that equals the scheme default', () => {
    assert.deepEqual(parseAgentUrl('https://example.com:443'), { url: 'https://example.com:443' });
    assert.deepEqual(parseAgentUrl('http://example.com:80'), { url: 'http://example.com:80' });
  });

  test('refuses other schemes, credentials, paths, queries and fragments', () => {
    for (const bad of [
      'ftp://example.com',
      'ssh://user@example.com',
      'example.com',
      'http://',
      'http://user:pass@example.com',
      'http://user@example.com',
      'http://example.com/api',
      'http://example.com/?x=1',
      'http://example.com#frag',
      'http://example.com:0',
      'http://example.com:65536',
      'http://example.com:abc',
      'http://example.com\\@evil.test',
      'http://exa mple.com',
      'http://exam\nple.com',
      'http://[user:pw@evil.test/x]:3000',
      'http://exämple.com',
      'file:///etc/passwd',
      '',
      null,
      42,
    ]) {
      const out = parseAgentUrl(bad);
      assert.ok(out.error, `should refuse ${JSON.stringify(bad)}`);
      assert.equal(out.url, undefined);
    }
  });

  test('fingerprint format', () => {
    assert.ok(isValidAgentFingerprint(`sha256:${'ab'.repeat(32)}`));
    assert.ok(!isValidAgentFingerprint('sha256:abc'));
    assert.ok(!isValidAgentFingerprint(`md5:${'ab'.repeat(32)}`));
  });
});

test('an entry without a type is a CLI host, and agent hosts do not count as the local socket', () => {
  assert.equal(isAgentHost({ id: 'a', dockerHost: null }), false);
  assert.equal(isAgentHost({ id: 'a', type: 'agent', agentUrl: 'http://x:3000' }), true);
  const list = [{ id: 'edge-01', type: 'agent', agentUrl: 'http://edge-01.example.com:3000' }];
  assert.equal(hasLocalHost(list), false);
  assert.equal(hasLocalHost([...list, { id: 'local', dockerHost: null }]), true);
});

test.describe('secrets store', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odw-secrets-'));
  const file = path.join(dir, 'secrets.json');
  const keyA = crypto.randomBytes(32).toString('hex');
  const keyB = crypto.randomBytes(32).toString('hex');
  const TOKEN = `odw_${'A'.repeat(43)}`;

  test.before(() => {
    process.env.OPENDOCKWATCH_SECRETS_PATH = file;
  });
  test.after(() => {
    delete process.env.OPENDOCKWATCH_SECRETS_PATH;
    delete process.env.SECRETS_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test.beforeEach(() => {
    fs.rmSync(file, { force: true });
    process.env.SECRETS_KEY = keyA;
  });

  test('encrypts and decrypts a token, and the file holds no plaintext', () => {
    secrets.setToken('edge-01', TOKEN);
    assert.equal(secrets.getToken('edge-01'), TOKEN);
    assert.equal(secrets.hasToken('edge-01'), true);
    assert.equal(secrets.hasToken('edge-02'), false);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes(TOKEN) && !text.includes('A'.repeat(20)));
    const entry = JSON.parse(text).tokens['edge-01'];
    assert.deepEqual(Object.keys(entry).sort(), ['data', 'iv', 'tag']);
  });

  test('every save uses a fresh IV, so the same token encrypts differently', () => {
    secrets.setToken('edge-01', TOKEN);
    const first = JSON.parse(fs.readFileSync(file, 'utf8')).tokens['edge-01'];
    secrets.setToken('edge-01', TOKEN);
    const second = JSON.parse(fs.readFileSync(file, 'utf8')).tokens['edge-01'];
    assert.notEqual(first.iv, second.iv);
    assert.notEqual(first.data, second.data);
  });

  test('the file is written with mode 0600 on platforms that have modes', { skip: process.platform === 'win32' }, () => {
    secrets.setToken('edge-01', TOKEN);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  test('a missing key refuses to store or read, naming SECRETS_KEY', () => {
    secrets.setToken('edge-01', TOKEN);
    delete process.env.SECRETS_KEY;
    assert.throws(() => secrets.setToken('edge-02', TOKEN), { code: 'no_key', message: /SECRETS_KEY is not set/ });
    assert.throws(() => secrets.getToken('edge-01'), { code: 'no_key' });
    assert.equal(secrets.hasToken('edge-01'), true, 'whether a token is stored needs no key');
    assert.match(secrets.tokenProblem('edge-01'), /SECRETS_KEY is not set/);
  });

  test('a malformed key is refused with how to fix it', () => {
    process.env.SECRETS_KEY = 'too-short';
    assert.throws(() => secrets.setToken('edge-01', TOKEN), { code: 'bad_key', message: /64 hex characters/ });
  });

  test('the wrong key fails with a clear error and never returns garbage', () => {
    secrets.setToken('edge-01', TOKEN);
    process.env.SECRETS_KEY = keyB;
    assert.throws(() => secrets.getToken('edge-01'), { code: 'wrong_key', message: /not the key it was saved with/ });
    assert.match(secrets.tokenProblem('edge-01'), /not the key/);
    process.env.SECRETS_KEY = keyA;
    assert.equal(secrets.getToken('edge-01'), TOKEN, 'the right key still works');
  });

  test('a blob moved to another host id does not decrypt', () => {
    secrets.setToken('edge-01', TOKEN);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.tokens['edge-02'] = data.tokens['edge-01'];
    fs.writeFileSync(file, JSON.stringify(data));
    assert.throws(() => secrets.getToken('edge-02'), { code: 'wrong_key' });
  });

  test('a host with no stored token says so, and delete removes only that one', () => {
    secrets.setToken('edge-01', TOKEN);
    secrets.setToken('edge-02', `${TOKEN}x`);
    assert.throws(() => secrets.getToken('edge-03'), { code: 'missing' });
    secrets.deleteToken('edge-01');
    assert.equal(secrets.hasToken('edge-01'), false);
    assert.equal(secrets.getToken('edge-02'), `${TOKEN}x`);
    secrets.deleteToken('edge-01');
  });

  test('no error message contains the token', () => {
    secrets.setToken('edge-01', TOKEN);
    process.env.SECRETS_KEY = keyB;
    for (const fn of [() => secrets.getToken('edge-01'), () => secrets.getToken('nope')]) {
      try {
        fn();
        assert.fail('should throw');
      } catch (err) {
        assert.ok(!err.message.includes(TOKEN));
      }
    }
  });
});

test.describe('event de-duplication', () => {
  const line = (timeNano, action = 'start', id = 'abc') =>
    JSON.stringify({ Type: 'container', Action: action, Actor: { ID: id }, timeNano, time: Math.floor(timeNano / 1e9) });

  test('drops a line the agent resends at the since boundary, and keeps the new ones', () => {
    const d = agentClient.createEventDeduper();
    assert.equal(d.accept(line(1_700_000_000_000_000_000)), true);
    assert.equal(d.accept(line(1_700_000_001_000_000_000, 'die')), true);
    assert.equal(d.accept(line(1_700_000_001_000_000_000, 'die')), false, 'boundary repeat');
    assert.equal(d.accept(line(1_700_000_001_000_000_000, 'die', 'other')), true, 'same instant, other container');
    assert.equal(d.lastTs, 1_700_000_001_000);
  });

  test('blank heartbeat lines never pass', () => {
    const d = agentClient.createEventDeduper();
    assert.equal(d.accept(''), false);
    assert.equal(d.accept('   '), false);
  });

  test('lines older than the window are forgotten, so memory stays bounded', () => {
    const d = agentClient.createEventDeduper(1000);
    d.accept(line(1_700_000_000_000_000_000));
    d.accept(line(1_700_000_100_000_000_000));
    assert.equal(d.accept(line(1_700_000_000_000_000_000)), true, 'pruned, so it would pass again');
  });

  test('a line that is not JSON is passed on once for the parser to skip', () => {
    const d = agentClient.createEventDeduper();
    assert.equal(d.accept('garbage'), true);
    assert.equal(d.accept('garbage'), false);
  });
});

test.describe('hostDriver dispatch', () => {
  const agent = { id: 'edge-01', type: 'agent', agentUrl: 'http://edge-01.example.com:3000' };

  test('an agent host goes to agentClient and anything else to docker', () => {
    assert.equal(hostDriver.driverFor(agent), agentClient);
    assert.equal(hostDriver.driverFor({ id: 'x', dockerHost: 'ssh://u@h' }), docker);
    assert.equal(hostDriver.driverFor({ id: 'x' }), docker);
  });

  test('agentClient implements every function hostDriver exposes', () => {
    const names = Object.keys(hostDriver).filter((k) => k !== 'driverFor');
    for (const name of names) assert.equal(typeof agentClient[name], 'function', name);
  });

  test('the not-yet-supported functions fail with a clear error the callers already handle', async () => {
    for (const fn of ['containerAction', 'getLogsBefore', 'getLogsAfter', 'searchLogs']) {
      await assert.rejects(agentClient[fn](agent, 'abc'), { message: /not supported on agent hosts yet/ }, fn);
    }
    for (const fn of ['streamLogs', 'downloadLogs']) {
      const child = agentClient[fn](agent, 'abc');
      const seen = [];
      child.on('error', (err) => seen.push(['error', err.message]));
      child.on('close', () => seen.push(['close']));
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(seen[0][0], 'error');
      assert.match(seen[0][1], /not supported on agent hosts yet/);
      assert.deepEqual(seen[1], ['close']);
      assert.equal(typeof child.stdout.pipe, 'function', 'downloadLogs pipes stdout');
    }
  });

  test('the stats stream is inert: it never prints, and closes when killed', async () => {
    const child = agentClient.streamStats(agent);
    let data = false;
    child.stdout.on('data', () => (data = true));
    const closed = new Promise((resolve) => child.on('close', resolve));
    child.kill();
    await closed;
    assert.equal(data, false);
  });

  test('podman health and icon refresh are no-ops: the agent supplies both', async () => {
    assert.equal(await agentClient.refreshPodmanHealth(agent, [], () => assert.fail('no transitions')), undefined);
    assert.equal(await agentClient.refreshIconHints(agent, []), undefined);
  });
});
