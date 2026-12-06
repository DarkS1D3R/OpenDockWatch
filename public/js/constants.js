import { viewLabel } from './lib/viewGroups.js';

export const POLL_MS = 5000;
// Every alert rule, as a webhook route's rule filter offers them. Mirrors ALERT_RULES in
// server/alerts.js, enforced by test/sharedConstants.test.js.
export const ALERT_RULES = [
  { value: 'container_crashed', label: 'Container crashed' },
  { value: 'crash_loop', label: 'Crash loop' },
  { value: 'unhealthy', label: 'Unhealthy' },
  { value: 'unexpected_exit', label: 'Unexpected clean exit' },
  { value: 'oom_killed', label: 'OOM kill' },
  { value: 'container_cpu', label: 'Container CPU' },
  { value: 'container_mem', label: 'Container memory' },
  { value: 'host_cpu', label: 'Host CPU' },
  { value: 'host_mem', label: 'Host memory' },
  { value: 'docker_disk', label: 'Docker disk' },
  { value: 'host_unreachable', label: 'Host unreachable' },
];
// Every view, as the Settings default-tab select offers them. Mirrors VALID_VIEWS
// in server/views.js, enforced by test/sharedConstants.test.js.
// Labelled by the tab each sits under (lib/viewGroups.js), e.g. "Containers › Flow".
export const VIEWS = ['overview', 'list', 'flow', 'logs', 'activity', 'uptime', 'resources'].map((value) => ({
  value,
  label: viewLabel(value),
}));
// Ceiling for the poll loop's failure backoff. A host unreachable for an hour isn't worth six
// requests every five seconds, but the loop must never stop entirely or the dashboard sits on
// stale data after the host comes back.
export const MAX_POLL_BACKOFF_MS = 60_000;
// How often the loop re-checks while the tab is in the background. It does no fetching at all
// then (visibilitychange wakes it the moment the tab is looked at again); this is only so a tab
// that was hidden before a host was selected still comes to life on its own.
export const HIDDEN_POLL_MS = 30_000;
// CPU % below which a container's sparkline counts as idle (dimmed, drawn flat) - see MiniSpark.
export const SPARK_IDLE_CPU_PERCENT = 0.1;
export const MAX_LOG_LINES = 3000;
// The "All" log option loads LOG_PAGE_LINES, then another page each time the user scrolls to an end
// of what is loaded. The window holds at most LOG_WINDOW_LINES: a page added at one end drops the
// same number from the other, so the DOM stays bounded however far into a huge log you go.
export const LOG_PAGE_LINES = 10_000;
export const LOG_WINDOW_LINES = 30_000;
// How much log before a jump target (an alert's timestamp) the viewer loads, so the line lands with context above it.
export const SEEK_CONTEXT_MS = 60_000;
// How many containers' logs the Logs tab can stream side by side, scroll-synced by timestamp -
// a connection budget as much as a layout choice: each pane is a long-lived EventSource and a
// browser allows only ~6 per origin. Four leaves two connections for the poll loop; see docs/architecture/frontend.md.
export const MAX_OPEN_LOG_PANES = 4;
export const PREVIEW_TAIL = 100;
export const METRICS_HISTORY_LEN = 24;
export const HOST_METRICS_HISTORY_LEN = 120;
export const MAX_ACTIVITY_EVENTS = 500;

// How many buckets each history range covers (window / bucket width) - mirrors HISTORY_RANGES in
// server/historyRanges.js, enforced by test/sharedConstants.test.js. Used as the metrics modal's
// chart width in slots, so a series shorter than the window draws in the right-hand part instead of stretching to fit.
export const HISTORY_RANGE_SLOTS = {
  '1h': 240, // 1h / 15s
  '24h': 288, // 24h / 5m
  '7d': 336, // 7d / 30m
};

// The bucket width behind each of those slot counts, mirrored from the same HISTORY_RANGES and
// enforced by the same test. Needed client-side because the server emits no row for an empty
// bucket, so a returned series can only be placed in its window by timestamp - see alignSlots.
export const HISTORY_RANGE_BUCKET_MS = {
  '1h': 15_000,
  '24h': 5 * 60_000,
  '7d': 30 * 60_000,
};
