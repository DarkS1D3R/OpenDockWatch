// A per-host memory cache for a slow docker call: one call in flight, shared by every caller, and
// a caller that waits past `waitMs` is told to retry while the call keeps running.
const caches = [];

function createSlowCache(fetch, { ttlMs, waitMs }) {
  const states = new Map(); // hostId -> { value, ts, inFlight }
  const cache = {
    // Resolves { value } or { pending: true }; rejects when the call itself fails.
    async get(host) {
      let state = states.get(host.id);
      if (!state) {
        state = { value: undefined, ts: 0, inFlight: null };
        states.set(host.id, state);
      }
      if (state.value !== undefined && Date.now() - state.ts < ttlMs) return { value: state.value };
      if (!state.inFlight) {
        const current = state;
        current.inFlight = fetch(host)
          .then((value) => {
            current.value = value;
            current.ts = Date.now();
          })
          .finally(() => {
            current.inFlight = null;
          });
        // Nobody may be awaiting it by the time it fails; a waiting caller still sees the rejection.
        current.inFlight.catch(() => {});
      }
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), waitMs);
      });
      try {
        const outcome = await Promise.race([state.inFlight, timeout]);
        if (outcome === 'timeout') return { pending: true };
        return { value: state.value };
      } finally {
        clearTimeout(timer);
      }
    },
    clear() {
      states.clear();
    },
  };
  caches.push(cache);
  return cache;
}

function clearAllSlowCaches() {
  for (const c of caches) c.clear();
}

module.exports = { createSlowCache, clearAllSlowCaches };
