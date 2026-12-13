const test = require('node:test');
const assert = require('node:assert/strict');

let m;
test.before(async () => {
  m = await import('../public/js/lib/hostForm.js');
});

test('draftFromAgentUrl splits a saved address into the form fields', () => {
  assert.deepEqual(m.draftFromAgentUrl('https://edge-01.example.com:8443'), { address: 'edge-01.example.com', port: 8443, https: true });
  assert.deepEqual(m.draftFromAgentUrl('http://[::1]:3000'), { address: '::1', port: 3000, https: false });
  assert.deepEqual(m.draftFromAgentUrl('nonsense'), { address: '', port: 3000, https: false });
});

test('agentBody leaves a blank token out, so an edit keeps the stored one', () => {
  const draft = { id: 'edge-01', name: '', address: ' example.com ', port: '8080', https: true, token: '' };
  assert.deepEqual(m.agentBody(draft), {
    type: 'agent',
    address: 'example.com',
    port: 8080,
    https: true,
    allowInsecure: false,
    id: 'edge-01',
  });
  assert.equal(m.agentBody({ ...draft, https: false, allowInsecure: true }).allowInsecure, true);
  assert.equal(m.agentBody({ ...draft, https: true, allowInsecure: true }).allowInsecure, false, 'https never carries the opt-in');
  assert.equal(m.agentBody({ ...draft, token: 'odw_x' }).token, 'odw_x');
  assert.equal(m.agentBody({ ...draft, port: '', https: false }).port, 3000);
  assert.equal(m.agentBody({ ...draft, port: '' }).port, 443, 'a blank port with HTTPS on means 443');
});

test('defaultPortFor follows the HTTPS toggle', () => {
  assert.equal(m.defaultPortFor(true), 443);
  assert.equal(m.defaultPortFor(false), 3000);
});

test('portAfterHttpsToggle moves only a port still at the other scheme default', () => {
  assert.equal(m.portAfterHttpsToggle(3000, true), 443);
  assert.equal(m.portAfterHttpsToggle('3000', true), 443);
  assert.equal(m.portAfterHttpsToggle(443, false), 3000);
  assert.equal(m.portAfterHttpsToggle(8443, true), 8443, 'a typed port is kept');
  assert.equal(m.portAfterHttpsToggle(443, true), 443);
  assert.equal(m.portAfterHttpsToggle('', true), '', 'blank stays blank (the placeholder follows instead)');
});

test('agentTestMessage names the version, engine and token scope', () => {
  assert.equal(
    m.agentTestMessage({ agent: { version: '1.4.0', engine: 'docker', scope: 'admin' } }),
    'Connected: agent 1.4.0, Docker, token scope admin.'
  );
  assert.equal(m.agentTestMessage({ agent: { engine: 'podman' } }), 'Connected: Podman, token scope unknown.');
  assert.equal(m.agentTestMessage({}), 'Connected: token scope unknown.');
});

test('the list line shows an agent host by its URL', () => {
  assert.equal(m.hostAddressLabel({ type: 'agent', agentUrl: 'http://edge-01.example.com:3000' }), 'http://edge-01.example.com:3000');
  assert.equal(m.hostAddressLabel({ dockerHost: 'ssh://u@h' }), 'ssh://u@h');
  assert.equal(m.hostAddressLabel({ dockerHost: null }), 'local socket');
});

test('plain HTTP blocks the form until the opt-in is ticked; https never does', () => {
  assert.equal(m.insecureBlocked({ https: false, allowInsecure: false }), true);
  assert.equal(m.insecureBlocked({ https: false, allowInsecure: true }), false);
  assert.equal(m.insecureBlocked({ https: true, allowInsecure: false }), false);
});
