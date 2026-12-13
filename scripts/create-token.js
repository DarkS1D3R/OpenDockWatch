// Mint, list or revoke API tokens without the UI (for a headless agent). Uses server/db.js, so it
// writes to the configured database (OPENDOCKWATCH_DB_PATH, else data/opendockwatch.db).
const USAGE = `Usage:
  npm run create-token -- --name <name> --scope <read|logs|admin>
  npm run create-token -- --list
  npm run create-token -- --revoke <id>`;

const SCOPES = ['read', 'logs', 'admin'];

// Pure so it can be unit-tested: returns { command, ... } or { error }.
function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list') opts.list = true;
    else if (arg === '--name' || arg === '--scope' || arg === '--revoke') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value` };
      opts[arg.slice(2)] = value;
      i++;
    } else return { error: `unknown argument "${arg}"` };
  }
  const modes = [opts.list, opts.revoke !== undefined, opts.name !== undefined || opts.scope !== undefined].filter(Boolean);
  if (modes.length === 0) return { error: 'nothing to do' };
  if (modes.length > 1) return { error: '--list, --revoke and --name/--scope cannot be combined' };
  if (opts.list) return { command: 'list' };
  if (opts.revoke !== undefined) {
    if (!/^\d{1,15}$/.test(opts.revoke)) return { error: '--revoke needs a numeric token id' };
    return { command: 'revoke', id: Number(opts.revoke) };
  }
  const name = (opts.name || '').trim();
  if (!name || name.length > 64) return { error: '--name is required, up to 64 characters' };
  if (!SCOPES.includes(opts.scope)) return { error: `--scope must be one of ${SCOPES.join(', ')}` };
  return { command: 'create', name, scope: opts.scope };
}

// The same audit row the UI writes, attributed to "cli".
function audit(db, action, name) {
  db.insertAuditLog({
    ts: Date.now(),
    username: 'cli',
    hostId: 'app',
    containerId: null,
    containerName: name,
    action,
    result: 'ok',
    error: null,
  });
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    console.error(`${parsed.error}\n\n${USAGE}`);
    return 1;
  }
  // Required here, not at the top: loading it opens the database, which parseArgs's tests must not do.
  const db = require('../server/db');
  if (parsed.command === 'list') {
    for (const t of db.listApiTokens()) {
      const state = t.revokedAt ? 'revoked' : 'active';
      const used = t.lastUsedAt ? new Date(t.lastUsedAt).toISOString() : 'never';
      console.log(`${t.id}\t${t.name}\t${t.scope}\todw_${t.prefix}...\t${state}\tlast used ${used}`);
    }
  } else if (parsed.command === 'revoke') {
    const known = db.listApiTokens().find((t) => t.id === parsed.id);
    if (!known || !db.revokeApiToken(parsed.id)) {
      console.error(`No active token with id ${parsed.id}.`);
      return 1;
    }
    audit(db, 'api_token_revoke', known.name);
    console.log(`Revoked token ${parsed.id}.`);
  } else {
    const { id, token } = db.createApiToken({ name: parsed.name, scope: parsed.scope, createdBy: 'cli' });
    audit(db, 'api_token_create', parsed.name);
    console.log(`Token ${id} (${parsed.name}, ${parsed.scope}). It is shown once and cannot be recovered:\n\n${token}\n`);
  }
  db.close();
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { parseArgs };
