const express = require('express');
const { requireApiToken } = require('../apiTokens');
const { requireServedHost } = require('../agentHost');
const { serveEvents } = require('../agentEvents');
const { serveLogs } = require('../agentLogs');
const logQueries = require('../logQueries');
const logger = require('../logger');
const { createSlowCache } = require('../slowCache');
const hostDriver = require('../hostDriver');
// The module object, for the pure helpers and per-host caches (iconHintFor, hostEngine, ...).
const docker = require('../docker');
const metricsCollector = require('../metricsCollector');
const inventory = require('../inventory');
const composeScripts = require('../composeScripts');
const { requireContainerId, requireContainerAction, CONTAINER_ID_RE, dockerError, tailParam, intParam } = require('./middleware');
const { handleContainerAction, handleComposeGroup } = require('./containers');
const { version: agentVersion } = require('../../package.json');

// The agent API: bearer-token only, mounted outside the session-guarded `/api` (see index.js).
// Each endpoint is the remote form of one hostDriver function. Design: docs/architecture/server.md#agent-api.
const router = express.Router();

const API_VERSION = 1;
const CAPABILITIES = [
  'info',
  'check',
  'containers',
  'stats',
  'host-info',
  'disk-usage',
  'inventory',
  'topology',
  'images',
  'inspect',
  'top',
  'events',
  'logs',
  'actions',
];
// The central's user as it names itself in X-ODW-Actor: information for the audit row, not identity.
const ACTOR_RE = /^[A-Za-z0-9._@+-]{1,64}$/;
const MAX_IDS = 500;
// Under REQUEST_TIMEOUT_MS, so a slow call answers 202 instead of a 504.
const SLOW_WAIT_MS = 40_000;
// What docker's --since accepts from the central's toISOString(); anything else could be read as a flag.
const SINCE_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const MAX_SEARCH_BUDGET_MS = logQueries.LOG_SEARCH_DEADLINE_MS;
const IMAGE_ID_RE = /^(sha256:)?[0-9a-f]{12,64}$/;

const dfCache = createSlowCache((host) => hostDriver.getInventoryDf(host), {
  ttlMs: inventory.MIN_FORCED_REFRESH_MS,
  waitMs: SLOW_WAIT_MS,
});
const networksCache = createSlowCache((host) => hostDriver.getNetworks(host), {
  ttlMs: inventory.MIN_FORCED_REFRESH_MS,
  waitMs: SLOW_WAIT_MS,
});

const read = [requireApiToken('read'), requireServedHost];

// The collector's snapshot when it has a usable poll, the same rule as the UI's containersFor.
function usableSnapshot(host) {
  const snapshot = metricsCollector.getSnapshot(host.id);
  return snapshot && snapshot.reachable && snapshot.statsTs ? snapshot : null;
}

function handler(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      dockerError(res, err);
    }
  };
}

// ?ids=a,b,c -> a validated array, or null after answering 400.
function parseIds(req, res, idRe, what) {
  const raw = req.query.ids;
  if (raw === undefined || raw === '') return [];
  if (typeof raw !== 'string') {
    res.status(400).json({ error: 'ids must be one comma-separated value' });
    return null;
  }
  const ids = raw.split(',');
  if (ids.length > MAX_IDS) {
    res.status(400).json({ error: `too many ids (max ${MAX_IDS})` });
    return null;
  }
  if (!ids.every((id) => idRe.test(id))) {
    res.status(400).json({ error: `invalid ${what} id` });
    return null;
  }
  return ids;
}

router.get('/token', requireApiToken('read'), (req, res) => {
  res.json({ name: req.apiToken.name, scope: req.apiToken.scope });
});

router.get('/info', ...read, (req, res) => {
  const host = req.odwHost;
  const snapshot = metricsCollector.getSnapshot(host.id);
  const hostInfo = snapshot && snapshot.hostInfo;
  res.json({
    agentVersion,
    apiVersion: API_VERSION,
    capabilities: CAPABILITIES,
    host: { id: host.id, name: host.name || (hostInfo && hostInfo.hostname) || host.id },
    engine: docker.hostEngine(host.id) || (hostInfo && hostInfo.engine) || null,
    serverTime: Date.now(),
  });
});

router.get(
  '/check',
  ...read,
  handler(async (req, res) => {
    const snapshot = metricsCollector.getSnapshot(req.odwHost.id);
    if (snapshot && snapshot.ts) return res.json({ reachable: snapshot.reachable });
    res.json({ reachable: await hostDriver.checkHost(req.odwHost) });
  })
);

