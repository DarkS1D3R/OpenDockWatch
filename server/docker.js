const { execFile, spawn } = require('child_process');
const logger = require('./logger');

const CMD_TIMEOUT_MS = 10_000;
const ALLOWED_ACTIONS = new Set(['start', 'stop', 'restart']);

// Opening an SSH connection (handshake, host key, auth) can eat well into CMD_TIMEOUT_MS on a
// slow link; the image keeps it alive 10min (ControlPersist) so it's only paid occasionally, but
// checkHost's every-5s reachability probe needs headroom or a slow-to-connect host "flaps".
const SSH_CHECK_TIMEOUT_MS = 20_000;

function hostArgs(host) {
  return host && host.dockerHost ? ['-H', host.dockerHost] : [];
}

// A unix:// socket (a mounted Podman socket, say) is on this machine; only ssh:// pays a handshake.
function isSshHost(host) {
  return !!(host && host.dockerHost && host.dockerHost.startsWith('ssh://'));
}

function checkTimeoutMs(host) {
  return isSshHost(host) ? SSH_CHECK_TIMEOUT_MS : CMD_TIMEOUT_MS;
}

// execFile's own `timeout` only sends SIGTERM, and a `docker` CLI wedged on a dead daemon/ssh
// socket can ignore it forever - the promise never settles, the child stays resident, and every
// poll leaks another one. This escalates: SIGTERM first, SIGKILL a few seconds later if still alive.
const KILL_GRACE_MS = 5000;

// Nothing else bounds concurrent `docker` processes - the collector's poll plus every browser
// tab's requests can overlap a slow daemon instead of queueing. Calls past the limit wait for a
// slot and give up rather than wait forever, so a failing-fast request frees its browser connection.
const MAX_CONCURRENT = Number(process.env.DOCKER_MAX_CONCURRENT) || 12;
const MAX_QUEUE_WAIT_MS = 15_000;

let active = 0;
const waiters = [];

// Saturation is a sustained condition, not a series of events. A line per queued call put hundreds
// in `docker logs` with nothing tying them together, and `active` was worthless on every one of
// them - reaching the queued path means all MAX_CONCURRENT slots are held, and release() hands a
// slot straight to a waiter rather than decrementing, so `active` is MAX_CONCURRENT by
// construction. One line when the queue forms, one when it drains, and the episode's shape in
// between - the same aggregate shape watchdog.js's lag summary uses.
let queueEpisode = null;

function noteQueued() {
  if (!queueEpisode) {
    queueEpisode = { startedAt: Date.now(), queued: 0, peakDepth: 0, timeouts: 0, waitedMs: 0 };
    logger.warn('docker.queue.saturated', { limit: MAX_CONCURRENT });
  }
  queueEpisode.queued += 1;
  queueEpisode.peakDepth = Math.max(queueEpisode.peakDepth, waiters.length + 1);
}

// Called for every waiter that leaves the queue, whichever way it left. The episode closes only
// once nothing is waiting, so a queue that keeps churning stays one episode rather than logging a
// drained/saturated pair per call.
function noteDequeued(waitedMs, timedOut) {
  if (!queueEpisode) return;
  queueEpisode.waitedMs += waitedMs;
  if (timedOut) queueEpisode.timeouts += 1;
  if (waiters.length > 0) return;
  const ep = queueEpisode;
  queueEpisode = null;
  logger.warn('docker.queue.drained', {
    forSec: Math.round((Date.now() - ep.startedAt) / 1000),
    queued: ep.queued,
    peakDepth: ep.peakDepth,
    timeouts: ep.timeouts,
    avgWaitMs: Math.round(ep.waitedMs / ep.queued),
  });
}

function acquire() {
  if (active < MAX_CONCURRENT) {
    active++;
    return Promise.resolve();
  }
  const queuedAt = Date.now();
  noteQueued();
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: null, queuedAt };
    waiter.timer = setTimeout(() => {
      const idx = waiters.indexOf(waiter);
      if (idx !== -1) waiters.splice(idx, 1);
      noteDequeued(Date.now() - queuedAt, true);
      reject(new Error(`docker command queued behind ${MAX_CONCURRENT} others for ${MAX_QUEUE_WAIT_MS}ms - daemon is not keeping up`));
    }, MAX_QUEUE_WAIT_MS);
    waiters.push(waiter);
  });
}

function release() {
  const waiter = waiters.shift();
  if (!waiter) {
    active--;
    return;
  }
  // The slot passes straight to the waiter rather than being freed and re-taken, so `active`
  // stays accurate and a burst of waiters can't all wake into the same one.
  clearTimeout(waiter.timer);
  waiter.resolve();
  noteDequeued(Date.now() - waiter.queuedAt, false);
}

// The concurrency limiter's live depth, for the periodic vitals line in index.js. A hang that is
// really "every docker call is queued behind a wedged daemon" looks like nothing at all otherwise -
// the queue only logs at its edges, so a sustained backlog needs sampling to show up as sustained.
function poolStats() {
  return { active, queued: waiters.length, limit: MAX_CONCURRENT };
}

// execFile reports a timeout kill as a generic "Command failed: docker ..." with *empty* stderr -
// nothing was ever written to it - which reads like a daemon error and hides the one fact that
// matters. `docker system df` timed out every 60s for weeks on a WSL2 host and looked exactly like
// a broken daemon in the log. Pure and separate from spawnDocker so it's unit-testable without
// mocking child_process, same as the CLI-output parsers further down this file.
function dockerCommandError(err, args, timeoutMs, stderr, stdout) {
  if (err.killed || err.signal === 'SIGTERM' || err.signal === 'SIGKILL') {
    const timedOut = new Error(`docker ${args.join(' ')} timed out after ${timeoutMs}ms`);
    timedOut.timedOut = true;
    timedOut.stderr = stderr;
    return timedOut;
  }
  err.stderr = stderr;
  err.stdout = stdout;
  return err;
}

// `docker inspect a b c` prints every object it found and exits 1 naming one that is gone - a
// container removed since the list was read. That one's absence is the answer, not a reason to
// throw away the rest of the batch. Anything else still throws.
async function inspectFound(exec, args) {
  try {
    return await exec(args);
  } catch (err) {
    if (!err.timedOut && err.stdout && /no such (object|container|image)/i.test(err.stderr || '')) return err.stdout;
    throw err;
  }
}

function spawnDocker(args, timeoutMs, withStderr = false) {
  return new Promise((resolve, reject) => {
    let killTimer = null;
    const child = execFile('docker', args, { timeout: timeoutMs, maxBuffer: 25 * 1024 * 1024 }, (err, stdout, stderr) => {
      clearTimeout(killTimer);
      if (err) return reject(dockerCommandError(err, args, timeoutMs, stderr, stdout));
      resolve(withStderr ? { stdout, stderr } : stdout);
    });
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, timeoutMs + KILL_GRACE_MS);
  });
}

async function run(args, timeoutMs = CMD_TIMEOUT_MS, withStderr = false) {
  await acquire();
  try {
    return await spawnDocker(args, timeoutMs, withStderr);
  } finally {
    release();
  }
}

// Nearly everything `docker info` reports is fixed for a daemon's lifetime - CPU count, total
// memory, server version, hostname - so refetching it every 5s bought nothing and cost a process
// per host per poll. A TTL rather than "once, forever" because a VM resize or a daemon upgrade
// should still land, just not within one poll.
const HOST_INFO_TTL_MS = Number(process.env.HOST_INFO_TTL_MS) || 60_000;
const hostInfoCache = new Map(); // hostId -> { ts, info }

// The cached value if it is still fresh, else null. Exported so metricsCollector can tell whether
// a poll's info came from the daemon or from here - a value served from memory says nothing about
// whether the host is still reachable, and reachability is derived from the poll's live calls.
function cachedHostInfo(hostId) {
  const cached = hostInfoCache.get(hostId);
  return cached && Date.now() - cached.ts < HOST_INFO_TTL_MS ? cached.info : null;
}

// The two counts are the only fields on `docker info` that move between polls, and `docker ps -a`
// carries the same facts - the collector already fetches it every poll, so they are recomputed
// from that rather than being a reason to refetch the whole thing. Pure and exported for testing.
function containerCounts(containers) {
  const list = containers || [];
  let running = 0;
  for (const c of list) {
    if (c.state === 'running') running += 1;
  }
  return { containers: list.length, containersRunning: running };
}

