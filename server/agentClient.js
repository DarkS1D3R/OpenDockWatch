const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const docker = require('./docker');
const hosts = require('./hosts');
const secrets = require('./secrets');
const logger = require('./logger');

// The agent half of hostDriver: every function returns what docker.js returns for the same name.
// Design and the choices below: docs/architecture/server.md#agent-hosts-on-the-central.
const API_PREFIX = '/api/agent/v1';
const SUPPORTED_API_VERSION = 1;
const CONTAINER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const IMAGE_ID_RE = /^(sha256:)?[0-9a-f]{12,64}$/;
const IDS_PER_REQUEST = 500;
const RATE_FIELDS = ['netRxRate', 'netTxRate', 'blockReadRate', 'blockWriteRate'];

// Mutable so a test can shrink them; nothing else writes it.
const limits = {
  requestTimeoutMs: 10_000,
  slowRequestTimeoutMs: 60_000,
  maxConcurrent: 6,
  maxLogConcurrent: 3,
  maxQueueWaitMs: 15_000,
  metaTtlMs: 5 * 60_000,
  eventIdleMs: 90_000,
  logIdleMs: 90_000,
  downloadIdleMs: 120_000,
  logSearchSlackMs: 10_000,
  pendingPollMs: 2_000,
  pendingMaxMs: 5 * 60_000,
  maxBodyBytes: 32 * 1024 * 1024,
  // Longer than the agent's own budget for one action (its docker call plus queue wait), so it answers first.
  actionTimeoutMs: docker.CONTAINER_ACTION_TIMEOUT_MS + docker.MAX_QUEUE_WAIT_MS + 3_000,
  maxActionConcurrent: 4,
};

const states = new Map(); // hostId -> per-host connection state

function agentError(message, extra = {}) {
  return Object.assign(new Error(message), extra);
}

function newState(id, parsed) {
  const url = new URL(parsed.url);
  const Agent = url.protocol === 'https:' ? https.Agent : http.Agent;
  return {
    id,
    base: parsed.url,
    url,
    transport: url.protocol === 'https:' ? https : http,
    // Both pools share this agent, so it must fit them together or a queued request times out in the socket queue.
    agent: new Agent({ keepAlive: true, maxSockets: limits.maxConcurrent + limits.maxLogConcurrent + 2 }),
    // Actions never reuse a socket: a stale keep-alive reset on a POST would leave its outcome ambiguous.
    actionAgent: new Agent({ keepAlive: false }),
    pools: {
      actions: { active: 0, queue: [], max: () => limits.maxActionConcurrent },
      main: { active: 0, queue: [], max: () => limits.maxConcurrent },
      logs: { active: 0, queue: [], max: () => limits.maxLogConcurrent },
    },
    meta: null,
    metaPromise: null,
    lastError: null,
    lastEventTs: 0,
  };
}

function stateFor(host) {
  const parsed = hosts.parseAgentUrl(host.agentUrl);
  if (parsed.error) throw agentError(`host "${host.id}": ${parsed.error}`, { code: 'EAGENTURL' });
  const insecure = hosts.insecureTransportError(parsed.url, host.allowInsecure);
  if (insecure) throw agentError(`host "${host.id}": ${insecure}`, { code: 'EINSECURE' });
  let state = states.get(host.id);
  if (state && state.base !== parsed.url) {
    state.agent.destroy();
    state.actionAgent.destroy();
    state = null;
  }
  if (!state) {
    state = newState(host.id, parsed);
    states.set(host.id, state);
  }
  return state;
}

// Two pools per host: polls and data calls in 'main', history and search in 'logs', so a slow
// log scan can never leave the poll waiting out its queue and raise a false host-unreachable.
function acquire(state, poolName = 'main') {
  const pool = state.pools[poolName];
  if (pool.active < pool.max()) {
    pool.active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        pool.queue.splice(pool.queue.indexOf(waiter), 1);
        reject(
          agentError(`agent at ${state.url.host} is busy: ${pool.max()} ${poolName === 'logs' ? 'log ' : ''}requests already in flight`, {
            timedOut: true,
          })
        );
      }, limits.maxQueueWaitMs),
    };
    pool.queue.push(waiter);
  });
}

