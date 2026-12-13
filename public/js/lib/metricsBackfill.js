// Seeds the List view's per-container sparkline buffers from /dashboard's containerMetricsRecent.
// Only fills a container with no live samples yet, so it can never reorder or duplicate a buffer
// the poll loop is already appending to. See docs/architecture/frontend.md.
export function seedMetricsHistory(history, recent, maxLen) {
  if (!recent || typeof recent !== 'object') return;
  for (const id of Object.keys(recent)) {
    if (Object.hasOwn(history, id) && history[id].length) continue;
    const rows = Array.isArray(recent[id]) ? recent[id] : [];
    const samples = rows.filter((r) => r && Number.isFinite(r.cpu) && Number.isFinite(r.mem)).map((r) => ({ cpu: r.cpu, mem: r.mem }));
    if (samples.length) history[id] = samples.slice(-maxLen);
  }
}