// Always a live call; the caller decides whether to make it (see cachedHostInfo). Populating the
// cache here rather than in a wrapper keeps the two from disagreeing about what was last fetched.
// `docker info` does not say which engine answered; `docker version` lists Podman's as a component
// named "Podman Engine". Pure and exported for testing.
function engineFromComponents(names) {
  return /(^|\|)\s*podman/i.test(String(names || '')) ? 'podman' : 'docker';
}

async function getHostInfo(host) {
  const [stdout, components] = await Promise.all([
    run([...hostArgs(host), 'info', '--format', '{{json .}}']),
    // Best effort: an engine we can't name is treated as Docker, which is what it was before.
    run([...hostArgs(host), 'version', '--format', '{{range .Server.Components}}{{.Name}}|{{end}}']).catch(() => ''),
  ]);
  const raw = JSON.parse(stdout);
  const info = {
    ncpu: raw.NCPU,
    memTotalBytes: raw.MemTotal,
    serverVersion: raw.ServerVersion,
    engine: engineFromComponents(components),
    containers: raw.Containers,
    containersRunning: raw.ContainersRunning,
    hostname: raw.Name,
  };
  hostInfoCache.set(host.id, { ts: Date.now(), info });
  return info;
}

// For agentClient, whose host info arrives over HTTP: fills the same cache getHostInfo does.
function rememberHostInfo(hostId, info) {
  hostInfoCache.set(hostId, { ts: Date.now(), info });
}

// The engine a host last reported, stale or not - it only changes if someone swaps the daemon.
function hostEngine(hostId) {
  return hostInfoCache.get(hostId)?.info.engine || null;
}

// Why the last probe failed, kept per host so the reason survives the boolean this returns.
// "Became unreachable" without a cause is the least useful alert the app can send - timed out,
// host key verification failed, permission denied and daemon-not-running need completely
// different responses. testHostConnection exists purely because that boolean wasn't enough for a
// human pressing "Test connection"; the automatic probe deserves the same information, so it's
// recorded here and read on the reachable -> unreachable transition rather than every 5s.
const lastCheckErrors = new Map();

function lastCheckError(hostId) {
  return lastCheckErrors.get(hostId) || null;
}

// Written from two places, which is why they are functions rather than inline map writes: the
// probe below, and metricsCollector when a host's *ordinary* poll calls all fail. A reachable host
// no longer runs the probe at all, so that second path is where most of these reasons now come
// from - and `lastCheckError` has to keep answering either way.
function noteHostFailure(hostId, err) {
  // stderr first: `docker` puts the useful line there ("Permission denied (publickey)"), while
  // err.message is the generic "Command failed". A timeout has neither and gets its own message
  // from dockerCommandError.
  lastCheckErrors.set(hostId, (err.stderr || '').trim() || err.message);
}

function noteHostReachable(hostId) {
  lastCheckErrors.delete(hostId);
}

// Only run against a host already believed to be down - see pollHost. A host that is up proves it
// with the calls the poll was making anyway, and this probe measured ~190ms sitting serially in
// front of every one of them. Against a host that is down it is the cheap option instead: one
// process that fails fast, rather than three each waiting out their own timeout.
async function checkHost(host) {
  try {
    await run([...hostArgs(host), 'version', '--format', '{{.Server.Version}}'], checkTimeoutMs(host));
    noteHostReachable(host.id);
    return true;
  } catch (err) {
    noteHostFailure(host.id, err);
    return false;
  }
}

// Same probe as checkHost, but lets the real error (stderr) through instead of swallowing it -
// a human clicking "Test connection" in Settings needs "Host key verification failed" or
// "Permission denied (publickey)", not just "unreachable".
async function testHostConnection(host) {
  await run([...hostArgs(host), 'version', '--format', '{{.Server.Version}}'], checkTimeoutMs(host));
}

// Docker's three built-ins. Every container is on one of them, so drawing them in the Flow graph
// would add an edge from almost every node to a hub that says nothing about how the system is
// wired - only user-defined networks carry that information.
const IGNORED_NETWORKS = new Set(['bridge', 'host', 'none']);

// Pulled out of listContainers so it's unit-testable without mocking child_process, the same
// reason parseLabels/parseHealth/parseMountsList below are separate. It was inline, which put the
// only thing enforcing IGNORED_NETWORKS inside a function no test can reach - emptying that set
// survived the entire suite.
function parseNetworks(networksStr) {
  return (networksStr || '')
    .split(',')
    .map((n) => n.trim())
    .filter((n) => n && !IGNORED_NETWORKS.has(n));
}

function parseLabels(labelsStr) {
  const out = {};
  if (!labelsStr) return out;
  for (const pair of labelsStr.split(',')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    out[pair.slice(0, idx)] = pair.slice(idx + 1);
  }
  return out;
}

const HEALTH_RE = /\((healthy|unhealthy|health: starting)\)/i;

function parseHealth(status) {
  const m = HEALTH_RE.exec(status || '');
  if (!m) return null;
  return m[1].toLowerCase() === 'health: starting' ? 'starting' : m[1].toLowerCase();
}

// Deliberately not skip-on-malformed-row like getStats/getDiskUsage below: this list is what
// reachability and every other poll field are built from, so a container silently missing from it
// is a worse failure than the whole poll failing and retrying in POLL_MS. Let it throw.
async function listContainers(host) {
  const stdout = await run([...hostArgs(host), 'ps', '-a', '--format', '{{json .}}']);
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const raw = JSON.parse(line);
      const labels = parseLabels(raw.Labels);
      const networks = parseNetworks(raw.Networks);
      return {
        id: raw.ID,
        name: raw.Names,
        image: raw.Image,
        status: raw.Status,
        state: raw.State,
        health: parseHealth(raw.Status) || (raw.State === 'running' ? trackedHealth(host.id, raw.ID) : null),
        ports: raw.Ports,
        networks,
        composeProject: labels['com.docker.compose.project'] || null,
        composeService: labels['com.docker.compose.service'] || null,
        alertsDisabled: labels['opendockwatch.alerts'] === 'off',
        iconOverride: iconOverrideFromLabel(labels['opendockwatch.icon']),
        url: urlFromLabel(labels['opendockwatch.url']),
      };
    });
}

// Logo slugs are lowercase, and a label is typed by hand: `Redis` or ` redis ` should not be
// silently ignored for a difference the user can't see the reason for.
function iconOverrideFromLabel(value) {
  return (value || '').trim().toLowerCase() || null;
}

// The value ends up in an href, so only http(s) survives: a `javascript:` URL in a label would run
// in the dashboard's origin on click. Anything unparseable is dropped rather than shown broken.
function urlFromLabel(value) {
  const raw = (value || '').trim();
  if (!raw) return null;
  try {
    return ['http:', 'https:'].includes(new URL(raw).protocol) ? raw : null;
  } catch {
    return null;
  }
}

// Env var *names* that identify a container's runtime when its image name says nothing (a
// `myorg/app:latest` built FROM eclipse-temurin). First match wins, so a framework beats the
// language it runs on. The values are never read - they routinely hold database passwords.
const RUNTIME_ENV_HINTS = [
  [/^SPRING_/, 'springboot'],
  [/^ASPNETCORE_|^DOTNET_VERSION$/, 'dotnet'],
  [/^JAVA_HOME$|^JAVA_VERSION$/, 'openjdk'],
  [/^NODE_VERSION$/, 'nodedotjs'],
  [/^PYTHON_VERSION$/, 'python'],
  [/^PHP_VERSION$/, 'php'],
  [/^RUST_VERSION$/, 'rust'],
];

function runtimeHintFromEnv(env) {
  const names = (env || []).map((kv) => String(kv).split('=', 1)[0]);
  for (const [pattern, slug] of RUNTIME_ENV_HINTS) {
    if (names.some((n) => pattern.test(n))) return slug;
  }
  return null;
}

// Pure half of refreshIconHints: one `<id>\t<json env>` line per container -> Map(shortId -> slug).
// A malformed line is skipped rather than failing the batch; a missing hint only costs an icon.
function parseIconHints(raw) {
  const hints = new Map();
  for (const line of (raw || '').split('\n')) {
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    try {
      const hint = runtimeHintFromEnv(JSON.parse(line.slice(tab + 1)));
      if (hint) hints.set(line.slice(0, tab).trim().slice(0, 12), hint);
    } catch {
      // not JSON - skip
    }
  }
  return hints;
}

