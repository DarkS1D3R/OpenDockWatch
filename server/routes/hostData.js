const express = require('express');
const { loadHosts } = require('../hosts');
const { requireAdmin } = require('../auth');
const { maskInspectForViewer } = require('../docker');
const hostDriver = require('../hostDriver');
const agentClient = require('../agentClient');
const db = require('../db');
const { computeContainerUptime, computeHostUptime } = require('../uptime');
const { HISTORY_RANGES } = require('../historyRanges');
const metricsCollector = require('../metricsCollector');
const logger = require('../logger');
const { hostDisplayName, hostOverview, buildHostSpark, sparkWindowStart, SPARK_BUCKET_MS } = require('../overview');
const imageUpdates = require('../imageUpdates');
const inventory = require('../inventory');
const { requireHost, requireContainerId, intParam, dockerError } = require('./middleware');
const { containersFor, statsFor, hostHistoryFor, recentContainerMetricsFor, topologyFor, dashboardExtrasFor } = require('./dashboardData');

const router = express.Router();

// Caps ?backfill on /dashboard - one indexed LIMIT query per running container, sqlite only.
const MAX_SPARK_BACKFILL = 60;

// What the UI needs to cap itself on an agent host: its type and the facts (version, token scope) the central last read.
function agentFields(h) {
  return h.type === 'agent' ? { type: 'agent', agent: agentClient.getFacts(h.id) } : { type: 'docker' };
}

// The collector already establishes reachability and hostname for every host every POLL_MS -
// probing again per request meant a CLI spawn (and up to a 20s SSH timeout) per browser poll for
// an answer already sitting in memory. Live probes are kept only before a host's first poll lands.
router.get('/hosts', async (req, res) => {
  const hosts = loadHosts();
  const results = await Promise.all(
    hosts.map(async (h) => {
      const snapshot = metricsCollector.getSnapshot(h.id);
      if (snapshot && snapshot.ts) {
        return { id: h.id, name: hostDisplayName(h, snapshot), reachable: snapshot.reachable, ...agentFields(h) };
      }
      const reachable = await hostDriver.checkHost(h);
      let name = h.name;
      // Local (non-SSH) hosts don't need a manually configured name - fall back to the
      // machine's real hostname from `docker info` so hosts.json can omit it entirely.
      if (!name && !h.dockerHost && reachable) {
        try {
          name = (await hostDriver.getHostInfo(h)).hostname;
        } catch {
          /* best-effort */
        }
      }
      return { id: h.id, name: name || h.id, reachable, ...agentFields(h) };
    })
  );
  res.json(results);
});

const overviewSparkCache = new Map(); // hostId -> { windowStart, spark }

// One sqlite read per host per minute, shared by every viewer; pruned to the configured hosts.
function overviewSparkFor(host, now) {
  const windowStart = sparkWindowStart(now);
  const cached = overviewSparkCache.get(host.id);
  if (cached && cached.windowStart === windowStart) return cached.spark;
  const rows = db.getHostMetricsHistory(host.id, windowStart, SPARK_BUCKET_MS);
  const spark = buildHostSpark(rows, now);
  overviewSparkCache.set(host.id, { windowStart, spark });
  return spark;
}

// The all-hosts overview: one row per configured host, memory and sqlite only - unlike /hosts above,
// it never probes a host the collector has not polled yet; that row just reads 'pending'.
router.get('/overview', (req, res) => {
  const hosts = loadHosts();
  const now = Date.now();
  const ids = new Set(hosts.map((h) => h.id));
  for (const id of overviewSparkCache.keys()) if (!ids.has(id)) overviewSparkCache.delete(id);
  res.json(
    hosts.map((host) => {
      const snapshot = metricsCollector.getSnapshot(host.id);
      const up = !!(snapshot && snapshot.ts && snapshot.reachable !== false);
      return hostOverview({
        host,
        snapshot,
        spark: up ? overviewSparkFor(host, now) : null,
        openAlerts: db.countOpenAlerts(host.id),
        lastReachability: db.getLastHostReachability(host.id),
        imageUpdates: imageUpdates.countOutdated(host.id),
        agentFacts: host.type === 'agent' ? agentClient.getFacts(host.id) : null,
      });
    })
  );
});

