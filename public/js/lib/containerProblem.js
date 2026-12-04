// Which containers are in trouble, for the List view. Rules and the Exited (0) call: docs/architecture/frontend.md.
// Same number as alerts.js's CRASH_LOOP_THRESHOLD, applied to the List's 1h window (the server's is 5 minutes).
export const RESTART_LOOP_THRESHOLD = 3;

const EXIT_CODE_RE = /^Exited \((-?\d+)\)/i;
// SIGINT and SIGTERM: what a plain `docker stop` or Ctrl-C produces, so a normal stop.
const NORMAL_STOP_CODES = new Set([130, 143]);

// null, or { level, reason, kind }. kind 'restarts' means reason already states the restart count.
export function containerProblem(container) {
  if (!container) return null;
  const { state, status, health } = container;
  // Restarts the user did not click (server: restartCount1h minus the audit_log's manual starts).
  const restarts = Number(container.unexpectedRestarts1h) || 0;
  const candidates = [];

  if (health === 'unhealthy') candidates.push({ level: 'critical', reason: 'Unhealthy', kind: 'health' });
  if (restarts >= RESTART_LOOP_THRESHOLD) candidates.push({ level: 'critical', reason: `${restarts} restarts in 1h`, kind: 'restarts' });
  if (state === 'restarting') candidates.push({ level: 'critical', reason: 'Restarting', kind: 'state' });
  if (state === 'dead') candidates.push({ level: 'critical', reason: 'Dead', kind: 'state' });

  if (state === 'exited') {
    const m = EXIT_CODE_RE.exec(String(status || '').trim());
    const code = m ? Number(m[1]) : 0;
    if (code !== 0 && !NORMAL_STOP_CODES.has(code)) {
      candidates.push({ level: 'warning', reason: code === 137 ? 'Killed (137)' : `Exited (${code})`, kind: 'exit' });
    }
  }
  if (restarts >= 1 && restarts < RESTART_LOOP_THRESHOLD) {
    candidates.push({ level: 'warning', reason: restarts === 1 ? '1 restart in 1h' : `${restarts} restarts in 1h`, kind: 'restarts' });
  }

  // Candidates are listed most specific first within a level, so the first critical wins, else the first warning.
  return candidates.find((c) => c.level === 'critical') || candidates[0] || null;
}

// "2 problems" for a group header, with the worst level among them; null when none.
export function problemSummary(problems) {
  const list = problems.filter(Boolean);
  if (!list.length) return null;
  const level = list.some((p) => p.level === 'critical') ? 'critical' : 'warning';
  return { level, count: list.length, label: `${list.length} ${list.length === 1 ? 'problem' : 'problems'}` };
}
