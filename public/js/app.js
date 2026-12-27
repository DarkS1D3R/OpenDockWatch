import { POLL_MS, MAX_POLL_BACKOFF_MS, HIDDEN_POLL_MS, METRICS_HISTORY_LEN, HOST_METRICS_HISTORY_LEN } from './constants.js';
import SparkTile from './components/SparkTile.js';
import HostCard from './components/HostCard.js';
import LogViewer from './components/LogViewer.js';
import ContainerDetail from './components/ContainerDetail.js';
import ActivityView from './components/ActivityView.js';
import SettingsPanel from './components/SettingsPanel.js';
import ContainerList from './components/ContainerList.js';
import ContainerMetricsModal from './components/ContainerMetricsModal.js';
import FlowView from './components/FlowView.js';
import LogsView from './components/LogsView.js';
import UptimeReport from './components/UptimeReport.js';
import ResourcesView from './components/ResourcesView.js';
import HostsOverview from './components/HostsOverview.js';
import { parseMemUsedBytes } from './format.js';
import { scriptRunError } from './lib/containerRow.js';
import { clearAllOpenPanes } from './lib/logsPersistence.js';
import { seedMetricsHistory } from './lib/metricsBackfill.js';
import { hostCan } from './lib/hostCapabilities.js';
import { VIEW_GROUPS, STATE_FILTER_VIEWS, groupOf, viewForGroup } from './lib/viewGroups.js';
import { loadLogTheme, applyLogTheme } from './lib/logTheme.js';
import { loadLogFontSize, applyLogFontSize } from './lib/logFontSize.js';
import { loadAppTheme, applyAppTheme, watchSystemScheme, APP_THEME_CHANGE_EVENT } from './lib/appTheme.js';
import {
  apiGetHosts,
  apiGetContainers,
  apiGetDashboard,
  apiGetTopology,
  apiGetHostInfo,
  apiContainerAction,
  apiLogout,
  apiGetSession,
  apiGetDiskUsage,
  apiAckAlert,
  apiAckAllAlerts,
  apiClearAlerts,
  apiComposeGroupAction,
  apiComposeScriptStatus,
  reportClientError,
} from './api.js';

const { createApp } = Vue;

// A compose script answers 202 and runs on; the button stays busy while this polls its status.
// The cap only stops the polling - the server's own COMPOSE_SCRIPT_TIMEOUT_MS ends the script.
const SCRIPT_POLL_MS = 2000;
const SCRIPT_POLL_MAX_MS = 60 * 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Nothing else in the client catches these - without a listener here, an exception anywhere
// during boot (a vendor script failure, a rejected promise outside Vue's own tracking) leaves
// the page silently blank with zero trace, indistinguishable from "still loading" or a network
// hang. Logged with console.error so it survives even if the app never renders far enough to
// show anything - see mounted()'s bootError for the visible counterpart.
// ...and mirrored to the server so they land in `docker logs` next to everything else, since a
// console nobody has open is not somewhere failures can be found later. Capped hard: a render
// error inside a watcher can fire every frame, and each report would take one of the browser's ~6
// per-origin connections - the same budget the poll loop and the log streams live on. An unbounded
// beacon would cause exactly the hang it exists to diagnose. So: dedup on what makes an error
// distinct, then stop entirely after MAX_CLIENT_ERROR_REPORTS for the life of the page.
const MAX_CLIENT_ERROR_REPORTS = 5;
const seenClientErrors = new Set();
let clientErrorsSent = 0;

// Truncated here as well as on the server: no reason to put a whole stack trace on the wire.
function errText(value) {
  if (value === null || value === undefined) return '';
  return String((typeof value === 'object' && value.message) || value).slice(0, 300);
}

function reportOnce(kind, message, source, line) {
  // Cap checked before the dedup set is touched, not after: a runaway loop throwing *distinct*
  // messages (a counter in the text, say) would otherwise keep growing the set forever long after
  // reporting had stopped - a memory leak inside the very guard meant to stop the beacon becoming
  // the problem. The cap also bounds recursion by construction: even if reporting an error somehow
  // caused another error, it can only happen MAX_CLIENT_ERROR_REPORTS times.
  if (!message || clientErrorsSent >= MAX_CLIENT_ERROR_REPORTS) return;
  const key = `${kind}|${message}|${source}|${line}`;
  if (seenClientErrors.has(key)) return;
  seenClientErrors.add(key);
  clientErrorsSent += 1;
  reportClientError({ kind, message, source, line });
}

window.addEventListener('error', (e) => {
  console.error('[opendockwatch] window.onerror', e.error || e.message, e.filename, e.lineno);
  reportOnce('window.onerror', errText(e.error || e.message), e.filename, e.lineno);
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[opendockwatch] unhandledrejection', e.reason);
  reportOnce('unhandledrejection', errText(e.reason), null, null);
});