function release(state, poolName = 'main') {
  const pool = state.pools[poolName];
  const next = pool.queue.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve();
  } else {
    pool.active = Math.max(0, pool.active - 1);
  }
}

// Certificate verification is never relaxed (no rejectUnauthorized, no checkServerIdentity): see server.md#agent-transport.
const CERT_TEXT = {
  DEPTH_ZERO_SELF_SIGNED_CERT: 'self-signed certificate',
  SELF_SIGNED_CERT_IN_CHAIN: 'self-signed certificate in the chain',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'unable to verify the certificate chain',
  UNABLE_TO_GET_ISSUER_CERT: 'unknown certificate issuer',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'unknown certificate issuer',
  CERT_HAS_EXPIRED: 'certificate has expired',
  CERT_NOT_YET_VALID: 'certificate is not yet valid',
  CERT_REVOKED: 'certificate was revoked',
  CERT_UNTRUSTED: 'certificate is not trusted',
  HOSTNAME_MISMATCH: 'certificate does not match the host name',
  ERR_TLS_CERT_ALTNAME_INVALID: 'certificate does not match the host name',
};

const NETWORK_TEXT = {
  ECONNREFUSED: 'connection refused',
  ENOTFOUND: 'host name not found',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  ECONNRESET: 'connection reset',
  ETIMEDOUT: 'connection timed out',
  EPROTO: 'TLS handshake failed',
};

function networkError(state, err) {
  const code = err.code || '';
  if (CERT_TEXT[code]) {
    return agentError(
      `agent at ${state.url.host}: the agent's certificate is not trusted (${CERT_TEXT[code]}): put the agent behind a reverse proxy with a CA-signed certificate, or add your private CA with NODE_EXTRA_CA_CERTS`,
      { code, transport: true, certificate: true }
    );
  }
  const text = NETWORK_TEXT[code] || (code.startsWith('ERR_TLS') || code.includes('CERT') ? `TLS error (${err.message})` : err.message);
  return agentError(`agent at ${state.url.host}: ${text}${NETWORK_TEXT[code] ? ` (${code})` : ''}`, { code, transport: true });
}

function statusError(state, pathname, status, body) {
  const detail = body && typeof body.error === 'string' ? body.error : null;
  const where = `agent at ${state.url.host}`;
  if (status === 401)
    return agentError(`${where} rejected the token (401): it is invalid, revoked or belongs to another agent`, { status, code: 'E401' });
  if (status === 403) return agentError(`${where} refused ${pathname} (403): the token's scope is too low`, { status });
  if (status === 404 && pathname === '/info') {
    return agentError(`${where} has no agent API (404): set AGENT_ENABLED=true there, and check the port and any proxy path`, { status });
  }
  if (status === 429) return agentError(`${where} is rate limiting this central (429)${detail ? `: ${detail}` : ''}`, { status });
  // A 504 from anyone, or a 5xx without the agent's own JSON error (a proxy's page), leaves an action's outcome open.
  const ambiguous = status === 504 || (status >= 500 && !detail);
  return agentError(`${where} answered ${status}${detail ? `: ${detail}` : ''}`, { status, stderr: detail || undefined, ambiguous });
}