router.get(
  '/containers',
  ...read,
  handler(async (req, res) => {
    const host = req.odwHost;
    const snapshot = req.query.fresh === '1' ? null : usableSnapshot(host);
    const containers = snapshot ? snapshot.containers : await hostDriver.listContainers(host);
    // Copies: the snapshot's rows are the collector's own. iconHint is the one thing the central cannot compute.
    res.json(containers.map((c) => ({ ...c, iconHint: docker.iconHintFor(host.id, c.id) })));
  })
);

router.get(
  '/stats',
  ...read,
  handler(async (req, res) => {
    const snapshot = usableSnapshot(req.odwHost);
    res.json(snapshot ? snapshot.stats : await hostDriver.getStats(req.odwHost));
  })
);

router.get(
  '/host-info',
  ...read,
  handler(async (req, res) => {
    const snapshot = metricsCollector.getSnapshot(req.odwHost.id);
    if (snapshot && snapshot.reachable && snapshot.hostInfo) return res.json(snapshot.hostInfo);
    res.json(docker.cachedHostInfo(req.odwHost.id) || (await hostDriver.getHostInfo(req.odwHost)));
  })
);

router.get(
  '/disk-usage',
  ...read,
  handler(async (req, res) => {
    const snapshot = metricsCollector.getSnapshot(req.odwHost.id);
    if (snapshot && (snapshot.diskUsage || snapshot.diskUsageError)) {
      return res.json({ rows: snapshot.diskUsage || [], error: snapshot.diskUsageError || null });
    }
    res.json({ rows: await hostDriver.getDiskUsage(req.odwHost), error: null });
  })
);

router.get(
  '/disk-usage/images',
  ...read,
  handler(async (req, res) => {
    res.json(await hostDriver.getDiskUsageImages(req.odwHost));
  })
);

function slowRoute(cache) {
  return handler(async (req, res) => {
    const result = await cache.get(req.odwHost);
    if (result.pending) return res.status(202).json({ refreshing: true });
    res.json(result.value);
  });
}

router.get('/inventory/df', ...read, slowRoute(dfCache));
router.get('/networks', ...read, slowRoute(networksCache));

router.get(
  '/topology-meta',
  ...read,
  handler(async (req, res) => {
    const snapshot = usableSnapshot(req.odwHost);
    const containers = snapshot ? snapshot.containers : await hostDriver.listContainers(req.odwHost);
    res.json(await hostDriver.getTopologyMeta(req.odwHost, containers));
  })
);

router.get(
  '/topology',
  ...read,
  handler(async (req, res) => {
    res.json(await hostDriver.getTopology(req.odwHost, metricsCollector.getSnapshot(req.odwHost.id)));
  })
);

// Both functions return a Map; it goes out as a plain object keyed the same way.
router.get(
  '/images',
  ...read,
  handler(async (req, res) => {
    const ids = parseIds(req, res, CONTAINER_ID_RE, 'container');
    if (!ids) return;
    res.json(Object.fromEntries(await hostDriver.getContainerImages(req.odwHost, ids)));
  })
);

router.get(
  '/repo-digests',
  ...read,
  handler(async (req, res) => {
    const ids = parseIds(req, res, IMAGE_ID_RE, 'image');
    if (!ids) return;
    res.json(Object.fromEntries(await hostDriver.getImageRepoDigests(req.odwHost, ids)));
  })
);

// Masked unless the token is admin, the way the UI masks for a viewer.
router.get(
  '/containers/:id/inspect',
  ...read,
  requireContainerId,
  handler(async (req, res) => {
    const inspect = await hostDriver.getContainerInspect(req.odwHost, req.params.id);
    res.json(req.apiToken.scope === 'admin' ? inspect : docker.maskInspectForViewer(inspect));
  })
);

router.get(
  '/containers/:id/status',
  ...read,
  requireContainerId,
  handler(async (req, res) => {
    res.json(await hostDriver.getContainerStatus(req.odwHost, req.params.id));
  })
);

router.get(
  '/containers/:id/restart-policy',
  ...read,
  requireContainerId,
  handler(async (req, res) => {
    res.json(await hostDriver.getRestartPolicy(req.odwHost, req.params.id));
  })
);

// Admin like the UI's own top route: a process command line is where passwords and tokens end up.
router.get('/containers/:id/top', requireApiToken('admin'), requireServedHost, requireContainerId, async (req, res) => {
  try {
    res.json(await hostDriver.getContainerTop(req.odwHost, req.params.id));
  } catch (err) {
    if (/is not running/i.test(err.stderr || err.message)) return res.status(409).json({ error: 'container is not running' });
    dockerError(res, err);
  }
});

const logs = [requireApiToken('logs'), requireServedHost];

// Live `docker logs -f`: raw text lines held open, blank lines are heartbeats. Wire format: server.md#agent-api.
router.get('/containers/:id/logs', ...logs, requireContainerId, (req, res) => {
  serveLogs('stream', req, res, { tail: tailParam(req.query.tail, 200) });
});