// Env is fixed at container creation, so - like topologyMetaCache - the container-id set is the
// cache key and a create/destroy refetches. Called by metricsCollector off the poll's critical
// path; routes read it synchronously through iconHintFor, so no request ever waits on it.
const iconHintsCache = new Map(); // hostId -> { signature, hints: Map(shortId -> slug) }
const iconHintsInFlight = new Set(); // hostIds with an inspect still running

// One inspect per host at a time: the caller doesn't await, so an inspect slower than the poll
// interval would otherwise be re-spawned every poll, and an older one could land last and
// overwrite a newer set's hints. A skipped set is picked up by the next poll. `exec` is for tests.
async function refreshIconHints(host, containers, exec = run) {
  const ids = containers.map((c) => c.id).sort();
  const signature = ids.join(',');
  if (!ids.length || iconHintsCache.get(host.id)?.signature === signature) return;
  if (iconHintsInFlight.has(host.id)) return;
  iconHintsInFlight.add(host.id);
  try {
    const raw = await exec([...hostArgs(host), 'inspect', '--format', '{{.Id}}\t{{json .Config.Env}}', ...ids]);
    iconHintsCache.set(host.id, { signature, hints: parseIconHints(raw) });
  } finally {
    iconHintsInFlight.delete(host.id);
  }
}

// For imageUpdates.js: which image each container actually runs (by id, since its tag may have moved
// on) and the reference it was started from (Config.Image - `docker ps` shows a bare id once the tag
// has moved). One batched inspect per host per check, the same shape as the icon hints above.
function parseContainerImages(raw) {
  const out = new Map();
  for (const line of String(raw || '').split('\n')) {
    const [id, imageId, configImage] = line.trim().split('\t');
    if (id && imageId) out.set(id.slice(0, 12), { imageId, configImage: configImage || '' });
  }
  return out;
}

async function getContainerImages(host, containerIds, exec = run) {
  if (!containerIds.length) return new Map();
  return parseContainerImages(
    await inspectFound(exec, [...hostArgs(host), 'inspect', '--format', '{{.Id}}\t{{.Image}}\t{{.Config.Image}}', ...containerIds])
  );
}

// RepoDigests per image id: the registry digests the image was pulled as (on the containerd image
// store, a local build has one too - see docs/architecture/server.md). A line that won't parse is skipped.
function parseImageRepoDigests(raw) {
  const out = new Map();
  for (const line of String(raw || '').split('\n')) {
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    try {
      const digests = JSON.parse(line.slice(tab + 1));
      out.set(line.slice(0, tab).trim(), Array.isArray(digests) ? digests : []);
    } catch {
      /* one bad line costs that image its check, not the whole host's */
    }
  }
  return out;
}

async function getImageRepoDigests(host, imageIds, exec = run) {
  if (!imageIds.length) return new Map();
  return parseImageRepoDigests(
    await inspectFound(exec, [...hostArgs(host), 'image', 'inspect', '--format', '{{.Id}}\t{{json .RepoDigests}}', ...imageIds])
  );
}

// Podman leaves health out of `docker ps`'s Status and sends its health events with no result, so
// for a Podman host health is read with one batched inspect - when the running set changes or
// Podman reports a check ran (markHealthDirty). See docs/architecture/server.md.
const healthState = new Map(); // hostId -> { signature, dirty, statuses: Map(shortId -> status) }
// `index`, not `.State.Health`: the CLI templates over a map, and a container with no healthcheck
// has no Health key - the dotted form errors and fails the whole batch (seen against Podman 5.8).
const HEALTH_FORMAT = '{{.Id}}\t{{with index .State "Health"}}{{.Status}}{{end}}';
const healthInFlight = new Set();

function healthEntry(hostId) {
  let entry = healthState.get(hostId);
  if (!entry) {
    entry = { signature: null, dirty: false, statuses: new Map() };
    healthState.set(hostId, entry);
  }
  return entry;
}

function markHealthDirty(hostId) {
  healthEntry(hostId).dirty = true;
}

function trackedHealth(hostId, containerId) {
  return healthState.get(hostId)?.statuses.get(String(containerId).slice(0, 12)) || null;
}

// `<id>\t<status>` lines -> Map(shortId -> status); a container with no healthcheck has an empty
// status and is left out. Pure and exported for testing.
function parseHealthStatuses(raw) {
  const out = new Map();
  for (const line of String(raw || '').split('\n')) {
    const [id, status] = line.trim().split('\t');
    if (id && status) out.set(id.slice(0, 12), status.trim());
  }
  return out;
}

// What changed between two status maps, as the transitions Docker itself would have sent an event
// for: to healthy or unhealthy. "starting" is recorded but not announced, and a container seen for
// the first time is not a transition. Pure and exported for testing.
function healthTransitions(before, after) {
  const out = [];
  for (const [id, status] of after) {
    const prev = before.get(id);
    if (prev !== undefined && prev !== status && (status === 'healthy' || status === 'unhealthy')) out.push({ id, status });
  }
  return out;
}

// Podman hosts only, one inspect per host at a time, never awaited by the poll. onTransition gets
// each change so it can be ingested as the health event Podman's stream did not carry. exec/engine for tests.
async function refreshPodmanHealth(host, containers, onTransition, { exec = run, engine = hostEngine(host.id) } = {}) {
  if (engine !== 'podman') return;
  const entry = healthEntry(host.id);
  const ids = containers
    .filter((c) => c.state === 'running')
    .map((c) => c.id)
    .sort();
  const signature = ids.join(',');
  if (signature === entry.signature && !entry.dirty) return;
  if (healthInFlight.has(host.id)) return;
  healthInFlight.add(host.id);
  entry.dirty = false;
  try {
    const raw = ids.length ? await inspectFound(exec, [...hostArgs(host), 'inspect', '--format', HEALTH_FORMAT, ...ids]) : '';
    const statuses = parseHealthStatuses(raw);
    const changes = healthTransitions(entry.statuses, statuses);
    entry.statuses = statuses;
    entry.signature = signature;
    for (const change of changes) onTransition(change);
  } catch (err) {
    entry.dirty = true;
    throw err;
  } finally {
    healthInFlight.delete(host.id);
  }
}

// For unexpected_exit on Podman, whose `podman stop` sends no kill event: whether the container
// is running again (its restart policy brought it back) or stayed stopped. null if unknown.
async function getContainerStatus(host, id) {
  try {
    return (await run([...hostArgs(host), 'inspect', '--format', '{{.State.Status}}', id])).trim() || null;
  } catch {
    return null;
  }
}

// For agentClient: the hints the agent already worked out (shortId -> slug), replacing the host's set.
function setIconHints(hostId, hints) {
  iconHintsCache.set(hostId, { signature: 'agent', hints });
}

function iconHintFor(hostId, containerId) {
  return iconHintsCache.get(hostId)?.hints.get(String(containerId).slice(0, 12)) || null;
}

// Forked from format.js's MEM_UNIT_BYTES (CJS/ESM can't share a module here) - kept identical by
// test/sharedConstants.test.js rather than by hand. Exported so that test can reach it.
const BYTE_UNIT_MULT = { b: 1, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4, kb: 1000, mb: 1000 ** 2, gb: 1000 ** 3 };

function parseByteString(str) {
  if (!str) return 0;
  const m = str.trim().match(/^([\d.]+)\s*([A-Za-z]+)$/);
  if (!m) return 0;
  const mult = BYTE_UNIT_MULT[m[2].toLowerCase()] || 1;
  return parseFloat(m[1]) * mult;
}

// docker stats reports these as "<in> / <out>", e.g. "1.2MB / 3.4MB"
function parseIOPair(str) {
  const [a, b] = (str || '').split('/').map((s) => s.trim());
  return { in: parseByteString(a), out: parseByteString(b) };
}

// MemUsage is reported as "<used> / <limit>", e.g. "512MiB / 2GiB"
function parseMemUsedBytes(memUsageStr) {
  return parseByteString((memUsageStr || '').split('/')[0]);
}

