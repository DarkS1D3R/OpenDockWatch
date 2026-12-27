const express = require('express');
const { requireAdmin } = require('../auth');
const { CONTAINER_ACTION_TIMEOUT_MS, MAX_QUEUE_WAIT_MS } = require('../docker');
const hostDriver = require('../hostDriver');
// The module object, not a destructured reference, for the calls the compose-group route and
// performContainerAction make - test/index.test.js mocks them afterwards. See docs/architecture/server.md.
const docker = require('../docker');
const db = require('../db');
const logger = require('../logger');
const metricsCollector = require('../metricsCollector');
const { orderGroupLevels, mapLimit } = require('../composeGroup');
const logQueries = require('../logQueries');
const composeScripts = require('../composeScripts');
const agentCompose = require('../agentCompose');
const agentClient = require('../agentClient');
const hosts = require('../hosts');
const path = require('path');
const {
  REQUEST_TIMEOUT_MS,
  tailParam,
  requireHost,
  requireContainerId,
  requireContainerAction,
  armResponseTimeout,
  dockerError,
} = require('./middleware');

const router = express.Router();

const SSE_HEARTBEAT_MS = 30_000;

// Live count of held `docker logs -f` children, each also holding one of the browser's ~6
// per-origin connections. Running out of either is the app's main self-inflicted hang.
let openLogStreams = 0;

// Shared by the single and compose-group routes so a group action writes the same audit_log row
// and log-line pair - alerts.js's manual-stop suppression reads audit_log by ts. Never throws: a
// failed action is a reportable {ok: false}, not an exception. See docs/architecture/server.md.
async function performContainerAction(host, containerId, action, { username, containerName, actor }) {
  const logFields = { user: username, host: host.id, container: containerName || containerId };
  const startedAt = Date.now();

  // Written before containerAction runs, not after it resolves - the daemon can emit the
  // die/start event before this CLI call returns (a slow-to-stop container). alerts.js's
  // manual-stop suppression looks this row up by ts, so it must already exist or a fast event races it.
  const auditId = db.insertAuditLog({
    ts: Date.now(),
    username: username || null,
    hostId: host.id,
    containerId,
    containerName: containerName || null,
    action,
    result: 'pending',
    error: null,
  });

  // Paired with the completion line below rather than logging only on success: `docker stop` can
  // sit through its full 10s SIGTERM grace (longer against a wedged daemon), and until it returned
  // a pressed button left nothing in the log at all - only a 'pending' audit row.
  logger.info(`container.${action}.requested`, logFields);

  try {
    // Through hostDriver's module object, so tests can stub docker.containerAction and a later
    // phase can route agent hosts elsewhere. See docs/architecture/server.md#host-driver.
    await hostDriver.containerAction(host, containerId, action, { actor });
    db.updateAuditLogResult(auditId, 'ok', null);
    logger.info(`container.${action}`, { ...logFields, tookMs: Date.now() - startedAt });
    return { ok: true };
  } catch (err) {
    const detail = err.stderr || err.message;
    db.updateAuditLogResult(auditId, 'error', detail);
    logger.error(`container.${action}`, { ...logFields, tookMs: Date.now() - startedAt, error: detail });
    return { ok: false, error: detail };
  }
}

// Shared by the UI route and the agent API's: the caller supplies the audit username and the central actor.
async function handleContainerAction(req, res, { username, actor }) {
  const host = req.odwHost;
  const snapshot = metricsCollector.getSnapshot(host.id);
  const container = (snapshot?.containers || []).find((c) => c.id === req.params.id);
  const result = await performContainerAction(host, req.params.id, req.params.action, {
    username,
    actor,
    containerName: container ? container.name : null,
  });
  if (result.ok) return res.json({ ok: true });
  dockerError(res, { stderr: result.error });
}

router.post('/hosts/:hostId/containers/:id/:action', requireAdmin, requireHost, requireContainerId, requireContainerAction, (req, res) =>
  handleContainerAction(req, res, { username: req.session.username, actor: req.session.username })
);

// Group actions are batch start/stop/restart, not real `docker compose up`/`down` - the compose
// YAML is never available here, so a group is identified by its compose project label alone.
// See docs/architecture/server.md.

