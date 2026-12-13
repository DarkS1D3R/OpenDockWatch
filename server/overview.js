// One row per host for GET /overview, built only from what the server already holds: the collector's
// snapshot, the open-alert count and the last reachability transition. No docker call, so a host
// that is down costs nothing to report. See docs/architecture/server.md.

// The name /hosts shows: the configured one, else a local daemon's own hostname, else the id.
function hostDisplayName(host, snapshot) {
  return host.name || (!host.dockerHost && snapshot && snapshot.hostInfo ? snapshot.hostInfo.hostname : null) || host.id;
}

function countContainers(containers) {
  const out = { total: 0, running: 0, unhealthy: 0, restarting: 0 };
  for (const c of containers || []) {
    out.total += 1;
    if (c.state === 'running') out.running += 1;
    if (c.state === 'restarting') out.restarting += 1;
    if (c.health === 'unhealthy') out.unhealthy += 1;
  }
  return out;
}

// 'pending' until the first poll lands, 'down' while unreachable, 'warning' when something on the
// host wants a look (an open alert, an unhealthy or restarting container), otherwise 'ok'.
function hostStatus({ polled, reachable, openAlerts, containers }) {
  if (!polled) return 'pending';
  if (!reachable) return 'down';
  if (openAlerts > 0 || (containers && (containers.unhealthy > 0 || containers.restarting > 0))) return 'warning';
  return 'ok';
}

const SPARK_SLOTS = 60;
const SPARK_BUCKET_MS = 60_000;

// The minute-aligned start of the window's first slot, and so also the sinceTs to query from.
function sparkWindowStart(now) {
  return now - (now % SPARK_BUCKET_MS) - (SPARK_SLOTS - 1) * SPARK_BUCKET_MS;
}

// Rows from getHostMetricsHistory (`bucket` is a bucket's start ts) into SPARK_SLOTS time-aligned
// slots ending at the minute holding `now`; an empty bucket stays null so a gap stays a gap.
function buildHostSpark(rows, now) {
  const start = sparkWindowStart(now);
  const cpu = new Array(SPARK_SLOTS).fill(null);
  const mem = new Array(SPARK_SLOTS).fill(null);
  for (const r of rows || []) {
    const i = Math.round((r.bucket - start) / SPARK_BUCKET_MS);
    if (i < 0 || i >= SPARK_SLOTS) continue;
    cpu[i] = r.cpuPercent;
    mem[i] = r.memUsedBytes;
  }
  return { cpu, mem };
}

function hostOverview({ host, snapshot, openAlerts = 0, lastReachability = null, imageUpdates = 0, spark = null, agentFacts = null }) {
  const polled = !!(snapshot && snapshot.ts);
  const reachable = polled ? snapshot.reachable !== false : null;
  // Counted only once a poll has delivered a container list: before that, or while down, zero
  // containers would read as "this host runs nothing" rather than "unknown".
  const containers = reachable && snapshot.statsTs ? countContainers(snapshot.containers) : null;
  const usage = reachable ? snapshot.usage : null;
  const hostInfo = reachable ? snapshot.hostInfo : null;
  const row = {
    id: host.id,
    name: hostDisplayName(host, snapshot),
    remote: !!host.dockerHost && host.dockerHost.startsWith('ssh://'),
    type: host.type === 'agent' ? 'agent' : 'docker',
    agent: host.type === 'agent' ? agentFacts : null,
    insecure: host.type === 'agent' && /^http:/i.test(String(host.agentUrl)),
    // Last known, kept while down - the engine doesn't change because the host went away.
    engine: (snapshot && snapshot.hostInfo && snapshot.hostInfo.engine) || null,
    polled,
    reachable,
    downSince: reachable === false && lastReachability && !lastReachability.reachable ? lastReachability.ts : null,
    containers,
    cpuPercent: usage ? usage.cpuPercent : null,
    memUsedBytes: usage ? usage.memUsedBytes : null,
    memTotalBytes: hostInfo ? hostInfo.memTotalBytes || null : null,
    openAlerts,
    // Not part of status: a newer image is something to plan for, not something wrong.
    imageUpdates: reachable ? imageUpdates : 0,
    // Hidden for a pending or down host: a last-hour line beside "Unreachable" would read as live.
    spark: reachable ? spark : null,
  };
  row.status = hostStatus(row);
  return row;
}

module.exports = {
  SPARK_SLOTS,
  SPARK_BUCKET_MS,
  hostDisplayName,
  countContainers,
  hostStatus,
  sparkWindowStart,
  buildHostSpark,
  hostOverview,
};