// One GET, bounded in time and size. Never follows a redirect: a 3xx is an error, so the token cannot
// be sent anywhere the admin did not enter. Resolves { status, body }; rejects on transport failure.
function rawGet(state, token, pathname, query, timeoutMs, { method = 'GET', actor = null } = {}) {
  return new Promise((resolve, reject) => {
    const search = query ? `?${new URLSearchParams(query)}` : '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const req = state.transport.request(
      {
        hostname: state.url.hostname.replace(/^\[|\]$/g, ''),
        port: state.url.port,
        path: `${API_PREFIX}${pathname}${search}`,
        method,
        agent: method === 'GET' ? state.agent : state.actionAgent,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'User-Agent': 'OpenDockWatch-central',
          ...(actor ? { 'X-ODW-Actor': actor } : {}),
          ...(method === 'GET' ? {} : { 'Content-Length': '0' }),
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          return finish(
            reject,
            agentError(`agent at ${state.url.host} answered a redirect (${res.statusCode}); redirects are never followed`)
          );
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > limits.maxBodyBytes) {
            finish(reject, agentError(`agent at ${state.url.host} sent more than ${limits.maxBodyBytes} bytes`, { ambiguous: true }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body = null;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            if (res.statusCode < 300)
              return finish(reject, agentError(`agent at ${state.url.host} sent a reply that is not JSON`, { ambiguous: true }));
          }
          finish(resolve, { status: res.statusCode, body });
        });
        res.on('error', (err) => finish(reject, networkError(state, err)));
      }
    );
    const timer = setTimeout(() => {
      finish(
        reject,
        agentError(`agent at ${state.url.host} did not answer ${pathname} within ${timeoutMs}ms`, {
          timedOut: true,
          transport: true,
          sent: true,
        })
      );
      req.destroy();
    }, timeoutMs);
    req.on('error', (err) => finish(reject, networkError(state, err)));
    req.end();
  });
}

// What reachability bookkeeping sees. Only "could not talk to the agent" counts as a failure; a 4xx
// from a live agent about one container does not, and the collector decides the rest from its poll.
function track(host, err) {
  if (host.draft) return undefined;
  if (!err) return docker.noteHostReachable(host.id);
  if (err.transport || err.status === 401 || err.code === 'EAGENTVERSION') docker.noteHostFailure(host.id, err);
  return undefined;
}

async function send(host, state, token, pathname, { query, timeoutMs = limits.requestTimeoutMs, pool = 'main', method, actor } = {}) {
  await acquire(state, pool);
  let res;
  try {
    res = await rawGet(state, token, pathname, query, timeoutMs, { method, actor });
  } catch (err) {
    state.meta = null;
    state.lastError = err.message;
    // A slow action timing out says nothing about the host's reachability; the poll decides that.
    if (!(method === 'POST' && err.timedOut)) track(host, err);
    throw err;
  } finally {
    release(state, pool);
  }
  if (res.status >= 300) {
    const err = statusError(state, pathname, res.status, res.body);
    if (res.status === 401) state.meta = null;
    state.lastError = err.message;
    track(host, err);
    throw err;
  }
  return res;
}

// /info then /token once per metaTtlMs: the version check and the scope the UI caps itself by.
// Shared by concurrent callers, and cleared by any failure so an upgraded agent is re-checked.
function ensureCompatible(host, state, token) {
  if (state.meta && Date.now() - state.meta.checkedAt < limits.metaTtlMs) return Promise.resolve(state.meta);
  if (!state.metaPromise) {
    const current = (async () => {
      const info = (await send(host, state, token, '/info')).body || {};
      if (info.apiVersion !== SUPPORTED_API_VERSION) {
        const err = agentError(
          `agent at ${state.url.host} speaks API version ${info.apiVersion} but this OpenDockWatch speaks version ${SUPPORTED_API_VERSION}; upgrade the older side`,
          { code: 'EAGENTVERSION' }
        );
        state.lastError = err.message;
        track(host, err);
        throw err;
      }
      const tokenInfo = (await send(host, state, token, '/token')).body || {};
      state.meta = {
        agentVersion: info.agentVersion || null,
        apiVersion: info.apiVersion,
        capabilities: Array.isArray(info.capabilities) ? info.capabilities : [],
        engine: info.engine || null,
        scope: tokenInfo.scope || null,
        tokenName: tokenInfo.name || null,
        checkedAt: Date.now(),
      };
      state.lastError = null;
      return state.meta;
    })();
    state.metaPromise = current;
    const clear = () => {
      if (state.metaPromise === current) state.metaPromise = null;
    };
    current.then(clear, clear);
  }
  return state.metaPromise;
}