// Caps how many containers within one level run at once - leaves most of docker.js's
// MAX_CONCURRENT slots free for other hosts' polls and other viewers' requests. See mapLimit
// in composeGroup.js and docs/architecture/server.md.
const COMPOSE_LEVEL_CONCURRENCY = 4;

// Longest script failure detail kept on an audit row; the full (capped) output stays on the run.
const SCRIPT_AUDIT_DETAIL_MAX = 2000;

// Runs a compose project's start/stop script in the background. One pending audit_log row per
// container, written before the script starts, so alerts.js's manual-stop suppression covers it
// exactly as it covers a batch action. See docs/architecture/server.md#compose-scripts.
function startComposeScript(host, project, action, scriptPath, groupContainers, username) {
  const startedAt = Date.now();
  const auditIds = groupContainers.map((c) =>
    db.insertAuditLog({
      ts: startedAt,
      username: username || null,
      hostId: host.id,
      containerId: c.id,
      containerName: c.name,
      action,
      result: 'pending',
      error: null,
    })
  );
  const logFields = { user: username, host: host.id, project, script: path.basename(scriptPath) };
  logger.info(`compose_script.${action}.requested`, logFields);

  return composeScripts.runScript({
    host,
    project,
    action,
    scriptPath,
    onDone: (run) => {
      const ok = composeScripts.runSucceeded(run);
      const outcome = {
        ...logFields,
        tookMs: run.finishedAt - startedAt,
        exitCode: run.exitCode,
        signal: run.signal,
        timedOut: run.timedOut,
      };
      let detail = null;
      if (!ok) {
        const reason = run.error || (run.timedOut ? 'timed out' : `exit ${run.exitCode ?? run.signal}`);
        detail = `script ${reason}: ${run.output.trim()}`.slice(-SCRIPT_AUDIT_DETAIL_MAX);
      }
      for (const id of auditIds) db.updateAuditLogResult(id, ok ? 'ok' : 'error', detail);
      if (ok) logger.info(`compose_script.${action}`, outcome);
      else logger.error(`compose_script.${action}`, { ...outcome, error: run.error });
    },
  });
}

// Shared by the UI route and the agent API's. On an agent host the whole group is forwarded in one call.
async function handleComposeGroup(req, res, { username }) {
  const host = req.odwHost;
  const { project } = req.params;
  const action = req.params.action;

  let containers;
  try {
    containers = await hostDriver.listContainers(host);
  } catch (err) {
    return dockerError(res, err);
  }
  const groupContainers = containers.filter((c) => c.composeProject === project);
  if (!groupContainers.length) return res.status(404).json({ error: 'no such compose project on this host' });

  if (hosts.isAgentHost(host)) return forwardToAgent(req, res, { host, project, action, groupContainers, username });

  const scriptPath = await composeScripts.resolveScript(composeScripts.scriptsDir(), host, project, action);
  // After the last await before the start, or two quick requests both pass it and run the script twice.
  if (composeScripts.isRunning(host.id, project)) {
    return res.status(409).json({ error: `a script is still running for ${project}` });
  }
  if (scriptPath) {
    const run = startComposeScript(host, project, action, scriptPath, groupContainers, username);
    return res.status(202).json({ project, action, script: composeScripts.publicRun(run) });
  }

  // Ordering is a nicety on top of a correct-either-way action, not a precondition for it - a
  // depends_on label that fails to parse (or the docker call behind it failing outright) falls
  // back to one unordered level rather than failing the whole group action.
  let edges = [];
  try {
    const meta = await hostDriver.getTopologyMeta(host, containers);
    edges = docker.dependsOnEdges(containers, meta.dependsOnRaw);
  } catch (err) {
    logger.warn('compose_group.order.failed', { host: host.id, project, error: err.message });
  }

  const byId = new Map(groupContainers.map((c) => [c.id, c]));
  const levels = orderGroupLevels(
    groupContainers.map((c) => c.id),
    edges,
    action
  );

  // Levels run sequentially and each level now runs in batches of COMPOSE_LEVEL_CONCURRENCY (below),
  // so this route is exempt from the blanket REQUEST_TIMEOUT_MS (COMPOSE_GROUP_PATH_RE) and sizes
  // its own instead, worst-case batch count times a batch's worst-case time.
  const totalBatches = levels.reduce((sum, level) => sum + Math.ceil(level.length / COMPOSE_LEVEL_CONCURRENCY), 0);
  const timeoutMs = Math.max(REQUEST_TIMEOUT_MS, totalBatches * (CONTAINER_ACTION_TIMEOUT_MS + MAX_QUEUE_WAIT_MS));
  armResponseTimeout(req, res, timeoutMs);

  const results = [];
  for (const level of levels) {
    const settled = await mapLimit(level, COMPOSE_LEVEL_CONCURRENCY, async (id) => {
      const c = byId.get(id);
      const outcome = await performContainerAction(host, id, action, { username, containerName: c.name });
      return { containerId: id, containerName: c.name, ...outcome };
    });
    results.push(...settled);
  }

  res.json({ project, action, results });
}

