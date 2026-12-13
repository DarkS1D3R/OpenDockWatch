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

test('an agent host offers actions to an admin token only; logs follow the scope', () => {
  assert.equal(m.AGENT_SUPPORT.logs, true);
  assert.equal(m.AGENT_SUPPORT.actions, true);
  assert.equal(m.hostCan(agent('admin'), 'actions'), true);
  assert.equal(m.hostCan(agent('logs'), 'actions'), false);
  assert.equal(m.hostCan(agent('read'), 'actions'), false);
  assert.equal(m.hostCan(agent('admin'), 'logs'), true);
  assert.equal(m.hostCan(agent('logs'), 'logs'), true);
  assert.equal(m.hostCan(agent('read'), 'logs'), false);
});

test('logs also need the agent to list them, once its capabilities are known', () => {
  const withCaps = (scope, capabilities) => ({ id: 'edge-01', type: 'agent', agent: { scope, capabilities } });
  assert.equal(m.hostCan(withCaps('logs', ['info', 'events']), 'logs'), false);
  assert.equal(m.hostCan(withCaps('logs', ['info', 'logs']), 'logs'), true);
  assert.equal(m.hostCan(withCaps('logs', null), 'logs'), true, 'unknown capabilities do not block');
  assert.equal(m.hostCan(withCaps('admin', ['info']), 'top'), true, 'only logs and actions are capability-gated');
});

test('actions also need the agent to list them, once its capabilities are known', () => {
  const withCaps = (capabilities) => ({ id: 'edge-01', type: 'agent', agent: { scope: 'admin', capabilities } });
  assert.equal(m.hostCan(withCaps(['info', 'logs']), 'actions'), false);
  assert.match(m.limitNote(withCaps(['info', 'logs']), 'actions'), /too old/);
  assert.equal(m.hostCan(withCaps(['info', 'actions']), 'actions'), true);
  assert.equal(m.hostCan(withCaps(null), 'actions'), true);
});

test('limitNote says why: scope, too old an agent, or not supported', () => {
  const old = { id: 'e', type: 'agent', agent: { scope: 'logs', capabilities: ['info'] } };
  assert.match(m.limitNote(old, 'logs'), /too old/);
  assert.match(m.limitNote(agent('read'), 'logs'), /read scope/);
  assert.match(m.limitNote(agent('logs'), 'actions'), /logs scope/);
  assert.equal(m.limitNote(agent('logs'), 'logs'), null);
  assert.match(m.limitNote({ id: 'e', type: 'agent', agent: { scope: 'read', capabilities: ['info'] } }, 'logs'), /read scope/);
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

test('a capability the central does not support is refused whatever the scope, and the scope decides once it does', () => {
  const saved = { ...m.AGENT_SUPPORT };
  try {
    m.AGENT_SUPPORT.actions = false;
    assert.equal(m.hostCan(agent('admin'), 'actions'), false);
    assert.match(m.limitNote(agent('admin'), 'actions'), /not available on agent hosts yet/i);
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
  assert.equal(m.limitNote(agent('admin'), 'actions'), null);
  assert.equal(m.limitNote(agent('admin'), 'logs'), null);
  assert.match(m.limitNote(agent('read'), 'top'), /read scope/);
  assert.match(m.limitNote(agent(null), 'top'), /no known scope/);
});