// Starts a check of every container's image on this host against its registry and answers at once:
// with many images, or a slow registry, it can outlast the request timeout. Results land on the
// containers' imageUpdate field, which the dashboard poll already carries. Admin-only: it reaches out.
router.post('/hosts/:hostId/image-updates/check', requireAdmin, requireHost, (req, res) => {
  const already = imageUpdates.isChecking(req.odwHost.id);
  imageUpdates.checkHost(req.odwHost, { force: true });
  logger.info('image_updates.check_requested', { user: req.session.username, host: req.odwHost.id, already });
  res.status(202).json({ started: true });
});

router.get('/hosts/:hostId/dashboard', requireHost, async (req, res) => {
  const host = req.odwHost;
  try {
    const [containers, stats] = await Promise.all([containersFor(host), statsFor(host)]);
    const snapshot = metricsCollector.getSnapshot(host.id);
    const extras = dashboardExtrasFor(host, snapshot && snapshot.statsTs);
    const body = { containers, stats, metricsHistory: extras.metricsHistory, alerts: extras.alerts };
    // Only the first poll after a host is picked asks: it seeds the List view's sparklines.
    const backfill = intParam(req.query.backfill, 0, MAX_SPARK_BACKFILL);
    if (backfill > 0) body.containerMetricsRecent = recentContainerMetricsFor(host, containers, snapshot && snapshot.statsTs, backfill);
    res.json(body);
  } catch (err) {
    dockerError(res, err);
  }
});

router.get('/hosts/:hostId/containers', requireHost, async (req, res) => {
  try {
    res.json(await containersFor(req.odwHost, { fresh: req.query.fresh === '1' }));
  } catch (err) {
    dockerError(res, err);
  }
});

// The viewer role means "can't change anything", not "can read every secret on every host" - and
// Config.Env is where DB passwords and API keys live. Viewers get env names without values and no
// healthcheck command (maskInspectForViewer), flagged so the UI can say why rather than look blank.
router.get('/hosts/:hostId/containers/:id/inspect', requireHost, requireContainerId, async (req, res) => {
  const host = req.odwHost;
  try {
    const inspect = await hostDriver.getContainerInspect(host, req.params.id);
    if (req.session.role === 'admin') return res.json(inspect);
    res.json(maskInspectForViewer(inspect));
  } catch (err) {
    dockerError(res, err);
  }
});

// Admin-only like /audit, and for the same reason env is masked for a viewer: a command line is
// where --password=... and tokens end up. Read-only does not mean "may read every secret".
router.get('/hosts/:hostId/containers/:id/top', requireAdmin, requireHost, requireContainerId, async (req, res) => {
  try {
    res.json(await hostDriver.getContainerTop(req.odwHost, req.params.id));
  } catch (err) {
    // docker's own refusal for a stopped container is a state, not a gateway failure.
    if (/is not running/i.test(err.stderr || err.message)) return res.status(409).json({ error: 'container is not running' });
    dockerError(res, err);
  }
});

// Served from the collector's snapshot like /containers and /stats - hit on every host switch by
// every viewer, and its container counts are recomputed from the poll's `docker ps`.
router.get('/hosts/:hostId/info', requireHost, async (req, res) => {
  const host = req.odwHost;
  const snapshot = metricsCollector.getSnapshot(req.params.hostId);
  if (snapshot && snapshot.reachable && snapshot.hostInfo) return res.json(snapshot.hostInfo);
  try {
    res.json(await hostDriver.getHostInfo(host));
  } catch (err) {
    dockerError(res, err);
  }
});

router.get('/hosts/:hostId/stats', requireHost, async (req, res) => {
  try {
    res.json(await statsFor(req.odwHost));
  } catch (err) {
    dockerError(res, err);
  }
});

router.get('/hosts/:hostId/topology', requireHost, async (req, res) => {
  try {
    res.json(await topologyFor(req.odwHost));
  } catch (err) {
    dockerError(res, err);
  }
});

router.get('/hosts/:hostId/disk-usage', requireHost, async (req, res) => {
  const host = req.odwHost;
  const snapshot = metricsCollector.getSnapshot(req.params.hostId);
  // `{rows, error}` rather than a bare array, so a host where `docker system df` can't complete
  // says so instead of returning `[]` - indistinguishable from "nothing on disk" to the client,
  // which then rendered no panel at all. Last known rows are still served alongside the error.
  if (snapshot && (snapshot.diskUsage || snapshot.diskUsageError)) {
    return res.json({ rows: snapshot.diskUsage || [], error: snapshot.diskUsageError || null });
  }
  try {
    res.json({ rows: await hostDriver.getDiskUsage(host), error: null });
  } catch (err) {
    dockerError(res, err);
  }
});