// A route-level branch, not a hostDriver function: the audit rows, script runs and ordering live in
// this layer, so a driver form would have to reach back up into it. See server.md#actions-through-an-agent.
async function forwardToAgent(req, res, { host, project, action, groupContainers, username }) {
  armResponseTimeout(req, res, agentClient.composeTimeoutMs(groupContainers.length) + 5_000);
  try {
    const { status, body } = await agentCompose.forwardGroupAction({ host, project, action, groupContainers, username });
    res.status(status).json(body);
  } catch (err) {
    // The agent's own refusals (a script already running, an unknown project) keep their status.
    const status = err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403 ? err.status : 502;
    res.status(status).json({ error: err.stderr || err.message });
  }
}

router.post('/hosts/:hostId/compose/:project/:action', requireAdmin, requireHost, requireContainerAction, (req, res) =>
  handleComposeGroup(req, res, { username: req.session.username })
);

// The last script run for a project, polled by the UI after a 202. Memory only. Admin only: script
// output can carry anything the script prints.
router.get('/hosts/:hostId/compose/:project/script/status', requireAdmin, requireHost, async (req, res) => {
  if (!hosts.isAgentHost(req.odwHost)) return res.json({ run: composeScripts.getRun(req.odwHost.id, req.params.project) });
  try {
    res.json({ run: await agentClient.composeScriptStatus(req.odwHost, req.params.project) });
  } catch (err) {
    dockerError(res, err);
  }
});

router.get('/hosts/:hostId/containers/:id/logs', requireHost, requireContainerId, (req, res) => {
  const host = req.odwHost;

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();

  const tail = tailParam(req.query.tail, 200);
  const child = hostDriver.streamLogs(host, req.params.id, { tail });
  // Each of these is a `docker logs -f` child on the host *and* a held browser connection, and
  // the pair is the app's main way of running out of either. closedBy says which side ended it:
  // 'client' is a normal pane close or tab suspend, 'child' is docker exiting under us.
  const openedAt = Date.now();
  openLogStreams += 1;
  logger.info('logs.stream.open', { host: host.id, container: req.params.id, tail, user: req.session.username, open: openLogStreams });
  // Decremented here rather than in cleanup() so it can't be missed by a future early return -
  // cleanup is the single place that calls this, and it self-guards against running twice.
  const logClose = (closedBy) => {
    openLogStreams = Math.max(0, openLogStreams - 1);
    logger.info('logs.stream.close', {
      host: host.id,
      container: req.params.id,
      closedBy,
      heldSec: Math.round((Date.now() - openedAt) / 1000),
      open: openLogStreams,
    });
  };

  // Buffer partial lines per-stream (stdout/stderr arrive as independent byte
  // streams) so a line split across chunk boundaries isn't emitted as two SSE
  // events, which breaks timestamps and the frontend's level detection.
  const makeSender = () => {
    let buffer = '';
    return (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (line.length) res.write(`data: ${line}\n\n`);
      }
    };
  };

  child.stdout.on('data', makeSender());
  child.stderr.on('data', makeSender());

  // Behind nginx or any proxy with an idle timeout, a quiet log stream gets cut -
  // a periodic comment line keeps the connection alive.
  const heartbeat = setInterval(() => res.write(': ping\n\n'), SSE_HEARTBEAT_MS);

  // Either side can end this first: client disconnect, or `docker logs -f` itself exiting (a
  // removed container, a restarted daemon) - without ending the response on the latter, the
  // heartbeat kept it looking alive forever. Ending it lets EventSource's reconnect take over.
  let closed = false;
  const cleanup = (closedBy) => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    child.kill();
    res.end();
    logClose(closedBy);
  };

  child.on('error', (err) => {
    // Only the browser pane used to see this - a stream that never starts left nothing server-side.
    logger.error('logs.stream.failed', { host: host.id, container: req.params.id, error: err.message });
    res.write(`data: [opendockwatch] failed to stream logs: ${err.message}\n\n`);
    cleanup('error');
  });
  // Both wrapped rather than passed directly: 'close' hands its listener an exit code, which would
  // otherwise land in cleanup's closedBy.
  child.on('close', () => cleanup('child'));
  req.on('close', () => cleanup('client'));
});