// An agent that predates a feature does not list it in /info; say so instead of failing on a 404.
function requireCapability(meta, capability) {
  if (!meta.capabilities.includes(capability)) {
    throw agentError(`this agent's version does not serve ${capability}; upgrade it`, { code: 'ECAPABILITY', capability });
  }
}

async function get(host, pathname, options = {}) {
  const state = stateFor(host);
  const token = secrets.getToken(host.id);
  const meta = await ensureCompatible(host, state, token);
  if (options.needs) requireCapability(meta, options.needs);
  const res = await send(host, state, token, pathname, options);
  track(host, null);
  return res;
}

// The cached agent facts for the Hosts list and overview: null before the first contact.
function getMeta(hostId) {
  const state = states.get(hostId);
  if (!state) return null;
  return { ...(state.meta || {}), error: state.lastError };
}

// getMeta in the names the browser gets: agent version, API version, the token's scope and the last error.
function getFacts(hostId) {
  const meta = getMeta(hostId) || {};
  return {
    version: meta.agentVersion || null,
    apiVersion: meta.apiVersion || null,
    scope: meta.scope || null,
    engine: meta.engine || null,
    capabilities: meta.capabilities || null,
    error: meta.error || null,
  };
}

function forgetHost(hostId) {
  const state = states.get(hostId);
  if (!state) return;
  states.delete(hostId);
  for (const pool of Object.values(state.pools)) {
    for (const waiter of pool.queue.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(agentError(`host "${hostId}" was removed or changed while this request waited`));
    }
  }
  state.agent.destroy();
  state.actionAgent.destroy();
}

function cidPath(id, suffix) {
  if (typeof id !== 'string' || !CONTAINER_ID_RE.test(id)) throw agentError(`invalid container id "${String(id).slice(0, 40)}"`);
  return `/containers/${encodeURIComponent(id)}/${suffix}`;
}

