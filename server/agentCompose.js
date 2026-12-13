const db = require('./db');
const logger = require('./logger');
const agentClient = require('./agentClient');
const hosts = require('./hosts');

// A compose-group action on an agent host: one forwarded call, central audit rows kept in step.
// Why the whole group goes at once, and how rows resolve: docs/architecture/server.md#actions-through-an-agent.
const POLL_MS = 2_000;
const MAX_WATCH_MS = 30 * 60_000;
const MAX_POLL_FAILURES = 3;
const DETAIL_MAX = 2000;

const timing = { pollMs: POLL_MS, maxWatchMs: MAX_WATCH_MS };

function insertPending(host, groupContainers, action, username) {
  const ts = Date.now();
  return new Map(
    groupContainers.map((c) => [
      c.id,
      db.insertAuditLog({
        ts,
        username: username || null,
        hostId: host.id,
        containerId: c.id,
        containerName: c.name,
        action,
        result: 'pending',
        error: null,
      }),
    ])
  );
}

function resolveAll(auditIds, ok, detail) {
  for (const id of auditIds.values()) db.updateAuditLogResult(id, ok ? 'ok' : 'error', ok ? null : String(detail).slice(-DETAIL_MAX));
}

// Polls the agent's script run until it ends, then resolves the pending rows. Never throws.
function watchScript(host, project, action, auditIds, startedAt, logFields) {
  const deadline = Date.now() + timing.maxWatchMs;
  let failures = 0;
  const giveUp = (why) => {
    resolveAll(auditIds, false, why);
    logger.error(`compose_group.${action}`, { ...logFields, tookMs: Date.now() - startedAt, error: why });
  };
  const tick = async () => {
    // The captured host may be gone or re-pointed; polling it would recreate or replace a live client state.
    const current = hosts.getHost(host.id);
    if (!current || current.agentUrl !== host.agentUrl) {
      return giveUp('host was removed or changed while its script ran');
    }
    try {
      const run = await agentClient.composeScriptStatus(current, project);
      failures = 0;
      if (run && !run.running) {
        const ok = !run.error && !run.timedOut && run.exitCode === 0;
        const reason = run.error || (run.timedOut ? 'timed out' : `exit ${run.exitCode ?? run.signal}`);
        if (ok) {
          resolveAll(auditIds, true);
          logger.info(`compose_group.${action}`, { ...logFields, tookMs: Date.now() - startedAt, script: true });
        } else {
          giveUp(`script ${reason}: ${String(run.output || '').trim()}`);
        }
        return;
      }
    } catch (err) {
      failures += 1;
      if (failures >= MAX_POLL_FAILURES) return giveUp(`lost contact with the agent while its script ran: ${err.message}`);
    }
    if (Date.now() >= deadline) return giveUp('the agent script did not report an end in time');
    setTimeout(tick, timing.pollMs).unref();
  };
  setTimeout(tick, timing.pollMs).unref();
}

// Resolves { status, body } to relay (200 batch results, 202 script run); throws with the agent's status.
async function forwardGroupAction({ host, project, action, groupContainers, username }) {
  const startedAt = Date.now();
  const auditIds = insertPending(host, groupContainers, action, username);
  const logFields = { user: username, host: host.id, project };
  logger.info(`compose_group.${action}.requested`, logFields);
  let res;
  try {
    res = await agentClient.composeGroupAction(host, project, action, { actor: username, containerCount: groupContainers.length });
  } catch (err) {
    const detail = err.stderr || err.message;
    resolveAll(auditIds, false, detail);
    logger.error(`compose_group.${action}`, { ...logFields, tookMs: Date.now() - startedAt, error: detail });
    throw err;
  }
  if (res.status === 202) {
    watchScript(host, project, action, auditIds, startedAt, logFields);
    return res;
  }
  const results = new Map(((res.body && res.body.results) || []).map((r) => [r.containerId, r]));
  let failed = 0;
  for (const [id, auditId] of auditIds) {
    const r = results.get(id);
    if (r && r.ok) db.updateAuditLogResult(auditId, 'ok', null);
    else {
      failed += 1;
      db.updateAuditLogResult(auditId, 'error', String((r && r.error) || 'the agent reported no result').slice(-DETAIL_MAX));
    }
  }
  logger.info(`compose_group.${action}`, { ...logFields, tookMs: Date.now() - startedAt, containers: auditIds.size, failed });
  return res;
}

module.exports = { forwardGroupAction, timing };