// docker stats reports NetIO/BlockIO as cumulative totals since start, which says nothing about
// "right now" - the real signal is the rate of change since the previous poll. A negative delta
// means the counter reset (container restarted) - treated as unknown, not a negative rate.
function computeRate(currentBytes, prevBytes, elapsedSec) {
  if (prevBytes == null || currentBytes == null || !elapsedSec || elapsedSec <= 0) return null;
  const delta = currentBytes - prevBytes;
  if (delta < 0) return null;
  return delta / elapsedSec;
}

function computeIoRates(current, prev, elapsedSec) {
  return {
    netRxRate: computeRate(current ? current.netRxBytes : null, prev ? prev.netRxBytes : null, elapsedSec),
    netTxRate: computeRate(current ? current.netTxBytes : null, prev ? prev.netTxBytes : null, elapsedSec),
    blockReadRate: computeRate(current ? current.blockReadBytes : null, prev ? prev.blockReadBytes : null, elapsedSec),
    blockWriteRate: computeRate(current ? current.blockWriteBytes : null, prev ? prev.blockWriteBytes : null, elapsedSec),
  };
}

// One `{{json .}}` row from `docker stats` -> the sample shape the rest of the app consumes.
// Shared by the one-shot getStats below and statsWatcher's stream parser, which read the exact
// same rows from the exact same CLI - separate copies would be free to drift apart silently.
function statsRowToSample(raw) {
  const netIO = parseIOPair(raw.NetIO);
  const blockIO = parseIOPair(raw.BlockIO);
  return {
    cpuPerc: raw.CPUPerc,
    memUsage: raw.MemUsage,
    memPerc: raw.MemPerc,
    netIO: raw.NetIO,
    blockIO: raw.BlockIO,
    netRxBytes: netIO.in,
    netTxBytes: netIO.out,
    blockReadBytes: blockIO.in,
    blockWriteBytes: blockIO.out,
  };
}

// docker draws the stats table with cursor-control escapes even when its output is a pipe (each
// refresh is `ESC[J ESC[H <rows> ESC[H <rows> ESC[K`) - a streamed row arrives with one glued to
// the front of the JSON. Harmless no-op against the one-shot form's plain output. See docs/architecture/server.md.
// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

// One line of `docker stats` output -> `{id, sample}`, or null for anything unusable. Shared by
// getStats below and statsWatcher's stream parser (re-exported from there), so a malformed row is
// skipped rather than losing a whole poll in one and just a container in the other. See docs/architecture/server.md.
function parseStatsLine(line) {
  const cleaned = (line || '').replace(ANSI_CSI_RE, '').trim();
  if (!cleaned) return null;
  let raw;
  try {
    raw = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (!raw || typeof raw.Container !== 'string' || !raw.Container) return null;
  // A placeholder row (every figure '--') carries nothing, and must not overwrite the last real
  // one: Podman's stream alternates them with real rows for the same container.
  if (raw.CPUPerc === '--' && String(raw.MemUsage || '').startsWith('--')) return null;
  return { id: raw.Container.slice(0, 12), sample: statsRowToSample(raw) };
}

// The one-shot form, kept as statsWatcher's fallback rather than as the steady-state path: it
// measured at 1.3-2.0s per call against a two-container daemon, because the CLI collects a whole
// sample cycle before it can print a CPU percentage and only then exits. See streamStats.
async function getStats(host) {
  const stdout = await run([...hostArgs(host), 'stats', '--no-stream', '--format', '{{json .}}']);
  const byId = {};
  for (const line of stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)) {
    const row = parseStatsLine(line);
    if (row) byId[row.id] = row.sample;
  }
  return byId;
}

// Emits an edge for a network-sharing pair unless both are in the same compose project - that
// relationship is already conveyed by the group box, and repeating it is most of the hairball
// in a typical stack. Cross-project/ungrouped pairs still get one (e.g. stacks sharing a proxy net).
function networkEdges(containers) {
  const byNetwork = new Map();
  for (const c of containers) {
    for (const net of c.networks) {
      if (!byNetwork.has(net)) byNetwork.set(net, []);
      byNetwork.get(net).push(c);
    }
  }
  const seen = new Set();
  const edges = [];
  for (const [net, members] of byNetwork.entries()) {
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const a = members[i];
        const b = members[j];
        if (a.composeProject && b.composeProject && a.composeProject === b.composeProject) continue;
        const key = [a.id, b.id].sort().join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ source: a.id, target: b.id, kind: 'network', label: net });
      }
    }
  }
  return edges;
}