// Keeps asking while the agent answers 202 (still measuring), as inventory.js's background refresh expects a promise.
async function getWhenReady(host, pathname) {
  const deadline = Date.now() + limits.pendingMaxMs;
  for (;;) {
    const res = await get(host, pathname, { timeoutMs: limits.slowRequestTimeoutMs });
    if (res.status !== 202) return res.body;
    if (Date.now() >= deadline) throw agentError(`agent at ${host.agentUrl} is still measuring ${pathname} after ${limits.pendingMaxMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, limits.pendingPollMs));
  }
}

async function listContainers(host) {
  const rows = (await get(host, '/containers')).body;
  const hints = new Map();
  const out = rows.map(({ iconHint, ...row }) => {
    if (iconHint) hints.set(String(row.id).slice(0, 12), iconHint);
    return row;
  });
  docker.setIconHints(host.id, hints);
  return out;
}

async function getStats(host) {
  const stats = (await get(host, '/stats')).body;
  const out = {};
  for (const [id, sample] of Object.entries(stats)) {
    const copy = { ...sample };
    for (const field of RATE_FIELDS) delete copy[field];
    out[id] = copy;
  }
  return out;
}

// The stats stream has no remote form: this inert child never prints, so statsWatcher holds no samples
// and the collector falls back to getStats every poll.
function inertChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {
    setImmediate(() => child.emit('close', null));
  };
  return child;
}

async function getHostInfo(host) {
  const info = (await get(host, '/host-info')).body;
  docker.rememberHostInfo(host.id, info);
  return info;
}

async function checkHost(host) {
  try {
    const { reachable } = (await get(host, '/check')).body;
    if (!reachable) {
      docker.noteHostFailure(host.id, agentError(`agent at ${host.agentUrl} is reachable but its Docker daemon is not`));
      return false;
    }
    return true;
  } catch (err) {
    docker.noteHostFailure(host.id, err);
    return false;
  }
}

// Throws the real reason (token, scope, version, network) for Settings > Hosts. Resolves the agent facts.
async function testHostConnection(host) {
  const state = stateFor(host);
  const token = secrets.getToken(host.id);
  state.meta = null;
  const meta = await ensureCompatible(host, state, token);
  const { reachable } = (await send(host, state, token, '/check')).body;
  if (!reachable) throw agentError(`agent at ${state.url.host} answered, but its Docker daemon is not reachable`);
  track(host, null);
  return meta;
}

// Tests an unsaved address and token (Settings > Hosts, before Save). A throwaway state, never put in
// `states`, and `draft` keeps it out of reachability bookkeeping; the token goes only to that address.
async function testDraftConnection(agentUrl, token, { allowInsecure = false } = {}) {
  const parsed = hosts.parseAgentUrl(agentUrl);
  if (parsed.error) throw agentError(parsed.error, { code: 'EAGENTURL' });
  const insecure = hosts.insecureTransportError(parsed.url, allowInsecure);
  if (insecure) throw agentError(insecure, { code: 'EINSECURE' });
  const state = newState('(draft)', parsed);
  const host = { id: '(draft)', draft: true, agentUrl: parsed.url };
  try {
    const meta = await ensureCompatible(host, state, token);
    const { reachable } = (await send(host, state, token, '/check')).body;
    if (!reachable) throw agentError(`agent at ${state.url.host} answered, but its Docker daemon is not reachable`);
    return meta;
  } finally {
    state.agent.destroy();
  }
}

async function getContainerStatus(host, id) {
  try {
    return (await get(host, cidPath(id, 'status'))).body;
  } catch {
    return null;
  }
}

async function getRestartPolicy(host, id) {
  try {
    return (await get(host, cidPath(id, 'restart-policy'))).body;
  } catch {
    return null;
  }
}

async function getContainerInspect(host, id) {
  return (await get(host, cidPath(id, 'inspect'))).body;
}

async function getContainerTop(host, id) {
  return (await get(host, cidPath(id, 'top'))).body;
}

async function getDiskUsage(host) {
  const { rows, error } = (await get(host, '/disk-usage', { timeoutMs: limits.slowRequestTimeoutMs })).body;
  if (error && !rows.length) throw agentError(error);
  return rows;
}

async function getDiskUsageImages(host) {
  return (await get(host, '/disk-usage/images', { timeoutMs: limits.slowRequestTimeoutMs })).body;
}

const getInventoryDf = (host) => getWhenReady(host, '/inventory/df');
const getNetworks = (host) => getWhenReady(host, '/networks');

async function getTopologyMeta(host) {
  return (await get(host, '/topology-meta')).body;
}

// The agent's edges minus its own manual ones: this central's host.edges are the ones that apply.
async function getTopology(host) {
  const { nodes, edges } = (await get(host, '/topology')).body;
  return { nodes, edges: [...edges.filter((e) => e.kind !== 'manual'), ...docker.manualEdges(nodes, host.edges)] };
}

async function idMap(host, pathname, ids, idRe) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += IDS_PER_REQUEST) {
    const chunk = ids.slice(i, i + IDS_PER_REQUEST);
    if (!chunk.every((id) => typeof id === 'string' && idRe.test(id))) throw agentError('invalid id in request');
    const body = (await get(host, pathname, { query: { ids: chunk.join(',') } })).body;
    for (const [key, value] of Object.entries(body)) out.set(key, value);
  }
  return out;
}

const getContainerImages = (host, ids) => idMap(host, '/images', ids, CONTAINER_ID_RE);
const getImageRepoDigests = (host, ids) => idMap(host, '/repo-digests', ids, IMAGE_ID_RE);

// Podman health and icon hints are the agent's own work, shipped in its rows and events.
async function refreshIconHints() {}
async function refreshPodmanHealth() {}

// One POST, never retried. A timeout, a reset or a gateway error after the request left means it may have run.
async function post(host, pathname, { timeoutMs, actor, needs }) {
  const state = stateFor(host);
  const token = secrets.getToken(host.id);
  const meta = await ensureCompatible(host, state, token);
  requireCapability(meta, needs);
  try {
    const res = await send(host, state, token, pathname, { method: 'POST', pool: 'actions', timeoutMs, actor });
    track(host, null);
    return res;
  } catch (err) {
    if (err.sent || err.ambiguous || err.code === 'ECONNRESET') {
      throw agentError(`agent at ${state.url.host} did not confirm the action; the result is unknown, check the container's state`, {
        resultUnknown: true,
      });
    }
    throw err;
  }
}

