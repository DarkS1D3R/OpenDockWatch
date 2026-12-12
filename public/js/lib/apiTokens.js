// Pure helpers for the Settings > API tokens tab. Rows are `GET /api/api-tokens`' (camelCase).

// Mirrors server/apiTokens.js SCOPES; checked by test/sharedConstants.test.js.
export const TOKEN_SCOPES = ['read', 'logs', 'admin'];

export const SCOPE_HELP = {
  read: 'Monitoring, inspect and top, masked like a viewer.',
  logs: 'Everything in read, plus log streams, history, search and download.',
  admin: 'Everything in logs, plus start/stop/restart and compose actions. Root-equivalent on that host.',
};

export function tokenDisplayPrefix(prefix) {
  return `odw_${prefix}…`;
}

export function tokenStatus(row) {
  return row.revokedAt ? 'revoked' : 'active';
}

// One display row per token: the strings the table shows, so the template stays free of logic.
export function formatTokenRow(row, formatTime = (ts) => new Date(ts).toLocaleString()) {
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    prefix: tokenDisplayPrefix(row.prefix),
    created: formatTime(row.createdAt),
    lastUsed: row.lastUsedAt ? formatTime(row.lastUsedAt) : 'never',
    status: tokenStatus(row),
    revoked: Boolean(row.revokedAt),
  };
}
