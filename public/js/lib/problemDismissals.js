// "Mark as seen" for the List view's problem rows, per host and per browser. A dismissal hides one
// specific problem and lapses once it clears or changes. Rules: docs/architecture/frontend.md "Dismissing problems".

const STORAGE_KEY = 'odw:dismissedProblems';
// Per host. Oldest go first past it; a dismissal for a removed container otherwise never lapses.
export const MAX_DISMISSALS_PER_HOST = 500;
const KINDS = new Set(['health', 'restarts', 'state', 'exit']);
const LEVELS = new Set(['critical', 'warning']);

const restartsOf = (container) => Number(container && container.unexpectedRestarts1h) || 0;

// What gets stored for a dismissed problem: enough to tell "the same problem" from a new one.
export function dismissalFor(container, problem, now = Date.now()) {
  return { kind: problem.kind, level: problem.level, reason: problem.reason, restarts: restartsOf(container), at: now };
}

// Still the problem that was dismissed? A change of level or reason brings it back, except that a
// restart count falling as the 1h window slides keeps it hidden; only a rising one brings it back.
export function isDismissed(dismissal, container, problem) {
  if (!dismissal || !problem) return false;
  if (dismissal.kind !== problem.kind || dismissal.level !== problem.level) return false;
  if (problem.kind === 'restarts') return restartsOf(container) <= dismissal.restarts;
  return dismissal.reason === problem.reason;
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const { kind, level, reason, restarts, at } = raw;
  if (!KINDS.has(kind) || !LEVELS.has(level) || typeof reason !== 'string' || reason.length > 100) return null;
  if (!Number.isFinite(restarts) || restarts < 0 || !Number.isFinite(at)) return null;
  return { kind, level, reason, restarts, at };
}

// { hostId: { containerId: dismissal } }, with anything malformed dropped rather than trusted.
export function normalizeDismissals(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const hostId of Object.keys(raw)) {
    const entries = raw[hostId];
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    const host = {};
    for (const id of Object.keys(entries)) {
      const entry = normalizeEntry(entries[id]);
      if (entry) host[id] = entry;
    }
    if (Object.keys(host).length) out[hostId] = capHost(host);
  }
  return out;
}

function capHost(host) {
  const ids = Object.keys(host);
  if (ids.length <= MAX_DISMISSALS_PER_HOST) return host;
  const keep = ids.sort((a, b) => host[b].at - host[a].at).slice(0, MAX_DISMISSALS_PER_HOST);
  return Object.fromEntries(keep.map((id) => [id, host[id]]));
}

// The host's map with `dismissal` set for each of `entries` ([id, dismissal] pairs).
export function withDismissed(host, entries) {
  const next = { ...(host || {}) };
  for (const [id, dismissal] of entries) next[id] = dismissal;
  return capHost(next);
}

// Drops the dismissals whose problem has cleared or changed, for containers in `containers` only:
// one filtered out of the list (or not loaded yet) keeps its dismissal. Same object back if nothing lapsed.
export function reconcileDismissals(host, containers, problemById) {
  if (!host) return host;
  let next = null;
  for (const c of containers) {
    if (!Object.hasOwn(host, c.id)) continue;
    if (isDismissed(host[c.id], c, problemById[c.id])) continue;
    next = next || { ...host };
    delete next[c.id];
  }
  return next || host;
}

export function loadDismissals() {
  try {
    return normalizeDismissals(JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'));
  } catch {
    return {};
  }
}

export function saveDismissals(all) {
  try {
    const pruned = Object.fromEntries(Object.entries(all).filter(([, host]) => host && Object.keys(host).length));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(pruned));
  } catch {
    /* localStorage unavailable or full - dismissals just won't survive a reload */
  }
}