// Shared by dependsOnEdges/customDependsOnEdges/parseMountsList - a `docker ps --format` blob is
// one id/value pair per line. Splits on the *first* tab only, so a value containing one (a mounts
// list, a depends_on triple list) stays whole. See docs/architecture/server.md.
function parseIdValueLines(raw) {
  const out = [];
  for (const line of (raw || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tabIdx = trimmed.indexOf('\t');
    const id = tabIdx === -1 ? trimmed : trimmed.slice(0, tabIdx);
    const value = tabIdx === -1 ? '' : trimmed.slice(tabIdx + 1);
    out.push({ id, value });
  }
  return out;
}

// Shared by dependsOnEdges/customDependsOnEdges: both resolve a depends_on entry's short service
// name against the same project::service -> [containerId] index.
function buildProjectServiceIndex(containers) {
  const byProjectService = new Map();
  for (const c of containers) {
    if (!c.composeProject || !c.composeService) continue;
    const key = `${c.composeProject}::${c.composeService}`;
    if (!byProjectService.has(key)) byProjectService.set(key, []);
    byProjectService.get(key).push(c.id);
  }
  return byProjectService;
}

// Resolves com.docker.compose.depends_on ("service:condition:restart" triples) into dependency
// edges; fetched via a dedicated `docker ps` format since parseLabels comma-splits the whole
// Labels blob and would truncate a multi-dependency value. Edge: source depends on target.
function dependsOnEdges(containers, dependsOnRaw) {
  const byProjectService = buildProjectServiceIndex(containers);
  const byId = new Map(containers.map((c) => [c.id, c]));

  const edges = [];
  for (const { id, value } of parseIdValueLines(dependsOnRaw)) {
    if (!value) continue;
    const source = byId.get(id);
    if (!source || !source.composeProject) continue;
    for (const entry of value.split(',')) {
      const [service, condition] = entry.split(':');
      if (!service) continue;
      const targets = byProjectService.get(`${source.composeProject}::${service}`) || [];
      for (const targetId of targets) {
        if (targetId === id) continue;
        edges.push({ source: id, target: targetId, kind: 'depends_on', label: condition || null });
      }
    }
  }
  return edges;
}

// Resolves opendockwatch.depends_on into manual dependency edges - a compose-native alternative
// to hosts.json's `edges` array, declared on the service itself. Each entry is "target[:label]":
// resolves to a same-project service by short name first, else a literal container name.
function customDependsOnEdges(containers, customDependsOnRaw) {
  const byProjectService = buildProjectServiceIndex(containers);
  const byName = new Map(containers.map((c) => [c.name, c.id]));
  const byId = new Map(containers.map((c) => [c.id, c]));

  const edges = [];
  for (const { id, value } of parseIdValueLines(customDependsOnRaw)) {
    if (!value) continue;
    const source = byId.get(id);
    if (!source) continue;
    for (const entry of value.split(',')) {
      const [rawTarget, rawLabel] = entry.split(':');
      const target = (rawTarget || '').trim();
      if (!target) continue;
      const sameProjectTargets = source.composeProject ? byProjectService.get(`${source.composeProject}::${target}`) : null;
      const targetIds =
        sameProjectTargets && sameProjectTargets.length ? sameProjectTargets : byName.has(target) ? [byName.get(target)] : [];
      for (const targetId of targetIds) {
        if (targetId === id) continue;
        edges.push({ source: id, target: targetId, kind: 'manual', label: rawLabel ? rawLabel.trim() : null });
      }
    }
  }
  return edges;
}

// Resolves each container's mount sources for tree mode. `{{.Mounts}}` truncates long bind-mount
// paths, so this uses its own `docker ps --no-trunc` call (hence the id sliced back to 12 chars).
// kind is inferred from the source string: "/" prefix -> bind; 64-hex -> anon volume; else named.
const ANON_VOLUME_RE = /^[0-9a-f]{64}$/i;

function parseMountsList(raw) {
  const byId = new Map();
  for (const { id: fullId, value } of parseIdValueLines(raw)) {
    const id = fullId.slice(0, 12);
    const mounts = value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((source) => ({ source, kind: source.startsWith('/') ? 'bind' : ANON_VOLUME_RE.test(source) ? 'volume-anon' : 'volume-named' }));
    byId.set(id, mounts);
  }
  return byId;
}

function manualEdges(containers, declared = []) {
  const byName = new Map(containers.map((c) => [c.name, c.id]));
  const edges = [];
  for (const e of declared) {
    const source = byName.get(e.from);
    const target = byName.get(e.to);
    if (source && target) {
      edges.push({ source, target, kind: 'manual', label: e.label || null });
    }
  }
  return edges;
}

// depends_on labels and mounts are fixed at container creation, so the cache key is the
// container-id set itself (create/destroy changes it, refetching immediately) with a TTL only
// as a backstop. `snapshot` reuses metricsCollector's cached poll to skip a second docker call.
const TOPOLOGY_META_TTL_MS = 60_000;
const topologyMetaCache = new Map(); // hostId -> { ts, signature, dependsOnRaw, customDependsOnRaw, mountsRaw }

// Pure half of getTopologyMeta below, split out so the field-splitting itself is unit-testable
// without mocking child_process - see docs/architecture/server.md. `parts.slice(3).join('\t')` rather than
// `parts[3]` keeps a literal tab inside Mounts intact instead of truncating at the first one.
function splitCombinedTopologyPs(combinedRaw) {
  const dependsOnLines = [];
  const customDependsOnLines = [];
  const mountsLines = [];
  for (const line of (combinedRaw || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    const shortId = (parts[0] || '').slice(0, 12);
    dependsOnLines.push(`${shortId}\t${parts[1] || ''}`);
    customDependsOnLines.push(`${shortId}\t${parts[2] || ''}`);
    mountsLines.push(`${parts[0] || ''}\t${parts.slice(3).join('\t')}`);
  }
  return {
    dependsOnRaw: dependsOnLines.join('\n'),
    customDependsOnRaw: customDependsOnLines.join('\n'),
    mountsRaw: mountsLines.join('\n'),
  };
}

// One `docker ps` (four tab-separated fields) instead of three - each is its own SSH round trip.
// `--no-trunc` (needed for Mounts, which truncates like any other column) makes the id full-length
// too; sliced back to 12 chars for the depends-on lines. See docs/architecture/server.md.
async function getTopologyMeta(host, containers) {
  const signature = containers
    .map((c) => c.id)
    .sort()
    .join(',');
  const cached = topologyMetaCache.get(host.id);
  if (cached && cached.signature === signature && Date.now() - cached.ts < TOPOLOGY_META_TTL_MS) return cached;
  const combinedRaw = await run([
    ...hostArgs(host),
    'ps',
    '-a',
    '--no-trunc',
    '--format',
    '{{.ID}}\t{{.Label "com.docker.compose.depends_on"}}\t{{.Label "opendockwatch.depends_on"}}\t{{.Mounts}}',
  ]).catch(() => '');
  const meta = { ts: Date.now(), signature, ...splitCombinedTopologyPs(combinedRaw) };
  topologyMetaCache.set(host.id, meta);
  return meta;
}

// Called by metricsCollector.removeHost so a host deleted (or edited) through Settings doesn't
// leave its cached topology metadata behind for an id that may later be reused for a different
// daemon entirely.
function forgetHost(hostId) {
  topologyMetaCache.delete(hostId);
  iconHintsCache.delete(hostId);
  hostInfoCache.delete(hostId);
  healthState.delete(hostId);
  lastCheckErrors.delete(hostId);
}

async function getTopology(host, snapshot) {
  const useSnapshot = snapshot && snapshot.containers && snapshot.containers.length;
  const containers = useSnapshot ? snapshot.containers : await listContainers(host);
  const [stats, meta] = await Promise.all([
    useSnapshot ? Promise.resolve(snapshot.stats || {}) : getStats(host).catch(() => ({})),
    getTopologyMeta(host, containers),
  ]);
  const { dependsOnRaw, customDependsOnRaw, mountsRaw } = meta;
  const mountsById = parseMountsList(mountsRaw);
  const nodes = containers.map((c) => {
    const s = stats[c.id];
    return {
      id: c.id,
      name: c.name,
      group: c.composeProject || 'ungrouped',
      state: c.state,
      status: c.status,
      health: c.health,
      image: c.image,
      composeService: c.composeService,
      iconOverride: c.iconOverride,
      url: c.url,
      iconHint: iconHintFor(host.id, c.id),
      ports: c.ports,
      networks: c.networks,
      mounts: mountsById.get(c.id) || [],
      cpuPerc: s ? parseFloat(s.cpuPerc) || 0 : null,
      memPerc: s ? parseFloat(s.memPerc) || 0 : null,
      netRxRate: s ? (s.netRxRate ?? null) : null,
      netTxRate: s ? (s.netTxRate ?? null) : null,
      blockReadRate: s ? (s.blockReadRate ?? null) : null,
      blockWriteRate: s ? (s.blockWriteRate ?? null) : null,
    };
  });
  const edges = [
    ...networkEdges(containers),
    ...dependsOnEdges(containers, dependsOnRaw),
    ...customDependsOnEdges(containers, customDependsOnRaw),
    ...manualEdges(containers, host.edges),
  ];
  return { nodes, edges };
}

// `docker inspect` is the one place env vars, mounts, labels, restart policy, and created time
// live - none of it comes back from `docker ps`/`docker stats`. Fetched on demand (container
// selection), not on the poll cycle, since unlike CPU/mem it can't change between polls.
// HostConfig reports "no limit" as 0 (or -1 for pids, or null on older daemons), which is a
// different fact from a limit of zero - so each comes out as null rather than a number to misread.
// CPU has two spellings: --cpus lands in NanoCpus, the older --cpu-quota/--cpu-period pair in the
// other two. Pure and exported for testing, like the other inspect parsing.
// A quota set without --cpu-period stores a period of 0, meaning the kernel's 100ms default.
const DEFAULT_CPU_PERIOD_US = 100_000;

function parseResourceLimits(hostConfig) {
  const hc = hostConfig || {};
  const positive = (n) => (typeof n === 'number' && n > 0 ? n : null);
  let cpuLimit = positive(hc.NanoCpus) ? hc.NanoCpus / 1e9 : null;
  if (cpuLimit === null && positive(hc.CpuQuota)) cpuLimit = hc.CpuQuota / (positive(hc.CpuPeriod) || DEFAULT_CPU_PERIOD_US);
  return {
    memoryLimitBytes: positive(hc.Memory),
    cpuLimit,
    pidsLimit: positive(hc.PidsLimit),
  };
}

// The restart policy name (`always`, `unless-stopped`, `on-failure`, `no`), or null when it cannot
// be read - the container is already gone (`--rm`) or the daemon is not answering. Never throws:
// the one caller is deciding whether to raise an alert and "unknown" simply means "don't".
async function getRestartPolicy(host, id) {
  try {
    const out = await run([...hostArgs(host), 'inspect', '--format', '{{.HostConfig.RestartPolicy.Name}}', id]);
    return out.trim() || null;
  } catch {
    return null;
  }
}

// Docker's defaults for a HEALTHCHECK that leaves a field out, which inspect reports as 0.
const HEALTHCHECK_DEFAULTS = { intervalMs: 30_000, timeoutMs: 30_000, startPeriodMs: 0, retries: 3 };
const HEALTHCHECK_OUTPUT_MAX = 4096;

function healthcheckCommand(test) {
  if (!Array.isArray(test) || !test.length) return null;
  if (test[0] === 'CMD-SHELL') return test.slice(1).join(' ');
  if (test[0] === 'CMD') return test.slice(1).join(' ');
  return null;
}

// The configured check and its last results (docker keeps five), newest first, or null when the
// container has no healthcheck (none set, or disabled with `NONE`). Durations in inspect are
// nanoseconds. Pure and exported for testing, like the other inspect parsing.
function parseHealthcheck(raw) {
  const cfg = raw?.Config?.Healthcheck || null;
  const state = raw?.State?.Health || null;
  const disabled = Array.isArray(cfg?.Test) && cfg.Test[0] === 'NONE';
  if (disabled || (!cfg && !state)) return null;
  const ms = (ns, fallback) => (typeof ns === 'number' && ns > 0 ? Math.round(ns / 1e6) : fallback);
  const output = (s) => {
    const text = String(s || '').trimEnd();
    return text.length > HEALTHCHECK_OUTPUT_MAX ? text.slice(0, HEALTHCHECK_OUTPUT_MAX) + '…' : text;
  };
  return {
    status: state?.Status || null,
    failingStreak: state?.FailingStreak || 0,
    command: healthcheckCommand(cfg?.Test),
    intervalMs: ms(cfg?.Interval, HEALTHCHECK_DEFAULTS.intervalMs),
    timeoutMs: ms(cfg?.Timeout, HEALTHCHECK_DEFAULTS.timeoutMs),
    startPeriodMs: ms(cfg?.StartPeriod, HEALTHCHECK_DEFAULTS.startPeriodMs),
    retries: cfg?.Retries > 0 ? cfg.Retries : HEALTHCHECK_DEFAULTS.retries,
    log: (state?.Log || [])
      .map((entry) => ({ start: entry.Start, end: entry.End, exitCode: entry.ExitCode, output: output(entry.Output) }))
      .reverse(),
  };
}

async function getContainerInspect(host, id) {
  const stdout = await run([...hostArgs(host), 'inspect', id]);
  const [raw] = JSON.parse(stdout);
  return {
    limits: parseResourceLimits(raw.HostConfig),
    healthcheck: parseHealthcheck(raw),
    createdAt: raw.Created,
    restartPolicy: raw.HostConfig?.RestartPolicy?.Name || 'no',
    restartMaxRetries: raw.HostConfig?.RestartPolicy?.MaximumRetryCount || 0,
    env: raw.Config?.Env || [],
    labels: raw.Config?.Labels || {},
    mounts: (raw.Mounts || []).map((m) => ({
      type: m.Type,
      source: m.Source,
      destination: m.Destination,
      rw: m.RW,
    })),
  };
}

// The most processes and the longest command line one `docker top` response carries - a container
// forking hundreds of workers, or one with an enormous argv, should not make the response unbounded.
const TOP_MAX_ROWS = 500;
const TOP_MAX_CELL = 1000;

// `docker top` prints a header then one whitespace-aligned row per process, and the last column
// (CMD) is the only one that may itself contain spaces - so a row is split into the header's column
// count minus one, with whatever remains as the last cell. Pure and exported for testing.
function parseTop(stdout) {
  const lines = String(stdout || '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.length);
  if (!lines.length) return { columns: [], rows: [], truncated: false };
  const columns = lines[0].trim().split(/\s+/);
  const rows = [];
  for (const line of lines.slice(1, TOP_MAX_ROWS + 1)) {
    const cells = [];
    let rest = line.trim();
    for (let i = 0; i < columns.length - 1; i++) {
      const m = /^(\S+)\s*/.exec(rest);
      if (!m) break;
      cells.push(m[1]);
      rest = rest.slice(m[0].length);
    }
    cells.push(rest);
    rows.push(cells.map((c) => (c.length > TOP_MAX_CELL ? c.slice(0, TOP_MAX_CELL) + '…' : c)));
  }
  return { columns, rows, truncated: lines.length - 1 > TOP_MAX_ROWS };
}

// The processes in one container, from the daemon's own `docker top`. Only for a running container
// - the CLI refuses otherwise, and that refusal is passed through for the route to recognise.
async function getContainerTop(host, id) {
  return parseTop(await run([...hostArgs(host), 'top', id]));
}

// Config.Env entries are "KEY=value" and routinely hold DB passwords and API keys. Masks the
// value while keeping the key, so a read-only viewer still sees which variables a container has
// without the endpoint handing out every secret on every host. An empty value stays visibly empty.
const ENV_MASK = '••••••';

function maskEnvValues(env) {
  return (env || []).map((entry) => {
    const idx = entry.indexOf('=');
    if (idx === -1) return entry;
    const value = entry.slice(idx + 1);
    return `${entry.slice(0, idx)}=${value ? ENV_MASK : ''}`;
  });
}

// What a viewer session gets from inspect: env values masked, and the healthcheck command left out -
// it is a command line like any other (`mysqladmin ping -p...`), which is why Processes is admin-only.
// The check's output stays: it is what the container printed, and viewers can read its logs.
function maskInspectForViewer(inspect) {
  const healthcheck = inspect.healthcheck ? { ...inspect.healthcheck, command: null, commandMasked: true } : null;
  return { ...inspect, env: maskEnvValues(inspect.env), envMasked: true, healthcheck };
}

// docker stop/restart wait out a 10s SIGTERM grace before SIGKILL - the same length as
// CMD_TIMEOUT_MS, so execFile could kill the CLI and report failure a moment before the stop
// actually completes daemon-side. Give action commands longer so a slow stop doesn't false-report.
const CONTAINER_ACTION_TIMEOUT_MS = 30_000;

async function containerAction(host, id, action) {
  if (!ALLOWED_ACTIONS.has(action)) {
    throw new Error(`Unsupported action: ${action}`);
  }
  await run([...hostArgs(host), action, id], CONTAINER_ACTION_TIMEOUT_MS);
}

function streamLogs(host, id, { tail = 200 } = {}) {
  return spawn('docker', [...hostArgs(host), 'logs', '-f', '--timestamps', '--tail', String(tail), id]);
}

// Same as streamLogs but without -f, for a one-shot download instead of a live tail.
function downloadLogs(host, id, { tail = 1000 } = {}) {
  return spawn('docker', [...hostArgs(host), 'logs', '--timestamps', '--tail', String(tail), id]);
}

// `docker logs --timestamps` prefixes every line with a fixed-width RFC3339 UTC stamp, so lines
// from the two streams sort correctly as plain strings.
const LOG_TS_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z) /;

// Keeps only the last `cap` lines pushed into it, in order. A ring rather than push/shift, since
// getLogsBefore pushes a whole log through it. `dropped` says older lines fell off the front.
function createTailBuffer(cap) {
  const ring = new Array(cap);
  let count = 0;
  return {
    push(line) {
      ring[count % cap] = line;
      count++;
    },
    lines() {
      if (count <= cap) return ring.slice(0, count);
      const head = count % cap;
      return [...ring.slice(head), ...ring.slice(0, head)];
    },
    get dropped() {
      return count > cap;
    },
  };
}

// Pure half of getLogsBefore: both streams' tails merged into one timeline by stamp, the inclusive
// cursor line dropped, and the newest `limit` kept. There is more history when a stream's buffer
// dropped older lines, or the merge had more than a page to choose from.
function mergeLogsBefore(outLines, errLines, before, limit, olderDropped = false) {
  const stamp = (l) => (LOG_TS_RE.exec(l) || [])[1] || '';
  const kept = [...outLines, ...errLines].filter((l) => {
    const ts = stamp(l);
    return !ts || ts < before;
  });
  if (errLines.length) kept.sort((a, b) => (stamp(a) < stamp(b) ? -1 : stamp(a) > stamp(b) ? 1 : 0));
  return { lines: kept.slice(-limit), more: olderDropped || kept.length > limit };
}

// Reading a large json-file log up to the cursor takes longer than an ordinary call's 10s.
const LOG_HISTORY_TIMEOUT_MS = 30_000;

// One page of history older than `before`. Not `--tail`: json-file applies it to the whole log
// before --until, so an older cursor came back empty. Reads the range, keeping each stream's last
// `limit + 1` lines (docs/architecture/server.md). Holds a run() slot while it reads.
async function getLogsBefore(host, id, { before, limit }) {
  await acquire();
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn('docker', [...hostArgs(host), 'logs', '--timestamps', '--until', before, id]);
      const bufs = { out: createTailBuffer(limit + 1), err: createTailBuffer(limit + 1) };
      const partial = { out: '', err: '' };
      let stderrText = '';
      let settled = false;
      const timer = setTimeout(
        () => finish(Object.assign(new Error('timed out reading log history'), { timedOut: true })),
        LOG_HISTORY_TIMEOUT_MS
      );

      function finish(err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) child.kill();
        if (err) return reject(err);
        resolve(mergeLogsBefore(bufs.out.lines(), bufs.err.lines(), before, limit, bufs.out.dropped || bufs.err.dropped));
      }

      const take = (key) => (chunk) => {
        // stderr is also the container's own stderr, so only its tail is kept for an error message.
        if (key === 'err') stderrText = (stderrText + chunk).slice(-4096);
        const parts = (partial[key] + chunk).split('\n');
        partial[key] = parts.pop();
        for (const part of parts) if (part.length) bufs[key].push(part);
      };
      child.stdout.setEncoding('utf8').on('data', take('out'));
      child.stderr.setEncoding('utf8').on('data', take('err'));
      child.on('error', (err) => finish(err));
      child.on('close', (code) => {
        for (const key of ['out', 'err']) if (partial[key].length) bufs[key].push(partial[key]);
        if (code) return finish(Object.assign(new Error(stderrText.trim() || `docker logs exited ${code}`), { stderr: stderrText }));
        finish();
      });
    });
  } finally {
    release();
  }
}