const ACTION_CAPABILITY_HINT = "this agent's version does not run actions; upgrade it";

async function withActionsCapability(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err.code === 'ECAPABILITY') throw agentError(ACTION_CAPABILITY_HINT, { code: 'ECAPABILITY' });
    throw err;
  }
}

// `actor` is the central user, sent as X-ODW-Actor for the agent's audit row (information, not authentication).
async function containerAction(host, id, action, { actor } = {}) {
  await withActionsCapability(() => post(host, cidPath(id, action), { timeoutMs: limits.actionTimeoutMs, actor, needs: 'actions' }));
}

// Worst case one container per level, a batch each; the agent answers first by sizing the same way plus slack.
function composeTimeoutMs(containerCount) {
  return Math.max(60_000, containerCount * (docker.CONTAINER_ACTION_TIMEOUT_MS + docker.MAX_QUEUE_WAIT_MS)) + 10_000;
}

// The whole group in one call, so the agent can run its own script. Resolves { status, body } (200 or 202).
async function composeGroupAction(host, project, action, { actor, containerCount = 1 } = {}) {
  const res = await withActionsCapability(() =>
    post(host, `/compose/${encodeURIComponent(project)}/${encodeURIComponent(action)}`, {
      timeoutMs: composeTimeoutMs(containerCount),
      actor,
      needs: 'actions',
    })
  );
  return { status: res.status, body: res.body };
}

// The agent's last script run for a project (what the UI polls after a 202), or null.
async function composeScriptStatus(host, project) {
  const res = await get(host, `/compose/${encodeURIComponent(project)}/script/status`, { needs: 'actions' });
  return res.body && res.body.run ? res.body.run : null;
}
// `docker.searchLogs`, one container: the agent takes a relative budget, since its clock is not ours.
async function searchLogs(host, id, { since, query, limit, deadline }) {
  const budgetMs = Math.floor(deadline - Date.now());
  if (budgetMs <= 0) return { lines: [], matched: 0, timedOut: true };
  const res = await get(host, cidPath(id, 'logs/search'), {
    query: { q: query, since, limit, budgetMs },
    timeoutMs: budgetMs + limits.logSearchSlackMs,
    needs: 'logs',
    pool: 'logs',
  });
  return res.body;
}

async function getLogsBefore(host, id, { before, limit }) {
  return (
    await get(host, cidPath(id, 'logs/history'), {
      query: { before, limit },
      timeoutMs: limits.slowRequestTimeoutMs,
      needs: 'logs',
      pool: 'logs',
    })
  ).body;
}

async function getLogsAfter(host, id, { after, limit }) {
  return (
    await get(host, cidPath(id, 'logs/history'), {
      query: { after, limit },
      timeoutMs: limits.slowRequestTimeoutMs,
      needs: 'logs',
      pool: 'logs',
    })
  ).body;
}