// Separate from the route above (and not part of the regular disk-usage poll/snapshot) since -v
// is extra work to walk every image's shared/unique layer sizes - only fetched on demand, when
// the Images disclosure in the Disk tile is actually opened.
router.get('/hosts/:hostId/disk-usage/images', requireHost, async (req, res) => {
  const host = req.odwHost;
  try {
    res.json(await hostDriver.getDiskUsageImages(host));
  } catch (err) {
    dockerError(res, err);
  }
});

// The Resources tab. Answers from memory at once and refreshes in the background - `system df -v`
// can outlast REQUEST_TIMEOUT_MS on a slow host - so the client polls while `refreshing` is true.
router.get('/hosts/:hostId/inventory', requireHost, (req, res) => {
  const snapshot = metricsCollector.getSnapshot(req.params.hostId);
  const known = snapshot && snapshot.ts && snapshot.reachable && Array.isArray(snapshot.containers);
  res.json(inventory.getInventory(req.odwHost, { force: req.query.refresh === '1', containers: known ? snapshot.containers : null }));
});

// `until` (epoch ms, exclusive) pans the window back in time; missing, invalid or in the future
// means the window ends now, exactly as before the charts could pan.
router.get('/hosts/:hostId/metrics/history', requireHost, (req, res) => {
  const { containerId } = req.query;
  const now = Date.now();
  const until = intParam(req.query.until, null);
  const untilMs = until !== null && until > 0 && until < now ? until : null;
  if (!containerId) return res.json(hostHistoryFor(req.params.hostId, req.query.range, untilMs));
  const range = HISTORY_RANGES[req.query.range] || HISTORY_RANGES['1h'];
  const end = untilMs === null ? now : untilMs;
  res.json(
    db.getContainerMetricsHistory(
      req.params.hostId,
      containerId,
      end - range.sinceMs,
      range.bucketMs,
      untilMs === null ? undefined : untilMs
    )
  );
});

const UPTIME_DAYS_DEFAULT = 30;
const UPTIME_DAYS_MAX = 90;

// Reconstructed from history already retained for events and host_reachability - no new sampling,
// no docker call, so no try/catch. See server/uptime.js and docs/architecture/server.md.
router.get('/hosts/:hostId/uptime', requireHost, (req, res) => {
  const hostId = req.params.hostId;
  const days = intParam(req.query.days, UPTIME_DAYS_DEFAULT, UPTIME_DAYS_MAX) || UPTIME_DAYS_DEFAULT;
  const until = Date.now();
  const since = until - days * 86_400_000;

  const snapshot = metricsCollector.getSnapshot(hostId);
  const host = computeHostUptime({
    transitions: db.getHostReachabilityTransitions(hostId, since),
    since,
    until,
    seedReachable: db.getHostReachabilitySeed(hostId, since),
    liveReachable: snapshot ? snapshot.reachable : null,
  });

  // Union of what's live right now and whatever had a lifecycle event in the window - a container
  // that crashed badly enough to get replaced under a new id is exactly the one worth surfacing,
  // and it would otherwise silently drop out the moment it stops existing.
  const liveById = new Map(((snapshot && snapshot.containers) || []).map((c) => [c.id, c]));
  const containerIds = new Map(liveById);
  for (const row of db.getContainersWithLifecycleEvents(hostId, since)) {
    if (!containerIds.has(row.containerId)) containerIds.set(row.containerId, { id: row.containerId, name: row.containerName });
  }

  const restartCounts = db.getRestartCountsByContainer(hostId, since);
  const containers = [...containerIds.values()].map((c) => {
    const live = liveById.get(c.id);
    const uptime = computeContainerUptime({
      events: db.getContainerLifecycleEvents(hostId, c.id, since),
      since,
      until,
      seedAction: db.getContainerLifecycleSeed(hostId, c.id, since),
      liveState: live ? { running: live.state === 'running', health: live.health } : null,
    });
    return {
      id: c.id,
      name: c.name,
      composeProject: live ? live.composeProject : null,
      removed: !live,
      restartCount: restartCounts.get(c.id) || 0,
      ...uptime,
    };
  });

  res.json({ days, since, until, host, containers });
});

module.exports = router;