// Pure half of getLogsAfter: each stream is already in order, so the first `limit` lines overall
// are among the first `limit` of each. Merged by stamp, with --since's inclusive cursor dropped.
function mergeLogsAfter(outLines, errLines, after, limit) {
  const stamp = (l) => (LOG_TS_RE.exec(l) || [])[1] || '';
  const kept = [...outLines, ...errLines].filter((l) => {
    const ts = stamp(l);
    return !ts || ts > after;
  });
  if (errLines.length) kept.sort((a, b) => (stamp(a) < stamp(b) ? -1 : stamp(a) > stamp(b) ? 1 : 0));
  return { lines: kept.slice(0, limit), more: kept.length >= limit };
}

// One page of history newer than `after`. `docker logs` has no way to take the *first* N lines of a
// range, so this reads the stream and kills it once both ends have `limit` (+1 for the inclusive
// cursor) lines - memory stays bounded however much log lies ahead.
function getLogsAfter(host, id, { after, limit }) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', [...hostArgs(host), 'logs', '--timestamps', '--since', after, id]);
    const cap = limit + 1;
    const lines = { out: [], err: [] };
    const partial = { out: '', err: '' };
    let stderrText = '';
    let settled = false;
    let stoppedByUs = false;
    let graceTimer = null;
    const stop = () => {
      stoppedByUs = true;
      finish();
    };
    const timer = setTimeout(() => finish(Object.assign(new Error('timed out reading log history'), { timedOut: true })), CMD_TIMEOUT_MS);

    function finish(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (err) return reject(err);
      resolve(mergeLogsAfter(lines.out, lines.err, after, limit));
    }

    const take = (key) => (chunk) => {
      if (key === 'err') stderrText += chunk;
      partial[key] += chunk;
      const parts = partial[key].split('\n');
      partial[key] = parts.pop();
      for (const part of parts) if (part.length && lines[key].length < cap) lines[key].push(part);
      if (lines[key].length < cap) return;
      // One end is full; the other gets a short grace to deliver anything that sorts earlier,
      // since a quiet stream (usually stderr) would otherwise never reach `cap` at all.
      if (lines.out.length >= cap && lines.err.length >= cap) return stop();
      if (!graceTimer) graceTimer = setTimeout(stop, 300);
    };
    child.stdout.setEncoding('utf8').on('data', take('out'));
    child.stderr.setEncoding('utf8').on('data', take('err'));
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      for (const key of ['out', 'err']) if (partial[key].length && lines[key].length < cap) lines[key].push(partial[key]);
      // stderr doubles as the container's own stderr, so it only means "the command failed" when
      // the exit is non-zero and we were not the one who ended it.
      if (code && !stoppedByUs)
        return finish(Object.assign(new Error(stderrText.trim() || `docker logs exited ${code}`), { stderr: stderrText }));
      finish();
    });
  });
}