router.get('/containers/:id/logs/download', ...logs, requireContainerId, (req, res) => {
  serveLogs('download', req, res, { tail: tailParam(req.query.tail, 5000) });
});

router.get(
  '/containers/:id/logs/history',
  ...logs,
  requireContainerId,
  handler(async (req, res) => {
    const parsed = logQueries.parseHistoryQuery(req.query);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    res.json(await logQueries.readHistory(req.odwHost, req.params.id, parsed));
  })
);

// One container's scan, the remote form of docker.searchLogs. The budget is relative, not an epoch
// deadline: the central's clock is not this one's. The query is never logged.
router.get(
  '/containers/:id/logs/search',
  ...logs,
  requireContainerId,
  handler(async (req, res) => {
    const { q, since } = req.query;
    if (typeof q !== 'string' || !q.trim()) return res.status(400).json({ error: 'q is required' });
    if (q.length > 200) return res.status(400).json({ error: 'q must be at most 200 characters' });
    if (typeof since !== 'string' || !SINCE_ISO_RE.test(since))
      return res.status(400).json({ error: 'since must be an ISO UTC timestamp' });
    const limit = intParam(req.query.limit, 500, 2000) || 500;
    const budget = Math.max(1, intParam(req.query.budgetMs, MAX_SEARCH_BUDGET_MS, MAX_SEARCH_BUDGET_MS));
    logger.info('logs.search', { host: req.odwHost.id, container: req.params.id, token: req.apiToken.name });
    res.json(await hostDriver.searchLogs(req.odwHost, req.params.id, { since, query: q.trim(), limit, deadline: Date.now() + budget }));
  })
);

// Compose-wide search, the same answer as the dashboard's route. A direct client's form; a central
// asks container by container (above) because its own route already does the project fan-out.
router.get(
  '/compose/:project/logs/search',
  ...logs,
  handler(async (req, res) => {
    const host = req.odwHost;
    const { project } = req.params;
    const parsed = logQueries.parseSearchQuery(req.query);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    if (!logQueries.startSearch())
      return res.status(429).json({ error: 'Another log search is still running - try again in a few seconds' });
    try {
      const snapshot = usableSnapshot(host);
      const containers = snapshot ? snapshot.containers : await hostDriver.listContainers(host);
      const group = containers.filter((c) => c.composeProject === project);
      if (!group.length) return res.status(404).json({ error: 'no such compose project on this host' });
      logger.info('logs.search', {
        host: host.id,
        project,
        containers: group.length,
        sinceMinutes: parsed.sinceMinutes,
        token: req.apiToken.name,
      });
      const found = await logQueries.searchGroup(host, group, parsed);
      res.json({ project, query: parsed.query, sinceMinutes: parsed.sinceMinutes, ...found });
    } finally {
      logQueries.endSearch();
    }
  })
);

// The audit username: the token's name, plus the header's actor when it is well formed. A bad header
// is dropped silently (and never logged): it must not be able to refuse an action or forge a line.
function auditUsername(req) {
  const actor = req.get('x-odw-actor');
  return typeof actor === 'string' && ACTOR_RE.test(actor) ? `${req.apiToken.name} (via ${actor})` : req.apiToken.name;
}

const actions = [requireApiToken('admin'), requireServedHost];

// The same handlers as the UI routes (their audit rows and crash suppression), under the token's identity.
router.post('/containers/:id/:action', ...actions, requireContainerId, requireContainerAction, (req, res) =>
  handleContainerAction(req, res, { username: auditUsername(req), actor: null })
);

function requireProjectName(req, res, next) {
  if (!composeScripts.PROJECT_RE.test(req.params.project)) return res.status(400).json({ error: 'invalid compose project name' });
  next();
}

router.post('/compose/:project/:action', ...actions, requireProjectName, requireContainerAction, (req, res) =>
  handleComposeGroup(req, res, { username: auditUsername(req) })
);

router.get('/compose/:project/script/status', ...actions, requireProjectName, (req, res) => {
  res.json({ run: composeScripts.getRun(req.odwHost.id, req.params.project) });
});

// `since` is unix ms; garbage is a 400 rather than a silent full replay.
router.get('/events', requireApiToken('read'), requireServedHost, (req, res) => {
  const raw = req.query.since;
  if (raw !== undefined && !/^\d{1,16}$/.test(raw)) return res.status(400).json({ error: 'since must be unix milliseconds' });
  serveEvents(req, res, raw === undefined ? null : Number(raw));
});

module.exports = router;
module.exports.MAX_IDS = MAX_IDS;
module.exports.SLOW_WAIT_MS = SLOW_WAIT_MS;