// One held log request as a child-like object: stdout carries the raw lines, stderr stays silent (the
// agent merges both, as the UI does), 'spawn' once connected, 'error' then 'close' on failure, and
// kill() destroys the request so the agent kills its docker child. Rationale: server.md#agent-hosts-on-the-central.
function openLogChild(host, id, { suffix, query, lines, idleMs }) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let req = null;
  let closed = false;
  let idleTimer = null;
  const closeOnce = (code) => {
    if (child.closeEmitted) return;
    child.closeEmitted = true;
    child.emit('close', code);
  };
  const finish = (err) => {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    if (err) child.emit('error', err);
    // A clean end waits until both pipes are drained, so 'close' never beats the last bytes to the consumer.
    let pending = 2;
    const done = () => {
      pending -= 1;
      if (pending === 0) closeOnce(err ? 1 : 0);
    };
    child.stdout.once('end', done);
    child.stderr.once('end', done);
    child.stdout.end();
    child.stderr.end();
    const guard = setTimeout(() => closeOnce(err ? 1 : 0), 5000);
    if (guard.unref) guard.unref();
  };
  child.kill = () => {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    if (req) req.destroy();
    child.stdout.end();
    child.stderr.end();
    closeOnce(null);
  };

  (async () => {
    await null; // the caller attaches its listeners first
    try {
      const logPath = cidPath(id, suffix);
      const state = stateFor(host);
      const token = secrets.getToken(host.id);
      const meta = await ensureCompatible(host, state, token);
      requireCapability(meta, 'logs');
      if (closed) return;
      const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => req && req.destroy(agentError(`agent at ${state.url.host} sent nothing for ${idleMs}ms`, { transport: true })),
          idleMs
        );
      };
      armIdle();
      const search = query ? `?${new URLSearchParams(query)}` : '';
      req = state.transport.request(
        {
          hostname: state.url.hostname.replace(/^\[|\]$/g, ''),
          port: state.url.port,
          path: `${API_PREFIX}${logPath}${search}`,
          method: 'GET',
          agent: false,
          headers: { Authorization: `Bearer ${token}`, Accept: 'text/plain', 'User-Agent': 'OpenDockWatch-central' },
        },
        (res) => {
          if (res.statusCode !== 200) {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              let body = null;
              try {
                body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              } catch {
                /* a redirect or a proxy page: keep null */
              }
              const redirected = res.statusCode >= 300 && res.statusCode < 400;
              finish(
                redirected
                  ? agentError(`agent at ${state.url.host} answered a redirect (${res.statusCode}); redirects are never followed`)
                  : statusError(state, suffix, res.statusCode, body)
              );
            });
            return;
          }
          child.emit('spawn');
          let buffer = '';
          const push = (data) => {
            if (!child.stdout.write(data)) {
              res.pause();
              child.stdout.once('drain', () => res.resume());
            }
          };
          res.on('data', (chunk) => {
            armIdle();
            try {
              if (!lines) return push(chunk);
              buffer += chunk.toString('utf8');
              const parts = buffer.split('\n');
              buffer = parts.pop();
              // Blank lines are the agent's heartbeat; a real line always carries its timestamp.
              const text = parts
                .filter((line) => line.length)
                .map((line) => line + '\n')
                .join('');
              if (text) push(text);
            } catch (err) {
              logger.error('agent.logs.parse_failed', { host: host.id, error: err.message });
            }
          });
          res.on('end', () => {
            if (buffer.length) child.stdout.write(buffer + '\n');
            finish();
          });
          res.on('error', (err) => finish(networkError(state, err)));
          res.on('close', () => {
            if (!res.complete) finish(agentError(`agent at ${state.url.host} closed the log connection early`, { transport: true }));
          });
        }
      );
      req.on('error', (err) => finish(err.transport ? err : networkError(state, err)));
      req.end();
    } catch (err) {
      finish(err);
    }
  })();
  return child;
}

function streamLogs(host, id, { tail = 200 } = {}) {
  return openLogChild(host, id, { suffix: 'logs', query: { tail }, lines: true, idleMs: limits.logIdleMs });
}

function downloadLogs(host, id, { tail = 1000 } = {}) {
  return openLogChild(host, id, { suffix: 'logs/download', query: { tail }, lines: false, idleMs: limits.downloadIdleMs });
}

// Drops events the agent resends at the `since` boundary. Keyed on the whole line (docker's timeNano
// makes it unique) and pruned once older than the window; blank heartbeat lines never pass.
function createEventDeduper(windowMs = 10_000) {
  const seen = new Map(); // line -> event ms
  const state = { lastTs: 0 };
  state.accept = (line) => {
    if (!line.trim()) return false;
    if (seen.has(line)) return false;
    let ts = 0;
    try {
      const raw = JSON.parse(line);
      ts = raw.timeNano ? Math.floor(Number(raw.timeNano) / 1e6) : raw.time ? raw.time * 1000 : 0;
    } catch {
      /* not JSON: still passed through, the parser skips it */
    }
    seen.set(line, ts || state.lastTs);
    if (ts > state.lastTs) state.lastTs = ts;
    for (const [key, at] of seen) if (at < state.lastTs - windowMs) seen.delete(key);
    return true;
  };
  return state;
}