// A page of lines older than `before` or newer than `after` (a timestamp the viewer holds), so
// "All" can page both ways through a sliding window. `more` is false once a page comes back short.
router.get('/hosts/:hostId/containers/:id/logs/history', requireHost, requireContainerId, async (req, res) => {
  const parsed = logQueries.parseHistoryQuery(req.query);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  try {
    res.json(await logQueries.readHistory(req.odwHost, req.params.id, parsed));
  } catch (err) {
    dockerError(res, err);
  }
});

// Compose-wide log search: one `docker logs --since` scan per container, a few at a time under one
// deadline inside REQUEST_TIMEOUT_MS, slow containers flagged as timed out. See docs/architecture/server.md.
router.get('/hosts/:hostId/compose/:project/logs/search', requireHost, async (req, res) => {
  const host = req.odwHost;
  const { project } = req.params;
  const parsed = logQueries.parseSearchQuery(req.query);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  if (!logQueries.startSearch()) {
    return res.status(429).json({ error: 'Another log search is still running - try again in a few seconds' });
  }

  try {
    // The collector's list when it has one (it is `ps -a` too, so stopped containers are in it);
    // a live call only before the first poll, or while the host is down and the call will say why.
    const snapshot = metricsCollector.getSnapshot(host.id);
    let containers = snapshot && snapshot.statsTs ? snapshot.containers : null;
    if (!containers) {
      try {
        containers = await hostDriver.listContainers(host);
      } catch (err) {
        return dockerError(res, err);
      }
    }
    const group = containers.filter((c) => c.composeProject === project);
    if (!group.length) return res.status(404).json({ error: 'no such compose project on this host' });

    // Same audit reasoning as logs.download: this reads log content across a whole project. The query
    // itself stays out - it is often a request id or an email address pulled from the logs.
    logger.info('logs.search', {
      host: host.id,
      project,
      containers: group.length,
      sinceMinutes: parsed.sinceMinutes,
      user: req.session.username,
    });
    const found = await logQueries.searchGroup(host, group, parsed);
    res.json({ project, query: parsed.query, sinceMinutes: parsed.sinceMinutes, ...found });
  } finally {
    logQueries.endSearch();
  }
});

router.get('/hosts/:hostId/containers/:id/logs/download', requireHost, requireContainerId, (req, res) => {
  const host = req.odwHost;

  const tail = tailParam(req.query.tail, 5000);
  // Container logs routinely carry secrets and customer data, so who exported them and when is
  // audit material, not just diagnostics - the same reason container.start/stop is logged.
  logger.info('logs.download', { host: host.id, container: req.params.id, tail, user: req.session.username });
  const child = hostDriver.downloadLogs(host, req.params.id, { tail });

  const safeName = (s) => s.replace(/[^a-zA-Z0-9_.-]/g, '_');
  res.set({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Disposition': `attachment; filename="${safeName(req.params.hostId)}-${safeName(req.params.id)}-logs.txt"`,
  });

  // Two independent stdio streams feeding one response - don't let either one's
  // end() race the other; end the response once, when the process itself closes.
  child.stdout.pipe(res, { end: false });
  child.stderr.pipe(res, { end: false });
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    res.end();
  };
  child.on('close', finish);
  child.on('error', (err) => {
    if (!res.headersSent) res.status(502);
    res.write(`[opendockwatch] failed to fetch logs: ${err.message}\n`);
    finish();
  });

  req.on('close', () => child.kill());
});

module.exports = { router, getOpenLogStreams: () => openLogStreams, handleContainerAction, handleComposeGroup };
