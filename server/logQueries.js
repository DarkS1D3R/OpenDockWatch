const hostDriver = require('./hostDriver');
const docker = require('./docker');
const { mapLimit } = require('./composeGroup');
const { intParam } = require('./routes/middleware');

// Log paging and search shared by the UI routes and the agent API, so both validate and answer alike.
// Why these limits: docs/architecture/server.md (log history paging, compose-wide log search).
const MAX_HISTORY_LIMIT = 20_000;
const LOG_SEARCH_CONCURRENCY = 3;
const LOG_SEARCH_DEADLINE_MS = 30_000;
const LOG_SEARCH_MAX_QUERY = 200;
const LOG_SEARCH_MAX_MINUTES = 7 * 24 * 60;
const LOG_SEARCH_MAX_LIMIT = 2000;
// App-wide, not per user: each search can hold LOG_SEARCH_CONCURRENCY of docker.js's slots for its whole deadline.
const LOG_SEARCH_MAX_ACTIVE = 2;
let activeSearches = 0;

// Resolves to { error } (answer 400) or { before, cursor, limit }: `before` true for older, false for newer.
function parseHistoryQuery(query) {
  const { before, after } = query;
  if ((before === undefined) === (after === undefined)) return { error: 'give exactly one of before or after' };
  const cursor = String(before === undefined ? after : before);
  if (!docker.LOG_TS_RE.test(`${cursor} `)) return { error: 'cursor must be a docker log timestamp' };
  return { before: before !== undefined, cursor, limit: intParam(query.limit, 10_000, MAX_HISTORY_LIMIT) || 10_000 };
}

function readHistory(host, id, parsed) {
  return parsed.before
    ? hostDriver.getLogsBefore(host, id, { before: parsed.cursor, limit: parsed.limit })
    : hostDriver.getLogsAfter(host, id, { after: parsed.cursor, limit: parsed.limit });
}

// { error } or { query, sinceMinutes, limit } from a compose search's query string.
function parseSearchQuery(raw) {
  const query = typeof raw.q === 'string' ? raw.q.trim() : '';
  if (!query) return { error: 'q is required' };
  if (query.length > LOG_SEARCH_MAX_QUERY) return { error: `q must be at most ${LOG_SEARCH_MAX_QUERY} characters` };
  return {
    query,
    sinceMinutes: intParam(raw.sinceMinutes, 60, LOG_SEARCH_MAX_MINUTES) || 60,
    limit: intParam(raw.limit, 500, LOG_SEARCH_MAX_LIMIT) || 500,
  };
}

function startSearch() {
  if (activeSearches >= LOG_SEARCH_MAX_ACTIVE) return false;
  activeSearches += 1;
  return true;
}

function endSearch() {
  activeSearches -= 1;
}

// One scan per container, a few at a time under one deadline, merged on one timeline.
async function searchGroup(host, group, { query, sinceMinutes, limit }) {
  const since = new Date(Date.now() - sinceMinutes * 60_000).toISOString();
  const deadline = Date.now() + LOG_SEARCH_DEADLINE_MS;
  const results = await mapLimit(group, LOG_SEARCH_CONCURRENCY, async (c) => {
    const base = { containerId: c.id, containerName: c.name };
    try {
      return { ...base, ...(await hostDriver.searchLogs(host, c.id, { since, query, limit, deadline })) };
    } catch (err) {
      return { ...base, error: err.stderr || err.message };
    }
  });
  return { searched: group.length, ...docker.mergeLogSearch(results, limit) };
}

module.exports = {
  MAX_HISTORY_LIMIT,
  LOG_SEARCH_DEADLINE_MS,
  LOG_SEARCH_MAX_ACTIVE,
  parseHistoryQuery,
  readHistory,
  parseSearchQuery,
  startSearch,
  endSearch,
  searchGroup,
};