// Matched against the message only, with ANSI colour codes stripped - a search for "2026" must not
// hit every line's own stamp, and a coloured "ERROR" is "\x1b[31mERROR" in the raw text. `needle`
// arrives lowercased: plain case-insensitive substring, like every other filter box in the app.
// eslint-disable-next-line no-control-regex
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;
function logLineMatches(line, needle) {
  const body = line.replace(LOG_TS_RE, '');
  const plain = body.includes('\x1b[') ? body.replace(ANSI_SGR_RE, '') : body;
  return plain.toLowerCase().includes(needle);
}

// Scans one container's log since `since` for `query`, keeping the newest `limit` matches. Stops at
// `deadline` (epoch ms, so time queued for a run() slot counts too) and returns what it found rather
// than failing, so one huge log can't sink a compose-wide search. Holds a slot while it reads.
async function searchLogs(host, id, { since, query, limit, deadline }) {
  const needle = query.toLowerCase();
  await acquire();
  try {
    if (deadline - Date.now() <= 0) return { lines: [], matched: 0, timedOut: true };
    return await new Promise((resolve, reject) => {
      const child = spawn('docker', [...hostArgs(host), 'logs', '--timestamps', '--since', since, id]);
      const bufs = { out: createTailBuffer(limit), err: createTailBuffer(limit) };
      const partial = { out: '', err: '' };
      let matched = 0;
      let stderrText = '';
      let settled = false;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        finish();
      }, deadline - Date.now());

      function finish(err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) child.kill();
        if (err) return reject(err);
        const stamp = (l) => (LOG_TS_RE.exec(l) || [])[1] || '';
        const lines = [...bufs.out.lines(), ...bufs.err.lines()].sort((a, b) => (stamp(a) < stamp(b) ? -1 : stamp(a) > stamp(b) ? 1 : 0));
        resolve({ lines: lines.slice(-limit), matched, timedOut });
      }

      const scan = (key, line) => {
        if (!line.length || !logLineMatches(line, needle)) return;
        matched++;
        bufs[key].push(line);
      };
      const take = (key) => (chunk) => {
        if (key === 'err') stderrText = (stderrText + chunk).slice(-4096);
        const parts = (partial[key] + chunk).split('\n');
        partial[key] = parts.pop();
        for (const part of parts) scan(key, part);
      };
      child.stdout.setEncoding('utf8').on('data', take('out'));
      child.stderr.setEncoding('utf8').on('data', take('err'));
      child.on('error', (err) => finish(err));
      child.on('close', (code) => {
        if (timedOut) return;
        for (const key of ['out', 'err']) scan(key, partial[key]);
        if (code) return finish(Object.assign(new Error(stderrText.trim() || `docker logs exited ${code}`), { stderr: stderrText }));
        finish();
      });
    });
  } finally {
    release();
  }
}

// Pure half of the compose-wide search route: every container's matches on one timeline, newest
// `limit` kept. Per-container failures and timeouts are reported beside the matches, not thrown.
function mergeLogSearch(results, limit) {
  const stamp = (m) => (LOG_TS_RE.exec(m.line) || [])[1] || '';
  const all = [];
  const failed = [];
  const timedOut = [];
  let matched = 0;
  for (const r of results) {
    if (r.error) {
      failed.push({ containerId: r.containerId, containerName: r.containerName, error: r.error });
      continue;
    }
    if (r.timedOut) timedOut.push(r.containerName);
    matched += r.matched;
    for (const line of r.lines) all.push({ containerId: r.containerId, containerName: r.containerName, line });
  }
  all.sort((a, b) => (stamp(a) < stamp(b) ? -1 : stamp(a) > stamp(b) ? 1 : 0));
  return { matches: all.slice(-limit), matched, truncated: matched > Math.min(all.length, limit), failed, timedOut };
}

// `since` (unix ms) becomes docker's fractional unix seconds. No option keeps the argv unchanged.
function eventsArgs(host, { since } = {}) {
  const args = [...hostArgs(host), 'events', '--format', '{{json .}}'];
  if (Number.isFinite(since) && since > 0) args.push('--since', (since / 1000).toFixed(3));
  return args;
}

function streamEvents(host, options) {
  return spawn('docker', eventsArgs(host, options));
}

// The streaming form of `docker stats`: one long-lived process per host that reprints every
// running container roughly twice a second, instead of a fresh 1.3-2.0s process every 5s poll.
// Deliberately outside run()'s semaphore, same as streamEvents/streamLogs - the whole point is
// that it stops holding one of MAX_CONCURRENT slots for a third of every poll interval.
function streamStats(host) {
  return spawn('docker', [...hostArgs(host), 'stats', '--format', '{{json .}}']);
}

