import { MAX_ACTIVITY_EVENTS } from '../constants.js';
import { apiGetEvents, apiClearEvents, eventsStreamUrl } from '../api.js';
import { eventSeverity } from '../format.js';
import { groupCounts } from '../lib/activityCounts.js';
import { filterAlerts, filterEvents } from '../lib/activityFilter.js';
import ConfirmButton from './ConfirmButton.js';

// The Activity tab: an alerts column (search + acknowledge) and an events column (SSE-backed
// search). Mounted fresh (v-if) each time opened, so its own mounted()/beforeUnmount() own the
// events stream. `alerts` stay fetched by the root every poll (the topbar badge needs them too),
// so clearing them is emitted up rather than handled locally; events are this component's own
// fetched/streamed state, so clearing them is handled entirely in-place.
export default {
  name: 'ActivityView',
  components: { ConfirmButton },
  props: {
    hostId: { type: String, required: true },
    alerts: { type: Array, default: () => [] },
    // The last failed acknowledge or clear (app.js owns those actions), shown above the list.
    alertActionError: { type: String, default: null },
    isAdmin: { type: Boolean, default: false },
    canLogs: { type: Boolean, default: true },
    // Ids of the containers that exist on this host right now - an alert for one that has since been
    // removed or recreated has no log left to jump to.
    containerIds: { type: Array, default: () => [] },
  },
  emits: ['ack', 'ack-all', 'clear-alerts', 'open-logs'],
  data() {
    return {
      alertSearch: '',
      eventSearch: '',
      // Set by clicking a badge, and deliberately not the same field as the search above it.
      alertRuleFilter: '',
      eventActionFilter: '',
      events: [],
      eventsActionError: null,
      alertsAtTop: true,
      eventsAtTop: true,
      // Measured, not guessed - see updateWrapHeight.
      wrapHeightPx: 420,
    };
  },
  computed: {
    // Acknowledge-all acts on every open alert for this host, not just the ones the current
    // search happens to match - clearing the badge should always actually clear the badge.
    existingContainerIds() {
      return new Set(this.containerIds);
    },
    hasUnacknowledged() {
      return this.alerts.some((a) => !a.acknowledged);
    },
    alertView() {
      return filterAlerts(this.alerts, { search: this.alertSearch, rule: this.alertRuleFilter });
    },
    eventView() {
      return filterEvents(this.events, { search: this.eventSearch, action: this.eventActionFilter });
    },
    searchedAlerts() {
      return this.alertView.shown;
    },
    searchedEvents() {
      return this.eventView.shown;
    },
    // Counted off the *searched* lists, not the raw ones, so the badges describe the rows the
    // search left - a breakdown that disagreed with the list under it would be worse than none.
    // Not off the badge-filtered ones though: see docs/architecture/frontend.md. Alerts group by rule and carry their
    // severity for colouring; events group by action.
    alertCounts() {
      return groupCounts(this.alertView.searched, (a) => a.rule, { metaOf: (a) => a.severity });
    },
    eventCounts() {
      return groupCounts(this.eventView.searched, (e) => e.action, { metaOf: (e) => e.severity });
    },
  },
  watch: {
    hostId() {
      this.eventsActionError = null;
      this.loadEvents();
    },
  },
  created() {
    this._stream = null;
  },
  mounted() {
    this.loadEvents();
    this.updateWrapHeight();
    // document.body doesn't actually resize with the viewport (its box is content-driven, not
    // viewport-driven - a ResizeObserver on it never fires just because the window did), so the
    // window's own resize event is the real signal here, not a proxy for it.
    window.addEventListener('resize', this.updateWrapHeight);
  },
  beforeUnmount() {
    this.closeStream();
    window.removeEventListener('resize', this.updateWrapHeight);
  },
  methods: {
    // Shared by the alert and event rows: both name a container and a time, and both can only jump
    // to a log that still exists.
    logsTitle(containerId) {
      return this.existingContainerIds.has(containerId)
        ? "Open this container's log at the time of the alert"
        : 'This container no longer exists on this host';
    },
    updateWrapHeight() {
      const el = this.$refs.wrap;
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      // 16px so the panel border doesn't sit flush against the very bottom edge of the window.
      this.wrapHeightPx = Math.max(420, Math.floor(window.innerHeight - top - 16));
    },
    // Severity is attached once here and in openStream, not derived in the template - a method call
    // from a v-for re-runs on every render, including the 5s poll's. Same reasoning as logLines.js.
    withSeverity(event) {
      return { ...event, severity: eventSeverity(event.action) };
    },
    async loadEvents() {
      if (!this.hostId) return;
      try {
        this.events = (await apiGetEvents(this.hostId, { limit: 200 })).map(this.withSeverity);
      } catch {
        /* events are best-effort */
      }
      this.openStream();
    },
    openStream() {
      this.closeStream();
      this._stream = new EventSource(eventsStreamUrl(this.hostId));
      this._stream.onmessage = (e) => {
        try {
          const event = JSON.parse(e.data);
          this.events.unshift(this.withSeverity(event));
          if (this.events.length > MAX_ACTIVITY_EVENTS) this.events.length = MAX_ACTIVITY_EVENTS;
        } catch {
          /* ignore malformed event */
        }
      };
    },
    closeStream() {
      if (this._stream) {
        this._stream.close();
        this._stream = null;
      }
    },
    async clearEvents() {
      if (!this.hostId) return;
      try {
        await apiClearEvents(this.hostId);
        this.events = [];
        this.eventsActionError = null;
      } catch (err) {
        this.eventsActionError = `Could not clear the events: ${err.message}`;
      }
    },
    formatEventTime(ts) {
      return new Date(ts).toLocaleTimeString();
    },
    onAlertsScroll() {
      const el = this.$refs.alertsListView;
      if (el) this.alertsAtTop = el.scrollTop < 40;
    },
    scrollAlertsToTop() {
      const el = this.$refs.alertsListView;
      if (el) el.scrollTop = 0;
      this.alertsAtTop = true;
    },
    onEventsScroll() {
      const el = this.$refs.eventsListView;
      if (el) this.eventsAtTop = el.scrollTop < 40;
    },
    scrollEventsToTop() {
      const el = this.$refs.eventsListView;
      if (el) el.scrollTop = 0;
      this.eventsAtTop = true;
    },
    // Badges double as filter toggles, on their own exact-match field rather than the search box -
    // clicking the active badge clears it. Both filters apply together, so a search can be narrowed
    // to one rule/action and vice versa.
    toggleAlertFilter(key) {
      this.alertRuleFilter = this.alertRuleFilter === key ? '' : key;
    },
    toggleEventFilter(key) {
      this.eventActionFilter = this.eventActionFilter === key ? '' : key;
    },
    clearAlertFilters() {
      this.alertSearch = '';
      this.alertRuleFilter = '';
    },
    clearEventFilters() {
      this.eventSearch = '';
      this.eventActionFilter = '';
    },
  },
  template: `
    <div class="activity-wrap" ref="wrap" :style="{ height: wrapHeightPx + 'px' }">
      <div class="activity-column">
        <div class="log-section-header">
          <h3>Alerts</h3>
          <div class="activity-badges">
            <button
              type="button"
              v-for="c in alertCounts.shown"
              :key="c.key"
              class="activity-badge"
              :class="['severity-' + (c.meta || 'warning'), { active: alertRuleFilter === c.key }]"
              :title="(alertRuleFilter === c.key ? 'Stop filtering by ' : 'Filter by ') + c.key + ' (' + c.count + ')'"
              :aria-pressed="String(alertRuleFilter === c.key)"
              @click="toggleAlertFilter(c.key)"
            >{{ c.key }} <b>{{ c.count }}</b></button>
            <span
              v-if="alertCounts.hidden.length"
              class="activity-badge activity-badge-more"
              :title="alertCounts.hidden.map(h => h.count + ' × ' + h.key).join(', ')"
            >+{{ alertCounts.hidden.length }} more <b>{{ alertCounts.hiddenTotal }}</b></span>
          </div>
          <button v-if="isAdmin && hasUnacknowledged" class="small-btn" @click="$emit('ack-all')">Acknowledge all</button>
          <button v-if="alertSearch || alertRuleFilter" class="small-btn" @click="clearAlertFilters">Clear filters</button>
          <confirm-button
            v-if="isAdmin && alerts.length"
            label="Clear alerts"
            hint="Hides every alert on this host - the alert engine is unaffected"
            @confirm="$emit('clear-alerts')"
          ></confirm-button>
        </div>
        <div class="search-clear-wrap activity-search-wrap">
          <input type="text" v-model="alertSearch" placeholder="Search alerts…" aria-label="Search alerts" class="activity-search" />
          <button aria-label="Clear alert search" v-if="alertSearch" class="filter-clear-btn" @click="alertSearch = ''" title="Clear search">✕</button>
        </div>
        <p v-if="alertActionError" class="error" role="alert">{{ alertActionError }}</p>
        <p v-if="!searchedAlerts.length" class="muted">{{ alerts.length ? 'No matching alerts.' : 'No alerts.' }}</p>
        <div v-else class="activity-list-wrap">
          <div class="activity-list" ref="alertsListView" @scroll="onAlertsScroll">
            <div v-for="a in searchedAlerts" :key="a.id" class="alert-row" :class="'severity-' + a.severity">
              <div class="alert-row-main">
                <strong>{{ a.rule }}</strong>
                <span class="alert-time">{{ formatEventTime(a.ts) }}</span>
                <span v-if="a.resolved_at" class="alert-resolved">resolved {{ formatEventTime(a.resolved_at) }}</span>
              </div>
              <div class="alert-message">{{ a.message }}</div>
              <div class="alert-row-actions">
                <button
                  v-if="a.container_id && canLogs"
                  class="small-btn"
                  :disabled="!existingContainerIds.has(a.container_id)"
                  :title="logsTitle(a.container_id)"
                  @click="$emit('open-logs', { containerId: a.container_id, tsMs: a.ts })"
                >
                  Logs
                </button>
                <button v-if="isAdmin && !a.acknowledged" class="small-btn" @click="$emit('ack', a)">Acknowledge</button>
                <span v-else-if="a.acknowledged" class="ack-tick">✓ Acknowledged</span>
              </div>
            </div>
          </div>
          <button v-show="!alertsAtTop" class="scroll-top-btn" @click="scrollAlertsToTop" title="Scroll to top">&#8593; Top</button>
        </div>
      </div>
      <div class="activity-column">
        <div class="log-section-header">
          <h3>Events</h3>
          <div class="activity-badges">
            <button
              type="button"
              v-for="c in eventCounts.shown"
              :key="c.key"
              class="activity-badge"
              :class="[c.meta ? 'severity-' + c.meta : null, { active: eventActionFilter === c.key }]"
              :title="(eventActionFilter === c.key ? 'Stop filtering by ' : 'Filter by ') + c.key + ' (' + c.count + ')'"
              :aria-pressed="String(eventActionFilter === c.key)"
              @click="toggleEventFilter(c.key)"
            >{{ c.key }} <b>{{ c.count }}</b></button>
            <span
              v-if="eventCounts.hidden.length"
              class="activity-badge activity-badge-more"
              :title="eventCounts.hidden.map(h => h.count + ' × ' + h.key).join(', ')"
            >+{{ eventCounts.hidden.length }} more <b>{{ eventCounts.hiddenTotal }}</b></span>
          </div>
          <button v-if="eventSearch || eventActionFilter" class="small-btn" @click="clearEventFilters">Clear filters</button>
          <confirm-button
            v-if="isAdmin && events.length"
            label="Clear events"
            hint="Hides every event on this host - restart counts and crash-loop detection are unaffected"
            @confirm="clearEvents"
          ></confirm-button>
        </div>
        <div class="search-clear-wrap activity-search-wrap">
          <input type="text" v-model="eventSearch" placeholder="Search events…" aria-label="Search events" class="activity-search" />
          <button aria-label="Clear event search" v-if="eventSearch" class="filter-clear-btn" @click="eventSearch = ''" title="Clear search">✕</button>
        </div>
        <p v-if="eventsActionError" class="error" role="alert">{{ eventsActionError }}</p>
        <p v-if="!searchedEvents.length" class="muted">{{ events.length ? 'No matching events.' : 'No events yet.' }}</p>
        <div v-else class="activity-list-wrap">
          <div class="activity-list" ref="eventsListView" @scroll="onEventsScroll">
            <table class="containers">
              <thead><tr><th>Time</th><th>Container</th><th>Action</th><th></th></tr></thead>
              <tbody>
                <tr v-for="(e, i) in searchedEvents" :key="i" class="event-row" :class="e.severity ? 'severity-' + e.severity : null">
                  <td class="muted">{{ formatEventTime(e.ts) }}</td>
                  <td>{{ e.containerName || e.containerId || '—' }}</td>
                  <td class="event-action">{{ e.action }}</td>
                  <td class="event-logs">
                    <button
                      v-if="e.containerId && canLogs"
                      class="small-btn"
                      :disabled="!existingContainerIds.has(e.containerId)"
                      :title="logsTitle(e.containerId)"
                      @click="$emit('open-logs', { containerId: e.containerId, tsMs: e.ts })"
                    >
                      Logs
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <button v-show="!eventsAtTop" class="scroll-top-btn" @click="scrollEventsToTop" title="Scroll to top">&#8593; Top</button>
        </div>
      </div>
    </div>
  `,
};