// One /events NDJSON connection as a child-like object for eventWatcher: stdout 'data' lines, 'spawn' once
// connected, 'error' then 'close' when it ends. A reconnect resumes from the last event seen.
function streamEvents(host, { since } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let req = null;
  let closed = false;
  let idleTimer = null;
  const end = (err) => {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    if (err) child.emit('error', err);
    child.emit('close', err ? 1 : 0);
  };
  child.kill = () => {
    if (req) req.destroy();
    end();
  };

  (async () => {
    await null; // the caller attaches its listeners first, so a refusal from stateFor is heard
    try {
      const state = stateFor(host);
      const token = secrets.getToken(host.id);
      await ensureCompatible(host, state, token);
      if (closed) return;
      const deduper = state.eventDeduper || (state.eventDeduper = createEventDeduper());
      const resume = since || (state.lastEventTs ? state.lastEventTs : null);
      const query = resume ? `?since=${Math.floor(resume)}` : '';
      const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => req && req.destroy(agentError(`agent at ${state.url.host} sent nothing for ${limits.eventIdleMs}ms`, { transport: true })),
          limits.eventIdleMs
        );
      };
      req = state.transport.request(
        {
          hostname: state.url.hostname.replace(/^\[|\]$/g, ''),
          port: state.url.port,
          path: `${API_PREFIX}/events${query}`,
          method: 'GET',
          agent: false,
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/x-ndjson', 'User-Agent': 'OpenDockWatch-central' },
        },
        (res) => {
          if (res.statusCode !== 200) {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              let body = null;
              try {
                body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              } catch {
                /* keep null */
              }
              end(statusError(state, '/events', res.statusCode, body));
            });
            return;
          }
          child.emit('spawn');
          armIdle();
          let buffer = '';
          res.on('data', (chunk) => {
            armIdle();
            try {
              buffer += chunk.toString('utf8');
              const parts = buffer.split('\n');
              buffer = parts.pop();
              for (const line of parts) {
                if (!deduper.accept(line)) continue;
                state.lastEventTs = deduper.lastTs;
                child.stdout.emit('data', Buffer.from(line + '\n'));
              }
            } catch (err) {
              logger.error('agent.events.parse_failed', { host: host.id, error: err.message });
            }
          });
          res.on('end', () => end());
          res.on('error', (err) => end(networkError(state, err)));
        }
      );
      // No keep-alive agent: a long-lived stream would hold one of the pool's sockets.
      req.on('error', (err) => end(err.transport ? err : networkError(state, err)));
      req.end();
    } catch (err) {
      end(err);
    }
  })();
  return child;
}

module.exports = {
  limits,
  _states: states,
  _networkError: networkError,
  SUPPORTED_API_VERSION,
  getMeta,
  getFacts,
  forgetHost,
  createEventDeduper,
  listContainers,
  getStats,
  streamStats: inertChild,
  getHostInfo,
  checkHost,
  testHostConnection,
  testDraftConnection,
  streamEvents,
  containerAction,
  composeGroupAction,
  composeScriptStatus,
  composeTimeoutMs,
  getContainerStatus,
  getRestartPolicy,
  getContainerInspect,
  getContainerTop,
  streamLogs,
  downloadLogs,
  getLogsBefore,
  getLogsAfter,
  searchLogs,
  getDiskUsage,
  getDiskUsageImages,
  getInventoryDf,
  getNetworks,
  getTopologyMeta,
  getTopology,
  getContainerImages,
  getImageRepoDigests,
  refreshIconHints,
  refreshPodmanHealth,
};
