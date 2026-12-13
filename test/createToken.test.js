const test = require('node:test');
const assert = require('node:assert/strict');

// parseArgs is pure; requiring the script must not open the database (main() loads db lazily).
const { parseArgs } = require('../scripts/create-token');

test('create needs a name and a valid scope', () => {
  assert.deepEqual(parseArgs(['--name', 'central', '--scope', 'admin']), { command: 'create', name: 'central', scope: 'admin' });
  assert.deepEqual(parseArgs(['--scope', 'read', '--name', '  edge-01  ']), { command: 'create', name: 'edge-01', scope: 'read' });
  assert.ok(parseArgs(['--name', 'central']).error);
  assert.ok(parseArgs(['--scope', 'admin']).error);
  assert.ok(parseArgs(['--name', 'central', '--scope', 'root']).error);
  assert.ok(parseArgs(['--name', '   ', '--scope', 'read']).error);
  assert.ok(parseArgs(['--name', 'x'.repeat(65), '--scope', 'read']).error);
});

test('--list and --revoke', () => {
  assert.deepEqual(parseArgs(['--list']), { command: 'list' });
  assert.deepEqual(parseArgs(['--revoke', '12']), { command: 'revoke', id: 12 });
  assert.ok(parseArgs(['--revoke', 'abc']).error);
  assert.ok(parseArgs(['--revoke', '-1']).error);
  assert.ok(parseArgs(['--revoke']).error);
});

test('bad invocations are errors', () => {
  assert.ok(parseArgs([]).error);
  assert.ok(parseArgs(['--bogus']).error);
  assert.ok(parseArgs(['--name', '--scope', 'read']).error, 'a flag is not a value');
  assert.ok(parseArgs(['--list', '--revoke', '1']).error);
  assert.ok(parseArgs(['--list', '--name', 'x', '--scope', 'read']).error);
});
