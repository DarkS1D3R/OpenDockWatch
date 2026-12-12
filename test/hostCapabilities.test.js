const test = require('node:test');
const assert = require('node:assert/strict');

let m;
test.before(async () => {
  m = await import('../public/js/lib/hostCapabilities.js');
});

const agent = (scope) => ({ id: 'edge-01', type: 'agent', agent: { scope } });

test('a CLI host, and no host at all, can do everything', () => {
  for (const cap of ['logs', 'actions', 'top', 'unmaskedInspect']) {
    assert.equal(m.hostCan({ id: 'a', type: 'docker' }, cap), true);
    assert.equal(m.hostCan({ id: 'a' }, cap), true);
    assert.equal(m.hostCan(null, cap), true);
  }
});

test('until phases 4 and 5, an agent host offers no logs or actions whatever its scope', () => {
  assert.equal(m.AGENT_SUPPORT.logs, false);
  assert.equal(m.AGENT_SUPPORT.actions, false);
  assert.equal(m.hostCan(agent('admin'), 'logs'), false);
  assert.equal(m.hostCan(agent('admin'), 'actions'), false);
});

test('top and unmasked inspect need the admin scope', () => {
  assert.equal(m.hostCan(agent('admin'), 'top'), true);
  assert.equal(m.hostCan(agent('admin'), 'unmaskedInspect'), true);
  assert.equal(m.hostCan(agent('logs'), 'top'), false);
  assert.equal(m.hostCan(agent('read'), 'top'), false);
  assert.equal(m.hostCan(agent('read'), 'unmaskedInspect'), false);
});

test('an unknown scope, a missing agent and an unknown capability are all refused', () => {
  assert.equal(m.hostCan(agent(null), 'top'), false);
  assert.equal(m.hostCan({ id: 'x', type: 'agent' }, 'top'), false);
  assert.equal(m.hostCan(agent('root'), 'top'), false);
  assert.equal(m.hostCan(agent('admin'), 'toString'), false);
  assert.equal(m.hostCan(agent('admin'), 'nope'), false);
});

test('once a phase flips its flag, the scope alone decides', () => {
  const saved = { ...m.AGENT_SUPPORT };
  try {
    m.AGENT_SUPPORT.logs = true;
    m.AGENT_SUPPORT.actions = true;
    assert.equal(m.hostCan(agent('read'), 'logs'), false);
    assert.equal(m.hostCan(agent('logs'), 'logs'), true);
    assert.equal(m.hostCan(agent('logs'), 'actions'), false);
    assert.equal(m.hostCan(agent('admin'), 'actions'), true);
  } finally {
    Object.assign(m.AGENT_SUPPORT, saved);
  }
});

test('scopeAtLeast orders read < logs < admin', () => {
  assert.equal(m.scopeAtLeast('admin', 'logs'), true);
  assert.equal(m.scopeAtLeast('logs', 'admin'), false);
  assert.equal(m.scopeAtLeast('read', 'read'), true);
  assert.equal(m.scopeAtLeast(undefined, 'read'), false);
});

test('limitNote explains why, and is null when allowed', () => {
  assert.equal(m.limitNote({ type: 'docker' }, 'logs'), null);
  assert.match(m.limitNote(agent('admin'), 'logs'), /not available on agent hosts yet/i);
  assert.match(m.limitNote(agent('read'), 'top'), /read scope/);
  assert.match(m.limitNote(agent(null), 'top'), /no known scope/);
});