// `docker system df` deduplicates shared image layers by walking the whole overlay2 tree, so it
// gets its own much longer timeout - it is not in the same cost class as any other call here.
// **How much longer depends on the storage, not on the number of images**: measured on the same
// 32-image host, sub-second on native Linux against ~40-75s on WSL2/Docker Desktop, where the
// layers live on a virtual disk behind a 9p/virtiofs hop and every `stat` pays for it. The old
// 30s was picked on Linux and meant this call could never once succeed on WSL2 - the Disk panel
// was permanently empty and a heavyweight process was spawned and killed every 60s forever. Note
// the 40-75s spread across runs on one host: no fixed value is reliably right, which is why
// metricsCollector also backs off on failure rather than trusting this number alone.
const DISK_USAGE_TIMEOUT_MS = Number(process.env.DISK_USAGE_TIMEOUT_MS) || 120_000;

// A malformed/truncated line is skipped rather than thrown, same as getStats/parseStatsLine below
// - one bad row losing the whole disk-usage read would otherwise blank the Disk panel over a
// single line, not just the row it actually came from.
async function getDiskUsage(host) {
  const stdout = await run([...hostArgs(host), 'system', 'df', '--format', '{{json .}}'], DISK_USAGE_TIMEOUT_MS);
  const rows = [];
  for (const line of stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)) {
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* skip a malformed row rather than losing the whole read */
    }
  }
  return rows.map((r) => ({
    type: r.Type,
    total: r.TotalCount,
    active: r.Active,
    size: r.Size,
    reclaimable: r.Reclaimable,
  }));
}

// `docker system df -v`'s parsed JSON -> a clean, largest-first (what you'd prune) per-image
// list. Kept pure and separate from getDiskUsageImages so it's unit-testable without mocking
// child_process, same as the other CLI-output parsers in this file.
function parseDiskUsageImages(data) {
  const images = (data && data.Images) || [];
  return images
    .map((r) => ({
      id: (r.ID || '').replace(/^sha256:/, '').slice(0, 12),
      repository: r.Repository && r.Repository !== '<none>' ? r.Repository : null,
      tag: r.Tag && r.Tag !== '<none>' ? r.Tag : null,
      size: r.Size,
      sharedSize: r.SharedSize,
      uniqueSize: r.UniqueSize,
      containers: parseInt(r.Containers, 10) || 0,
      createdSince: r.CreatedSince,
    }))
    .sort((a, b) => parseByteString(b.size) - parseByteString(a.size));
}

// The -v form returns a per-image breakdown instead of just the aggregate type rows above -
// fetched on demand (HostCard's Images disclosure), not the regular disk-usage poll, since
// walking every image's layer sizes is extra work nobody needs unless they open the list.
async function getDiskUsageImages(host) {
  const stdout = await run([...hostArgs(host), 'system', 'df', '-v', '--format', '{{json .}}'], DISK_USAGE_TIMEOUT_MS);
  return parseDiskUsageImages(JSON.parse(stdout.trim()));
}

// The Resources tab's images and volumes, from the same `system df -v` document. Unused means no
// container at all references it, stopped ones included (`Containers`/`Links` count both).
function parseInventoryDf(data) {
  const images = parseDiskUsageImages(data).map((img) => ({
    ...img,
    sizeBytes: parseByteString(img.size),
    uniqueBytes: parseByteString(img.uniqueSize),
    dangling: !img.repository,
    unused: img.containers === 0,
  }));
  const volumes = ((data && data.Volumes) || [])
    .map((v) => {
      const labels = parseLabels(v.Labels);
      const links = parseInt(v.Links, 10) || 0;
      return {
        name: v.Name,
        driver: v.Driver || null,
        size: v.Size && v.Size !== 'N/A' ? v.Size : null,
        sizeBytes: v.Size && v.Size !== 'N/A' ? parseByteString(v.Size) : null,
        containers: links,
        anonymous: 'com.docker.volume.anonymous' in labels,
        composeProject: labels['com.docker.compose.project'] || null,
        unused: links === 0,
      };
    })
    .sort((a, b) => parseByteString(b.size) - parseByteString(a.size));
  const cacheRows = (data && data.BuildCache) || [];
  const buildCache = {
    count: cacheRows.length,
    sizeBytes: cacheRows.reduce((sum, r) => sum + parseByteString(r.Size), 0),
    reclaimableBytes: cacheRows.filter((r) => String(r.InUse) !== 'true').reduce((sum, r) => sum + parseByteString(r.Size), 0),
  };
  return { images, volumes, buildCache };
}

// Networks docker (or podman, or swarm) creates itself. They are never "unused" - removing them
// isn't something a user does - so they are flagged builtin instead.
const BUILTIN_NETWORKS = new Set(['bridge', 'host', 'none', 'podman', 'docker_gwbridge', 'ingress']);

// `docker network ls --format '{{json .}}'`, one object per line; a malformed line is skipped.
function parseNetworkLs(stdout) {
  const out = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!r || typeof r.Name !== 'string') continue;
    const labels = parseLabels(r.Labels);
    out.push({
      id: (r.ID || '').slice(0, 12),
      name: r.Name,
      driver: r.Driver || null,
      scope: r.Scope || null,
      internal: String(r.Internal) === 'true',
      composeProject: labels['com.docker.compose.project'] || null,
      builtin: BUILTIN_NETWORKS.has(r.Name),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function getInventoryDf(host) {
  const stdout = await run([...hostArgs(host), 'system', 'df', '-v', '--format', '{{json .}}'], DISK_USAGE_TIMEOUT_MS);
  return parseInventoryDf(JSON.parse(stdout.trim()));
}

async function getNetworks(host) {
  return parseNetworkLs(await run([...hostArgs(host), 'network', 'ls', '--format', '{{json .}}']));
}

module.exports = {
  inspectFound,
  parseContainerImages,
  getContainerImages,
  parseImageRepoDigests,
  getImageRepoDigests,
  checkHost,
  testHostConnection,
  forgetHost,
  listContainers,
  containerAction,
  streamLogs,
  downloadLogs,
  getLogsBefore,
  getLogsAfter,
  createTailBuffer,
  mergeLogsBefore,
  mergeLogsAfter,
  searchLogs,
  logLineMatches,
  mergeLogSearch,
  LOG_TS_RE,
  streamEvents,
  eventsArgs,
  streamStats,
  getStats,
  statsRowToSample,
  parseStatsLine,
  getTopology,
  getTopologyMeta,
  refreshIconHints,
  setIconHints,
  rememberHostInfo,
  manualEdges,
  iconOverrideFromLabel,
  urlFromLabel,
  iconHintFor,
  parseIconHints,
  runtimeHintFromEnv,
  getHostInfo,
  getDiskUsage,
  getDiskUsageImages,
  parseDiskUsageImages,
  parseInventoryDf,
  parseNetworkLs,
  getInventoryDf,
  getNetworks,
  BUILTIN_NETWORKS,
  cachedHostInfo,
  containerCounts,
  getContainerInspect,
  getContainerStatus,
  isSshHost,
  engineFromComponents,
  hostEngine,
  markHealthDirty,
  trackedHealth,
  parseHealthStatuses,
  healthTransitions,
  refreshPodmanHealth,
  parseResourceLimits,
  getRestartPolicy,
  getContainerTop,
  parseTop,
  maskEnvValues,
  maskInspectForViewer,
  parseHealthcheck,
  parseByteString,
  parseMemUsedBytes,
  parseLabels,
  parseHealth,
  parseNetworks,
  networkEdges,
  dependsOnEdges,
  customDependsOnEdges,
  parseMountsList,
  splitCombinedTopologyPs,
  BYTE_UNIT_MULT,
  computeRate,
  computeIoRates,
  dockerCommandError,
  poolStats,
  lastCheckError,
  noteHostFailure,
  noteHostReachable,
  // Exported so index.js can reject a bad :action at the route rather than retyping the set - the
  // check below is the last line of defence, but by then the audit row and log line already exist.
  ALLOWED_ACTIONS,
  DISK_USAGE_TIMEOUT_MS,
  CONTAINER_ACTION_TIMEOUT_MS,
  MAX_QUEUE_WAIT_MS,
};
