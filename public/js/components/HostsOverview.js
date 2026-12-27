import { POLL_MS, MAX_POLL_BACKOFF_MS, HIDDEN_POLL_MS, SPARK_IDLE_CPU_PERCENT } from '../constants.js';
import { apiGetOverview } from '../api.js';
import MiniSpark from './MiniSpark.js';
import {
  STATUS_LABELS,
  sortOverviewRows,
  overviewSummary,
  containersLabel,
  containerProblems,
  cpuLabel,
  memLabel,
  memPercent,
  downForLabel,
} from '../lib/hostOverview.js';
import { INSECURE_TITLE } from '../lib/hostForm.js';

// The Hosts tab: one row per configured host from GET /api/overview. Mounted with v-if and owns its
// own chained poll, so it costs one request per POLL_MS only while on screen. See docs/architecture/frontend.md.
export default {
  name: 'HostsOverview',
  components: { MiniSpark },
  props: {
    selectedHostId: { type: String, default: null },
  },
  emits: ['open-host'],
  data() {
    return {
      sparkIdleCpu: SPARK_IDLE_CPU_PERCENT,
      insecureTitle: INSECURE_TITLE,
      rows: null,
      error: null,
      failures: 0,
      timer: null,
      stopped: false,
      now: Date.now(),
    };
  },
  computed: {
    sortedRows() {
      return this.rows ? sortOverviewRows(this.rows) : [];
    },
    summary() {
      return this.rows ? overviewSummary(this.rows) : '';
    },
    anyProblem() {
      return this.sortedRows.some((r) => r.status === 'down' || r.status === 'warning');
    },
  },
  mounted() {
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.tick();
  },
  beforeUnmount() {
    this.stopped = true;
    clearTimeout(this.timer);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
  },
  methods: {
    containersLabel,
    containerProblems,
    cpuLabel,
    memLabel,
    memPercent,
    statusLabel(row) {
      return STATUS_LABELS[row.status] || row.status;
    },
    downFor(row) {
      return downForLabel(row, this.now);
    },
    // The List view's own problem classes, so a problem host and a problem container look the same.
    problemClass(row, prefix) {
      if (row.status === 'down') return prefix + 'critical';
      return row.status === 'warning' ? prefix + 'warning' : '';
    },
    statusClass(row) {
      return this.problemClass(row, 'problem-') || (row.status === 'ok' ? 'state-running' : 'state-stopped');
    },
    async tick() {
      if (this.stopped) return;
      if (document.hidden) return this.schedule(HIDDEN_POLL_MS);
      try {
        this.rows = await apiGetOverview();
        this.now = Date.now();
        this.error = null;
        this.failures = 0;
      } catch (err) {
        this.error = err.message;
        this.failures += 1;
      }
      this.schedule(this.failures ? Math.min(POLL_MS * 2 ** Math.min(this.failures, 5), MAX_POLL_BACKOFF_MS) : POLL_MS);
    },
    schedule(delay) {
      if (this.stopped) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.tick(), delay);
    },
    onVisibilityChange() {
      if (!document.hidden && !this.stopped) this.schedule(0);
    },
    open(row, view = 'list') {
      this.$emit('open-host', { id: row.id, view });
    },
    agentTitle(row) {
      const v = row.agent && row.agent.version;
      return v ? `Reached through the agent API (agent ${v})` : 'Reached through the agent API';
    },
    rowLabel(row) {
      return `${row.name}, ${this.statusLabel(row)} - press Enter to open`;
    },
  },
  template: `
    <div class="hosts-overview">
      <div class="hosts-header">
        <h3>Hosts <span v-if="rows" class="muted">({{ rows.length }})</span></h3>
        <span v-if="rows" class="hosts-summary" :class="{ 'hosts-summary-problem': anyProblem }" role="status">{{ summary }}</span>
      </div>
      <p v-if="error" class="error" role="alert">Could not load the overview: {{ error }}</p>
      <p v-if="!rows && !error" class="muted">Loading…</p>
      <template v-if="rows">
        <table v-if="sortedRows.length" class="hosts-table">
          <thead>
            <tr>
              <th>Host</th>
              <th>Status</th>
              <th>Containers</th>
              <th>CPU</th>
              <th>Memory</th>
              <th>Open alerts</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="row in sortedRows"
              :key="row.id"
              class="row-clickable"
              :class="problemClass(row, 'row-problem-')"
              tabindex="0"
              :aria-label="rowLabel(row)"
              @click="open(row)"
              @keydown.enter.self="open(row)"
              @keydown.space.self.prevent="open(row)"
            >
              <td>
                <span class="host-name">{{ row.name }}</span> <span v-if="row.remote" class="host-kind muted" title="Reached over SSH">SSH</span>
                <span v-if="row.type === 'agent'" class="host-kind muted" :title="agentTitle(row)">API</span>
                <span v-if="row.insecure" class="host-kind host-insecure" :title="insecureTitle">Plain HTTP</span>
                <span v-if="row.engine === 'podman'" class="host-kind muted" title="A Podman engine, through its Docker-compatible API">Podman</span>
                <span v-if="row.id === selectedHostId" class="host-kind host-current" title="The host the other tabs are showing">Selected</span>
              </td>
              <td>
                <div class="status-cell">
                  <span class="status-text" :class="statusClass(row)">{{ statusLabel(row) }}</span>
                  <span v-if="downFor(row)" class="muted small">{{ downFor(row) }}</span>
                </div>
              </td>
              <td>
                <div class="status-cell">
                  <span>{{ containersLabel(row) }}</span>
                  <span v-for="p in containerProblems(row)" :key="p" class="problem-chip problem-warning">{{ p }}</span>
                  <span v-if="row.imageUpdates" class="image-update-update small">{{ row.imageUpdates }} with a newer image</span>
                </div>
              </td>
              <td class="muted">
                <div class="cell-metric-row">
                  <span v-if="row.spark" class="host-spark" aria-hidden="true">
                    <mini-spark :samples="row.spark.cpu" variant="cpu" :slot-count="60" :idle-below="sparkIdleCpu"></mini-spark>
                  </span>
                  <span class="metric-value">{{ cpuLabel(row) }}</span>
                </div>
              </td>
              <td class="muted">
                <div class="cell-metric-row">
                  <span v-if="row.spark" class="host-spark" aria-hidden="true">
                    <mini-spark :samples="row.spark.mem" variant="mem" :slot-count="60"></mini-spark>
                  </span>
                  <span class="metric-value">
                    {{ memLabel(row) }}
                    <span v-if="memPercent(row) !== null" class="small">({{ memPercent(row).toFixed(0) }}%)</span>
                  </span>
                </div>
              </td>
              <td>
                <button
                  v-if="row.openAlerts"
                  type="button"
                  class="host-alerts-btn"
                  :aria-label="row.openAlerts + ' open alert' + (row.openAlerts === 1 ? '' : 's') + ' on ' + row.name + ' - open Activity'"
                  @click.stop="open(row, 'activity')"
                >{{ row.openAlerts }}</button>
                <span v-else class="muted">0</span>
              </td>
            </tr>
          </tbody>
        </table>
      </template>
    </div>
  `,
};