const app = createApp({
  components: {
    SparkTile,
    HostCard,
    LogViewer,
    ContainerDetail,
    ActivityView,
    SettingsPanel,
    ContainerList,
    ContainerMetricsModal,
    FlowView,
    LogsView,
    UptimeReport,
    ResourcesView,
    HostsOverview,
  },
  data() {
    return {
      role: null,
      appVersion: null,
      hosts: [],
      selectedHostId: null,
      containers: [],
      stats: {},
      containersError: null,
      loadingContainers: false,
      pollTimer: null,
      pollStopped: true,
      pollInFlight: false,
      pollFailures: 0,
      actionInFlight: {},
      groupActionInFlight: {},

      view: 'list', // 'overview' | 'list' | 'flow' | 'logs' | 'activity' | 'uptime' | 'resources' - reset to the configured default once the session loads, see mounted()
      defaultView: 'list', // the configured landing view - the brand button returns here, see goHome
      stateFilter: 'all', // 'all' | 'running' | 'stopped' - shown only where it applies (STATE_FILTER_VIEWS)
      viewGroups: VIEW_GROUPS,
      lastViewByGroup: {}, // groupId -> the view last open in it, so a tab returns to where you were
      topology: { nodes: [], edges: [] },
      flowFullscreen: false,

      hostInfo: null,
      hostCardFullscreen: false,
      diskUsage: [],
      diskUsageError: null,
      hostMetricsHistory: [],
      containerMetricsHistory: {},
      // Set on every host switch: the next /dashboard read also fetches the sparklines' recent history.
      metricsBackfillPending: true,

      alerts: [],
      alertActionError: null,

      selectedContainerId: null,
      // Independent of selectedContainerId: opening a row's metrics shouldn't also open the
      // detail panel and its log stream, and the modal stays on the container it was opened for
      // even if the selection moves underneath it.
      metricsContainerId: null,

      logViewerOpen: false,
      logViewerFullscreen: false,
      logViewerWrap: true,

      // One-shot handoff into the Logs tab's own single-pane state - see openLogsFor. Read once by
      // LogsView's mounted() (it remounts fresh every time view flips into 'logs', v-if not v-show)
      // then cleared, so a later plain click on the Logs nav tab doesn't keep reopening this container.
      logsTabOpenId: null,
      // Rides along with logsTabOpenId when the jump comes from an alert: the time to open it at.
      logsTabSeekTsMs: null,

      settingsOpen: false,

      // Set only if mounted()'s session/host bootstrap throws - see there. Without this, that
      // failure left '#app' permanently empty with nothing in the console: identical to a network
      // hang from the outside, but caused by a client-side error nobody could see.
      bootError: null,
    };
  },
  computed: {
    // Which containers exist right now - the Activity tab disables an alert's Logs button for one that does not.
    containerIds() {
      return this.containers.map((c) => c.id);
    },
    isAdmin() {
      return this.role === 'admin';
    },
    currentGroup() {
      return groupOf(this.view);
    },
    showStateFilter() {
      return STATE_FILTER_VIEWS.includes(this.view);
    },
    // Hidden in every fullscreen mode: those size themselves as a viewport calc that counts only the
    // topbar above them (see style.css), and fullscreen is a request for room anyway.
    showSubbar() {
      if (this.logViewerFullscreen || this.flowFullscreen || this.hostCardFullscreen) return false;
      return (this.currentGroup && this.currentGroup.views.length > 1) || this.showStateFilter;
    },
    filteredContainers() {
      if (this.stateFilter === 'running') return this.containers.filter((c) => c.state === 'running');
      if (this.stateFilter === 'stopped') return this.containers.filter((c) => c.state !== 'running');
      return this.containers;
    },
    groupedContainers() {
      const groups = {};
      for (const c of this.filteredContainers) {
        const key = c.composeProject || 'Ungrouped';
        (groups[key] ||= []).push(c);
      }
      return Object.entries(groups).sort(([a], [b]) => a.localeCompare(b));
    },
    selectedContainer() {
      return this.containers.find((c) => c.id === this.selectedContainerId) || null;
    },
    metricsContainer() {
      return this.containers.find((c) => c.id === this.metricsContainerId) || null;
    },
    currentHost() {
      return this.hosts.find((h) => h.id === this.selectedHostId) || null;
    },
    currentHostName() {
      return this.currentHost ? this.currentHost.name : '';
    },
    // The central's role on top of what the host allows (an agent token's scope); see lib/hostCapabilities.js.
    canAct() {
      return this.isAdmin && hostCan(this.currentHost, 'actions');
    },
    canTop() {
      return this.isAdmin && hostCan(this.currentHost, 'top');
    },
    canLogs() {
      return hostCan(this.currentHost, 'logs');
    },
    visibleViewGroups() {
      return this.canLogs ? this.viewGroups : this.viewGroups.filter((g) => g.id !== 'logs');
    },
    // Matches the server's countOpenAlerts: `=== null`, not falsiness, since resolved_at = 0
    // (from before resolution was tracked) counts as resolved there.
    openAlertsCount() {
      return this.alerts.filter((a) => !a.acknowledged && a.resolved_at === null).length;
    },
    // A browser allows ~6 connections per origin over HTTP/1.1, so a log-preview stream only
    // runs in the view its component is part of (List/Flow, Logs tab, Activity) - see docs/architecture/frontend.md.
    // Gates the panel's *rendering* only; selectedContainerId itself survives a Logs tab trip.
    detailPanelVisible() {
      return !!this.selectedContainer && (this.view === 'list' || this.view === 'flow');
    },
    containerMetricsView() {
      const out = {};
      for (const id of Object.keys(this.containerMetricsHistory)) {
        const arr = this.containerMetricsHistory[id];
        const cpu = arr.map((s) => s.cpu);
        const mem = arr.map((s) => s.mem);
        out[id] = {
          cpu,
          mem,
          cpuPeak: cpu.length ? Math.max(...cpu) : 0,
          memPeak: mem.length ? Math.max(...mem) : 0,
        };
      }
      return out;
    },
  },
  watch: {
    // Preview-stream/inspect state lives in ContainerDetail (its own container.id watcher) and
    // Flow's cy selection sync lives in FlowView (its own selectedContainerId prop watcher) -
    // this only needs to close the sibling log viewer.
    selectedContainerId() {
      this.closeLogViewer();
    },
    // Switching to a host that cannot show logs must not leave the Logs tab or the log viewer open.
    canLogs(can) {
      if (can) return;
      this.closeLogViewer();
      if (this.view === 'logs') this.setView('list');
    },
  },
  async mounted() {
    // Before session/host bootstrap, not after: this is a local rendering preference with nothing
    // to do with auth, and applying it early means a log pane never paints in the old colors first.
    // theme-boot.js already set data-theme before paint; this re-applies it and follows the OS.
    // The log colours follow the app theme until chosen explicitly, so they re-apply on a switch.
    const scheme = applyAppTheme(loadAppTheme());
    applyLogTheme(loadLogTheme(scheme));
    applyLogFontSize(loadLogFontSize());
    this.onAppThemeChange = (e) => applyLogTheme(loadLogTheme(e.detail.scheme));
    document.addEventListener(APP_THEME_CHANGE_EVENT, this.onAppThemeChange);
    this.unwatchSystemScheme = watchSystemScheme(() => loadAppTheme());
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    let session;
    try {
      session = await apiGetSession();
      this.role = session.role;
      this.appVersion = session.version;
      await this.loadHosts();
    } catch (err) {
      // apiFetch already redirects to /login on 401 - reaching here means something else failed
      // (server unreachable, a 5xx, a timeout). Previously swallowed silently, which left the page
      // blank forever with no way to tell "still loading" from "never going to load".
      console.error('[opendockwatch] boot failed', err);
      this.bootError = err.message || String(err);
      // Reported rather than only shown: a blank-page-on-load report is the one a user is least
      // likely to be able to describe, and most likely to hit right after a deploy.
      reportOnce('boot', errText(err), null, null);
      return;
    }
    if (this.hosts.length) {
      this.selectHost(this.hosts[0].id);
    }
    // setView (not a direct assignment) so a configured 'flow' default also gets its topology
    // fetched immediately, same as clicking the Flow tab by hand - see setView.
    this.defaultView = session.defaultView || 'list';
    await this.setView(this.defaultView);
  },
  beforeUnmount() {
    if (this.unwatchSystemScheme) this.unwatchSystemScheme();
    document.removeEventListener(APP_THEME_CHANGE_EVENT, this.onAppThemeChange);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.stopPolling();
    this.closeLogViewer();
  },
  methods: {
    async loadHosts() {
      this.hosts = await apiGetHosts();
    },
    selectHost(id) {
      this.selectedHostId = id;
      this.selectedContainerId = null;
      // A container id means nothing on the host being switched to - leaving the modal open would
      // have it fetching history for an id that host has never seen.
      this.metricsContainerId = null;
      this.hostInfo = null;
      this.diskUsage = [];
      this.diskUsageError = null;
      this.hostMetricsHistory = [];
      this.containerMetricsHistory = {};
      this.metricsBackfillPending = true;
      this.alerts = [];
      this.alertActionError = null;
      this.stopPolling();
      this.fetchHostInfo();
      this.fetchDiskUsage();
      this.startPolling();
    },
    // Chained, never setInterval: refresh() awaits several requests, so a cycle can outlast
    // POLL_MS on a slow host, and an interval would stack another regardless, exhausting the
    // browser's ~6 connections. Measuring the gap from the previous cycle's finish prevents overlap.
    startPolling() {
      this.stopPolling();
      this.pollStopped = false;
      this.pollFailures = 0;
      this.pollTick();
    },
    stopPolling() {
      this.pollStopped = true;
      if (this.pollTimer) clearTimeout(this.pollTimer);
      this.pollTimer = null;
    },
    async pollTick() {
      if (this.pollStopped || !this.selectedHostId) return;
      // A background tab still polls forever otherwise - and a dashboard is exactly the kind of
      // page left open in a tab for days. Every one of those tabs was driving docker CLI calls on
      // the server for a view nobody was looking at.
      if (document.hidden) return this.schedulePoll(HIDDEN_POLL_MS);

      this.pollInFlight = true;
      try {
        await this.refresh();
        // fetchDashboard swallows its own failure into containersError rather than throwing, so
        // the backoff reads that instead of relying on the catch below.
        this.pollFailures = this.containersError ? this.pollFailures + 1 : 0;
        await this.refreshAgentFacts();
      } catch {
        this.pollFailures++;
      } finally {
        this.pollInFlight = false;
      }
      this.schedulePoll(this.nextPollDelay());
    },
    // An agent host's token scope is only known after the central's first contact, so the host list
    // (memory only, no docker call) is re-read until it is.
    async refreshAgentFacts() {
      const h = this.currentHost;
      if (!h || h.type !== 'agent' || (h.agent && h.agent.scope)) return;
      try {
        await this.loadHosts();
      } catch {
        /* the next poll tries again */
      }
    },
    schedulePoll(delay) {
      if (this.pollStopped) return;
      clearTimeout(this.pollTimer);
      this.pollTimer = setTimeout(() => this.pollTick(), delay);
    },
    nextPollDelay() {
      if (!this.pollFailures) return POLL_MS;
      return Math.min(POLL_MS * 2 ** Math.min(this.pollFailures, 5), MAX_POLL_BACKOFF_MS);
    },
    onVisibilityChange() {
      // Coming back to a backgrounded tab should show current data immediately, not whatever it
      // froze on plus up to HIDDEN_POLL_MS. Skipped while a cycle is already running, so this
      // can't start a second one alongside it.
      if (document.hidden || this.pollStopped || this.pollInFlight || !this.selectedHostId) return;
      this.pollFailures = 0;
      this.schedulePoll(0);
    },
    // A cycle was five requests awaited one after another - containers, stats, history, alerts,
    // and topology in Flow view - so it cost five round trips and five turns of the browser's ~6
    // connections per open tab, every POLL_MS, for data the server already holds in memory. Four
    // of them are now fields of one /dashboard response; topology stays its own request (it can
    // shell out to docker) but runs alongside rather than after it, so Flow view is two requests
    // and one round trip. fetchTopology swallows its own errors, so Promise.all can't reject on it.
    async refresh() {
      await Promise.all([this.fetchDashboard(), this.view === 'flow' ? this.fetchTopology() : null]);
    },
    // Same host-switch guard as every other fetch here: a slow response for the host you just
    // navigated away from must not land on the host you are now looking at.
    async fetchDashboard() {
      if (!this.selectedHostId) return;
      const hostId = this.selectedHostId;
      this.loadingContainers = true;
      try {
        // One short of full: the sample recorded below from this same response completes the buffer.
        const backfill = this.metricsBackfillPending ? METRICS_HISTORY_LEN - 1 : 0;
        const data = await apiGetDashboard(hostId, backfill);
        if (this.selectedHostId !== hostId) return;
        this.containers = data.containers;
        this.containersError = null;
        this.stats = data.stats;
        if (backfill) {
          seedMetricsHistory(this.containerMetricsHistory, data.containerMetricsRecent, METRICS_HISTORY_LEN - 1);
          this.metricsBackfillPending = false;
        }
        this.recordMetricsSample();
        this.hostMetricsHistory = data.metricsHistory.slice(-HOST_METRICS_HISTORY_LEN);
        this.alerts = data.alerts;
      } catch (err) {
        if (this.selectedHostId !== hostId) return;
        this.containersError = err.message;
      } finally {
        // Only this call's own loading flag - don't clear it out from under a newer, still
        // in-flight fetch for the host the user has since switched to.
        if (this.selectedHostId === hostId) this.loadingContainers = false;
      }
    },
    async fetchHostInfo() {
      if (!this.selectedHostId) return;
      const hostId = this.selectedHostId;
      try {
        const info = await apiGetHostInfo(hostId);
        // The user may have switched hosts while this was in flight - a slow/unreachable host
        // can leave this pending well past a subsequent host switch, so only apply it if it's
        // still the host being looked at.
        if (this.selectedHostId === hostId) this.hostInfo = info;
      } catch {
        /* host info is best-effort */
      }
    },
    async fetchDiskUsage() {
      if (!this.selectedHostId) return;
      const hostId = this.selectedHostId;
      try {
        const usage = await apiGetDiskUsage(hostId);
        if (this.selectedHostId !== hostId) return;
        this.diskUsage = usage.rows || [];
        this.diskUsageError = usage.error || null;
      } catch {
        /* disk usage is best-effort */
      }
    },
    // A failed ack or clear used to be swallowed, which left the list unchanged with nothing saying
    // why - read as "the button does nothing". The Activity tab shows this until the next success.
    async alertAction(verb, fn) {
      try {
        await fn();
        this.alertActionError = null;
      } catch (err) {
        this.alertActionError = `Could not ${verb}: ${err.message}`;
      }
    },
    ackAlertAction(alert) {
      return this.alertAction('acknowledge the alert', async () => {
        await apiAckAlert(alert.id);
        alert.acknowledged = 1;
      });
    },
    ackAllAlertsAction() {
      if (!this.selectedHostId) return;
      return this.alertAction('acknowledge the alerts', async () => {
        await apiAckAllAlerts(this.selectedHostId);
        for (const a of this.alerts) a.acknowledged = 1;
      });
    },
    clearAlertsAction() {
      if (!this.selectedHostId) return;
      return this.alertAction('clear the alerts', async () => {
        await apiClearAlerts(this.selectedHostId);
        this.alerts = [];
      });
    },
    recordMetricsSample() {
      const currentIds = new Set(this.containers.map((c) => c.id));
      for (const id of Object.keys(this.containerMetricsHistory)) {
        if (!currentIds.has(id)) delete this.containerMetricsHistory[id];
      }

      for (const c of this.containers) {
        if (c.state !== 'running') continue;
        const s = this.stats[c.id];
        if (!s) continue;
        const cpu = parseFloat(s.cpuPerc) || 0;
        const mem = parseMemUsedBytes(s.memUsage);

        const arr = this.containerMetricsHistory[c.id] || (this.containerMetricsHistory[c.id] = []);
        arr.push({ cpu, mem });
        if (arr.length > METRICS_HISTORY_LEN) arr.splice(0, arr.length - METRICS_HISTORY_LEN);
      }
    },
    // The brand button: back to the landing view with nothing open on top, like a fresh login.
    async goHome() {
      this.settingsOpen = false;
      this.selectedContainerId = null;
      await this.setView(this.defaultView);
    },
    async openGroup(groupId) {
      await this.setView(viewForGroup(groupId, this.lastViewByGroup));
    },
    async setView(v) {
      // A saved default or an old link can name Logs on a host that cannot show them.
      if (v === 'logs' && !this.canLogs) v = 'list';
      this.view = v;
      const group = groupOf(v);
      if (group) this.lastViewByGroup = { ...this.lastViewByGroup, [group.id]: v };
      if (v !== 'flow') this.flowFullscreen = false;
      // The host card only renders in List/Flow, so it unmounts on the way anywhere else with
      // nothing left to clear this - and .layout stays hidden while it's true, which is the
      // blank-screen bug this guards against. A fullscreen host card has no reason to survive a tab change.
      this.hostCardFullscreen = false;
      // The bottom Log Viewer belongs to List/Flow (via the detail panel's button). Closing it
      // on the way into a view that can't open it releases its connection - logViewerOpen is a
      // v-if, so this unmounts and stops the stream. See detailPanelVisible for the budget.
      if (v !== 'list' && v !== 'flow') this.closeLogViewer();
      if (v === 'flow') await this.fetchTopology();
    },
    async fetchContainers({ fresh = false } = {}) {
      if (!this.selectedHostId) return;
      const hostId = this.selectedHostId;
      this.loadingContainers = true;
      try {
        const containers = await apiGetContainers(hostId, { fresh });
        if (this.selectedHostId !== hostId) return;
        this.containers = containers;
        this.containersError = null;
      } catch (err) {
        if (this.selectedHostId !== hostId) return;
        this.containersError = err.message;
      } finally {
        // Only this call's own loading flag - don't clear it out from under a newer, still
        // in-flight fetchContainers for the host the user has since switched to.
        if (this.selectedHostId === hostId) this.loadingContainers = false;
      }
    },
    async fetchTopology() {
      if (!this.selectedHostId) return;
      const hostId = this.selectedHostId;
      try {
        const topology = await apiGetTopology(hostId);
        // A slow/unreachable host's stale topology must never land after a host switch - it
        // would render under the wrong host's identity in Flow view and its dragged-position
        // save would go to the wrong host's localStorage key.
        if (this.selectedHostId === hostId) this.topology = topology;
      } catch {
        /* topology is best-effort */
      }
    },
    async doAction(container, action) {
      if (!this.canAct) return;
      this.actionInFlight = { ...this.actionInFlight, [container.id]: action };
      try {
        await apiContainerAction(this.selectedHostId, container.id, action);
        // Bypass the server's snapshot here specifically - it can be up to POLL_MS old, and the
        // one moment that staleness is visible is the row the user just clicked Stop on.
        await this.fetchContainers({ fresh: true });
      } catch (err) {
        this.containersError = `${action} failed: ${err.message}`;
      } finally {
        const next = { ...this.actionInFlight };
        delete next[container.id];
        this.actionInFlight = next;
      }
    },
    // groupName here is the compose project itself, not the display bucket - ContainerList already
    // withholds this event for the synthetic "Ungrouped" bucket, since there's no real project to
    // batch-act on there. Per-container results (some containers in a group can fail while others
    // succeed - see server/composeGroup.js) are summarized into containersError rather than each
    // getting its own row, since this button covers everything in the project at once.
    async doGroupAction(groupName, action) {
      if (!this.canAct) return;
      this.groupActionInFlight = { ...this.groupActionInFlight, [groupName]: action };
      const hostId = this.selectedHostId;
      try {
        const { results, script } = await apiComposeGroupAction(hostId, groupName, action);
        if (script) return await this.awaitComposeScript(hostId, groupName, action, script);
        await this.fetchContainers({ fresh: true });
        const failed = results.filter((r) => !r.ok);
        if (failed.length) {
          this.containersError = `${action} on ${groupName}: ${failed.map((r) => `${r.containerName || r.containerId} (${r.error})`).join(', ')}`;
        }
      } catch (err) {
        this.containersError = `${action} on ${groupName} failed: ${err.message}`;
      } finally {
        const next = { ...this.groupActionInFlight };
        delete next[groupName];
        this.groupActionInFlight = next;
      }
    },
    // Follows a compose script the server started (see doGroupAction) until it finishes, then
    // refreshes the list and reports a failure. Polls slower while the tab is hidden.
    async awaitComposeScript(hostId, groupName, action, run) {
      const deadline = Date.now() + SCRIPT_POLL_MAX_MS;
      while (run && run.running && Date.now() < deadline) {
        await sleep(document.hidden ? HIDDEN_POLL_MS : SCRIPT_POLL_MS);
        try {
          ({ run } = await apiComposeScriptStatus(hostId, groupName));
        } catch {
          /* one failed status poll is not the script failing; try again next tick */
        }
      }
      if (this.selectedHostId !== hostId) return;
      await this.fetchContainers({ fresh: true });
      const message = scriptRunError(run, action, groupName);
      if (message) this.containersError = message;
    },
    // A row on the Hosts tab: switch to that host (if it isn't already the one selected), then to the
    // view the row asked for - List for the row itself, Activity for its open-alerts count.
    async openHost({ id, view }) {
      if (id !== this.selectedHostId) this.selectHost(id);
      await this.setView(view);
    },
    selectContainerById(id) {
      this.settingsOpen = false;
      this.selectedContainerId = this.selectedContainerId === id ? null : id;
    },
    // The List view's "Logs" button used to pop open the standalone bottom log-viewer modal - now
    // it takes you to the Logs tab instead, with this container opened there in single-pane mode,
    // where the multi-pane/sync/match-strip machinery lives. The detail panel's own Logs button
    // (@open-log-viewer -> openLogViewer) deliberately still opens the bottom viewer in place:
    // that one is for reading a container's logs *without* leaving List/Flow and losing the
    // selection, which is a different thing to ask for, not a second copy of this.
    async openLogsFor(id) {
      if (!this.canLogs) return;
      this.settingsOpen = false;
      this.logsTabOpenId = id;
      await this.setView('logs');
      // Let LogsView mount and its own mounted() read logsTabOpenId before clearing it - otherwise
      // a later plain click on the Logs nav tab would keep force-reopening this same container.
      await this.$nextTick();
      this.logsTabOpenId = null;
    },
    // The Activity tab's "Logs" button on an alert: the same hand-off as openLogsFor, plus the time.
    async openLogsAt({ containerId, tsMs }) {
      this.logsTabSeekTsMs = tsMs;
      await this.openLogsFor(containerId);
      this.logsTabSeekTsMs = null;
    },
    closeDetail() {
      this.selectedContainerId = null;
    },
    openMetrics(id) {
      this.metricsContainerId = id;
    },
    closeMetrics() {
      this.metricsContainerId = null;
    },
    openLogViewer() {
      if (!this.canLogs) return;
      if (!this.selectedContainerId) return;
      this.logViewerOpen = true;
    },
    closeLogViewer() {
      this.logViewerOpen = false;
      this.logViewerFullscreen = false;
    },
    async logout() {
      await apiLogout();
      // The Logs tab's remembered panes are per browser tab, not per account - so signing out has
      // to drop them, or the next person to sign in here arrives at a selection someone else made.
      clearAllOpenPanes();
      window.location.href = '/login';
    },
    toggleSettings() {
      // Both panels are fixed to the same right-hand 520px slot - only one at a time makes sense.
      // Clicking the button while it's already open closes it, same as clicking a container card
      // toggles the detail panel below.
      if (this.settingsOpen) {
        this.settingsOpen = false;
        return;
      }
      this.selectedContainerId = null;
      this.settingsOpen = true;
    },
    closeSettings() {
      this.settingsOpen = false;
    },
  },
  template: `
    <div class="app">
      <div v-if="bootError" class="boot-error" role="alert">
        <p>OpenDockWatch failed to load: {{ bootError }}</p>
        <p class="muted">Check the browser console and the container's logs for more detail, then reload.</p>
      </div>
      <template v-else>
      <header class="topbar">
        <h1><button type="button" class="brand-home" @click="goHome" title="Go to the default view"><img src="/assets/logo.svg" alt="" class="brand-logo" /><span class="brand-name"><span class="brand-open">Open</span><span class="brand-dock">Dock</span><span class="brand-watch">Watch</span></span></button><span v-if="appVersion" class="brand-version">v{{ appVersion }}</span></h1>
        <select v-model="selectedHostId" aria-label="Host" @change="selectHost(selectedHostId)">
          <option v-for="h in hosts" :key="h.id" :value="h.id">
            {{ h.name }} {{ h.reachable ? '' : '(unreachable)' }}
          </option>
        </select>
        <nav class="view-toggle" aria-label="Views">
          <button
            v-for="g in visibleViewGroups"
            :key="g.id"
            :class="{active: currentGroup && currentGroup.id === g.id}"
            :aria-current="currentGroup && currentGroup.id === g.id ? 'page' : null"
            @click="openGroup(g.id)"
          >
            {{ g.label }}<span v-if="g.id === 'activity' && openAlertsCount" class="alert-count-badge">{{ openAlertsCount }}<span class="visually-hidden"> open alert{{ openAlertsCount === 1 ? '' : 's' }}</span></span>
          </button>
        </nav>
        <span v-if="!isAdmin" class="readonly-badge" title="Read-only account - no start/stop/restart access">Read-only</span>
        <button v-if="isAdmin" class="settings-btn" @click="toggleSettings" title="Settings" :aria-expanded="String(settingsOpen)">⚙ Settings</button>
        <button class="logout-btn" @click="logout">Logout</button>
      </header>

      <div v-if="showSubbar" class="subbar" :class="{ 'with-detail': detailPanelVisible || settingsOpen, 'settings-open': settingsOpen }">
        <div v-if="currentGroup && currentGroup.views.length > 1" class="view-toggle" role="group" :aria-label="currentGroup.label + ' views'">
          <button
            v-for="v in currentGroup.views"
            :key="v.id"
            :class="{active: view === v.id}"
            :aria-current="view === v.id ? 'page' : null"
            @click="setView(v.id)"
          >{{ v.label }}</button>
        </div>
        <!-- LogsView teleports its Single/Multi toggle here, so it sits where List/Flow do. -->
        <div v-if="view === 'logs'" id="subbar-logs-slot"></div>
        <div v-if="showStateFilter" class="view-toggle subbar-filter" role="group" aria-label="Show containers">
          <button :class="{active: stateFilter==='all'}" :aria-pressed="String(stateFilter==='all')" @click="stateFilter='all'">All</button>
          <button :class="{active: stateFilter==='running'}" :aria-pressed="String(stateFilter==='running')" @click="stateFilter='running'">Running</button>
          <button :class="{active: stateFilter==='stopped'}" :aria-pressed="String(stateFilter==='stopped')" @click="stateFilter='stopped'">Stopped</button>
        </div>
      </div>

      <p v-if="containersError" class="error" role="alert">{{ containersError }}</p>

      <host-card
        v-if="hostInfo && !logViewerFullscreen && !flowFullscreen && (view === 'list' || view === 'flow')"
        :host-info="hostInfo"
        :host-name="currentHostName"
        :host-id="selectedHostId"
        :agent="currentHost && currentHost.type === 'agent' ? currentHost.agent : null"
        :metrics-history="hostMetricsHistory"
        :disk-usage="diskUsage"
        :disk-usage-error="diskUsageError"
        :with-detail="detailPanelVisible || settingsOpen"
        :class="{ 'settings-open': settingsOpen }"
        v-model:fullscreen="hostCardFullscreen"
      ></host-card>

      <div
        v-show="!logViewerFullscreen && !hostCardFullscreen"
        class="layout"
        :class="{ 'with-detail': detailPanelVisible || settingsOpen, 'settings-open': settingsOpen }"
      >
        <main class="main">
          <div v-show="view === 'list'">
            <container-list
              :grouped-containers="groupedContainers"
              :stats="stats"
              :metrics-view="containerMetricsView"
              :action-in-flight="actionInFlight"
              :group-action-in-flight="groupActionInFlight"
              :selected-container-id="selectedContainerId"
              :can-act="canAct"
              :can-logs="canLogs"
              :host-mem-total-bytes="hostInfo ? hostInfo.memTotalBytes : null"
              :host-id="selectedHostId"
              @select="selectContainerById"
              @action="doAction"
              @group-action="doGroupAction"
              @open-logs="openLogsFor"
              @open-metrics="openMetrics"
            ></container-list>
            <p v-if="!loadingContainers && !containers.length" class="muted">No containers found.</p>
          </div>

          <flow-view
            v-show="view === 'flow'"
            :topology="topology"
            :host-id="selectedHostId"
            :selected-container-id="selectedContainerId"
            :state-filter="stateFilter"
            v-model:fullscreen="flowFullscreen"
            @select="selectContainerById"
          ></flow-view>

          <logs-view
            v-if="view === 'logs'"
            :host-id="selectedHostId"
            :grouped-containers="groupedContainers"
            :open-container-id="logsTabOpenId"
            :open-seek-ts-ms="logsTabSeekTsMs"
          ></logs-view>

          <activity-view
            v-if="view === 'activity'"
            :host-id="selectedHostId"
            :alerts="alerts"
            :alert-action-error="alertActionError"
            :is-admin="isAdmin"
            :can-logs="canLogs"
            :container-ids="containerIds"
            @open-logs="openLogsAt"
            @ack="ackAlertAction"
            @ack-all="ackAllAlertsAction"
            @clear-alerts="clearAlertsAction"
          ></activity-view>

          <uptime-report v-if="view === 'uptime'" :host-id="selectedHostId"></uptime-report>

          <resources-view v-if="view === 'resources'" :host-id="selectedHostId"></resources-view>

          <hosts-overview v-if="view === 'overview'" :selected-host-id="selectedHostId" @open-host="openHost"></hosts-overview>
        </main>

        <container-detail
          v-if="detailPanelVisible"
          :container="selectedContainer"
          :stats="stats"
          :host-id="selectedHostId"
          :is-admin="isAdmin"
          :can-act="canAct"
          :can-top="canTop"
          :can-logs="canLogs"
          :action-in-flight="actionInFlight"
          @close="closeDetail"
          @action="doAction"
          @open-log-viewer="openLogViewer"
        ></container-detail>
      </div>

      <log-viewer
        v-if="logViewerOpen"
        :host-id="selectedHostId"
        :container-id="selectedContainerId"
        :container-name="selectedContainer ? selectedContainer.name : ''"
        :with-detail="detailPanelVisible"
        v-model:fullscreen="logViewerFullscreen"
        v-model:wrap="logViewerWrap"
        @close="closeLogViewer"
      ></log-viewer>

      <settings-panel v-if="settingsOpen" @close="closeSettings" @hosts-changed="loadHosts" @default-view-changed="defaultView = $event"></settings-panel>

      <container-metrics-modal
        v-if="metricsContainerId && selectedHostId"
        :key="metricsContainerId"
        :host-id="selectedHostId"
        :container-id="metricsContainerId"
        :container-name="metricsContainer ? metricsContainer.name : metricsContainerId"
        @close="closeMetrics"
      ></container-metrics-modal>
      </template>
    </div>
  `,
});

// Vue's own catch-all for anything thrown inside a component's render/lifecycle/watcher - the
// window listeners above only see errors outside Vue's tracking (vendor scripts, bare promises).
// Without this, a bug in a child component during boot failed exactly like a network hang: no
// console output, '#app' stuck on whatever it last rendered.
app.config.errorHandler = (err, instance, info) => {
  console.error('[opendockwatch] vue error', info, err);
  // `info` (the Vue lifecycle hook that threw) is the useful half here, so it goes in the source
  // slot rather than being dropped - "render function" vs "watcher callback" narrows it a lot.
  reportOnce('vue', errText(err), info, null);
};

app.mount('#app');
