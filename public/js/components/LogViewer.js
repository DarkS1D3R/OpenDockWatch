import { LOG_PAGE_LINES } from '../constants.js';
import { logsUrl, downloadLogsUrl, apiGetLogHistory } from '../api.js';
import { createLogStream } from '../lib/logStream.js';
import { closestIndexByTs, topIndexByOffset } from '../lib/logSync.js';
import { maxPaneHeight, shouldTogglePause, statusBadge } from '../lib/logPane.js';
import { decorateLines, selectLines, hitIndexFor, stepHitId } from '../lib/logLines.js';
import { pushCapped } from '../lib/logBuffer.js';
import {
  streamTailFor,
  maxLinesFor,
  oldestTimestamp,
  newestTimestamp,
  timestampOf,
  idAbove,
  prependPage,
  appendPage,
  seekCursorFor,
} from '../lib/logHistory.js';
import { JUMP_PRESETS, toLocalInputValue, parseLocalInputValue, jumpError, utcOffsetLabel } from '../lib/logJump.js';
import LogMatchPane from './LogMatchPane.js';

// How little of the log body the match strip may leave behind. The body's floor, so it stays here
// rather than moving into LogMatchPane with the strip's own bounds: this component is the only one
// that can measure the body, and it tells the strip what it may take via maxHeightFor below.
const MIN_LOG_BODY_PX = 120;
const LEVELS = [
  { key: 'error', label: 'Error' },
  { key: 'warn', label: 'Warn' },
  { key: 'info', label: 'Info' },
  { key: 'debug', label: 'Debug' },
];

// The full-size log panel: level/filter/tail controls, download, fullscreen, and the streamed
// log body. Also renders `embedded` in LogsView's multi-pane grid (fullscreen/wrap/close/sync
// controls differ by mode - see docs/architecture/frontend.md for the full embedded/multiPane/sync design).
export default {
  name: 'LogViewer',
  // Registered locally, the same way SettingsPanel registers its five tabs: root registration in
  // app.js is local to the root, so a nested component has to be declared by its own parent.
  components: { LogMatchPane },
  props: {
    hostId: { type: String, required: true },
    containerId: { type: String, required: true },
    containerName: { type: String, default: '' },
    withDetail: { type: Boolean, default: false },
    fullscreen: { type: Boolean, default: false },
    embedded: { type: Boolean, default: false },
    multiPane: { type: Boolean, default: false },
    syncEnabled: { type: Boolean, default: true },
    isMain: { type: Boolean, default: false },
    // Whether long lines wrap or run off the side with a horizontal scrollbar. Standalone owns
    // this via its own header toggle (v-model); embedded panes never render that toggle - LogsView
    // has one wrap toggle for the whole tab and feeds this prop straight down instead.
    wrap: { type: Boolean, default: true },
    // A timestamp to scroll to once this pane's first real burst of lines has loaded, instead of
    // live-tailing at the bottom - LogsView sets this when opening a pane into an already-scrolled
    // group. Read once at mount, in startStream; a later prop change doesn't re-trigger it.
    joinAtTsMs: { type: Number, default: null },
    // Opens the pane on the log around this time instead of at the live tail (the Activity tab's
    // "Logs" button on an alert). Read once at mount; see seek().
    seekToTsMs: { type: Number, default: null },
  },
  emits: ['close', 'update:fullscreen', 'update:wrap', 'scroll-sync', 'toggle-sync', 'set-main'],
  data() {
    return {
      tail: this.seekToTsMs != null ? 'all' : 1000,
      // The line a seek landed on, marked for a few seconds so it can be found in the surrounding text.
      targetLineId: null,
      filter: '',
      regexMode: false,
      levelOptions: LEVELS,
      levels: { error: true, warn: true, info: true, debug: true },
      lines: [],
      atBottom: true,
      loading: false,
      // Set by the stream when it hands its connection back while the tab is in the background -
      // rendered as a note in the header so a pane that has stopped updating never looks like a
      // container that has simply gone quiet.
      suspended: false,
      showTimestamps: true,
      // The narrow-pane fallback for the level toggle - a dropdown instead of four buttons wide
      // enough to clutter a half/quarter-width pane. Which one is visible is a CSS container-query
      // call on the pane's own width, but this open/closed state exists regardless of which shows.
      levelsMenuOpen: false,
      // "Go to time": the picker's popover, its datetime-local value and why a value was refused.
      jumpMenuOpen: false,
      jumpValue: '',
      jumpErrorText: null,
      jumpPresets: JUMP_PRESETS,
      // Which matching line the search-hits box is parked on, held as that line's id rather than
      // its position - the buffer trims from the front while tailing, so a position stops meaning
      // the same line. null is "nothing picked yet", which reads as the first hit. See lib/logLines.js.
      activeMatchId: null,
      // Clicking a hit sets this instead of clearing the filter - filteredLines then keeps every
      // line (context included) rather than just the matches, while the hits box/count still track
      // matches only via matchLines. Typing a new filter term drops back out of it (see the filter
      // watcher); clearing the filter entirely just turns searchActive off, which hides all of it.
      revealAll: false,
      // Manual pause (space bar / the status badge), distinct from `suspended` above: the stream
      // stays connected and its lines are buffered off-screen in _pendingLines, so resuming shows
      // what arrived rather than re-tailing. Dropping the connection would cost a re-tail instead.
      paused: false,
      pendingCount: 0,
      // "All" only: a page of history is being fetched ('older' | 'newer'), the window has reached the
      // very start of the log, the window no longer reaches the live tail (the stream is stopped
      // until it does), and the last page failure - together they drive the banner over the log.
      paging: null,
      atStart: false,
      detached: false,
      pagingError: null,
      // The filtered-results strip: the match list rendered under the log body as its own
      // scrollable pane, single-pane only (multiPane has no room). Off by default - see matchPaneVisible.
      showMatchPane: false,
      // The strip's dragged height. Owned here rather than by LogMatchPane (which does all the
      // dragging) because the list is v-if'd twice over - this pane's toggle, then searchActive -
      // and a height held inside the child would be lost the moment either one closes.
      matchListHeight: null,
    };
  },
  computed: {
    testRegex() {
      if (!this.regexMode) return null;
      const pattern = this.filter.trim();
      if (!pattern) return null;
      try {
        return new RegExp(pattern, 'i');
      } catch {
        return null;
      }
    },
    regexError() {
      if (!this.regexMode || !this.filter.trim()) return null;
      return this.testRegex ? null : 'Invalid regex';
    },
    // The per-line level/timestamp/HTML work this used to do on every recompute now happens once
    // per line in appendLines - see lib/logLines.js for why that mattered at four panes.
    // The match strip already lists the hits, so narrowing the body to them as well would hide the
    // surrounding context the strip exists to jump *into* - it makes revealAll's behaviour the
    // default while it's open, rather than something you get only after clicking a hit.
    showAllLines() {
      return this.revealAll || this.matchPaneVisible;
    },
    filteredLines() {
      return selectLines(this.lines, {
        levels: this.levels,
        filterText: this.filter.trim(),
        regexMode: this.regexMode,
        testRegex: this.testRegex,
        hideNonMatching: !this.showAllLines,
      });
    },
    // The actual hit list, independent of revealAll - the count/prev/next controls step through
    // matches only, even while filteredLines is showing every line for context. Derived from
    // filteredLines rather than a second selectLines pass - see docs/architecture/frontend.md.
    matchLines() {
      if (!this.searchActive) return [];
      return this.filteredLines.filter((l) => l.isMatch);
    },
    searchActive() {
      return !!this.filter.trim() && !this.regexError;
    },
    // Resolves the id back to a position in matchLines on every render, so the highlight follows
    // its line as the list shifts underneath it (append, trim, level toggle) instead of staying put
    // while the lines move past. Computed, so the lookup runs once per render pass, not per line.
    activeHitIndex() {
      return hitIndexFor(this.matchLines, this.activeMatchId);
    },
    // The concrete id activeHitIndex resolved to (including the "null cursor = first hit" fallback)
    // - what the template actually compares against, since filteredLines and matchLines can now be
    // different arrays with different indices for the same line.
    activeHitId() {
      const idx = this.activeHitIndex;
      return idx >= 0 ? this.matchLines[idx].id : null;
    },
    // Single-pane only: a quarter-width pane in the 4-up grid has no vertical room to give up,
    // and the strip would push the log body down to nothing. The standalone viewer counts as
    // single too - it's one pane with the whole width, which is exactly what this wants.
    matchPaneVisible() {
      return this.showMatchPane && !this.multiPane;
    },
    // How many lines this pane may hold - follows the tail selection, see maxLinesFor.
    maxLines() {
      return maxLinesFor(this.tail);
    },
    pagingNote() {
      if (this.paging) return `Loading ${this.paging} lines…`;
      if (this.pagingError) return this.pagingError;
      const notes = [];
      if (this.atStart) notes.push('Start of log');
      if (this.detached) notes.push('Not live - scroll down to load newer lines');
      return notes.join(' · ') || null;
    },
    statusBadge() {
      return statusBadge({ paused: this.paused, suspended: this.suspended, pendingCount: this.pendingCount });
    },
  },
  created() {
    this._stream = null;
    this._programmatic = false;
    this._syncRaf = null;
    this._pendingJoinTsMs = null;
    this._streamGen = 0;
    this._retryPagingAt = 0;
    // Set while re-attaching to the stream after paging forward: drops the tail lines the window
    // already holds, and `_idBase` keeps the stream's ids (restarting at 0) clear of the window's.
    this._afterTs = null;
    this._idBase = 0;
    // Deliberately not reactive: this holds up to maxLines decorated lines that nothing
    // renders while paused, so reactivity on it would be pure overhead. pendingCount carries the
    // only part the template needs.
    this._pendingLines = [];
    this._hovered = false;
  },
  watch: {
    // A new search term (or flipping regex mode) is a new hit list, so the cursor goes back to the
    // first of them rather than staying on a line that may not even match any more. Also drops
    // revealAll - typing a further term means "search again", i.e. narrow back down to just the
    // hits, per selectMatch below. An edit down to an empty filter turns searchActive off instead,
    // which is what actually hides the hits box/highlighting - revealAll itself being stale by then
    // doesn't matter, since nothing reads it while search is inactive.
    filter() {
      this.revealAll = false;
      this.resetMatchCursor();
    },
    regexMode() {
      this.revealAll = false;
      this.resetMatchCursor();
    },
  },
  mounted() {
    if (this.seekToTsMs != null) this.seek(this.seekToTsMs);
    else this.startStream();
    // Embedded instances sit in a fixed spot inside the Logs tab's layout and get remounted every
    // time the active container changes (keyed by container id) - scrolling the page to align them
    // would jump the whole tab on every click instead of just swapping the stream underneath it.
    if (!this.embedded) {
      this.$nextTick(() => {
        const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        this.$el.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
      });
    }
    document.addEventListener('click', this.onDocumentClick);
    document.addEventListener('keydown', this.onKeydown);
  },
  beforeUnmount() {
    clearTimeout(this._targetTimer);
    if (this._stream) {
      this._stream.stop();
      this._stream = null;
    }
    if (this._syncRaf) cancelAnimationFrame(this._syncRaf);
    document.removeEventListener('click', this.onDocumentClick);
    document.removeEventListener('keydown', this.onKeydown);
  },
  methods: {
    // The measuring half of the strip's resize, and the only half that has to live here: the strip
    // may take whatever the log body can spare above MIN_LOG_BODY_PX, and this is the only
    // component that can see the body. Passed to LogMatchPane as a function rather than a number
    // because offsetHeight is not reactive - the cap has to be read at the moment of the drag.
    matchMaxHeightFor(paneHeight) {
      const body = this.$refs.logView;
      if (!body) return paneHeight;
      return maxPaneHeight({ paneHeight, bodyHeight: body.offsetHeight, minBodyHeight: MIN_LOG_BODY_PX });
    },
    // `keep` re-attaches to the live tail without discarding the window: only lines newer than
    // `afterTs` are taken, and their ids continue on from the window's.
    startStream({ keep = false, afterTs = null } = {}) {
      if (this._stream) this._stream.stop();
      if (!keep) {
        this.lines = [];
        this.atBottom = true;
        this.resetHistory();
      }
      this._afterTs = keep ? afterTs : null;
      this._idBase = keep ? idAbove(this.lines) : 0;
      // logStream restarts line ids from 0 for a new source, so a cursor held across one would
      // point at whatever unrelated line inherits that id. Same reason in onReset below.
      this.activeMatchId = null;
      this.revealAll = false;
      // A fresh stream is never suspended - the flag would otherwise survive from the stream this
      // one replaces (e.g. changing the tail size) and leave a live pane labelled paused.
      this.suspended = false;
      this.paused = false;
      this.clearPending();
      this._pendingJoinTsMs = this.joinAtTsMs;
      this._stream = createLogStream({
        url: logsUrl(this.hostId, this.containerId, streamTailFor(this.tail)),
        onFlush: (lines) => this.appendLines(lines),
        onLoadingChange: (loading) => {
          this.loading = loading;
        },
        // The stream gives its connection back while the tab is backgrounded and reconnects from
        // the tail on return, so what's on screen has to go with it or the tail arrives twice.
        onReset: () => {
          this.lines = [];
          this.atBottom = true;
          this.activeMatchId = null;
          this.revealAll = false;
          // Unpause rather than hold: the reset just wiped whatever was being read, so staying
          // paused would leave an empty pane that never fills - which reads as broken, not paused.
          this.paused = false;
          this.clearPending();
          this.resetHistory();
        },
        onSuspendChange: (suspended) => {
          this.suspended = suspended;
        },
      });
      this._stream.start();
    },
    // A new or re-tailed stream starts from the tail, so any history paged in for the previous one
    // is gone, and a page fetch still in flight is stale (the generation check discards it).
    resetHistory() {
      this._streamGen++;
      this._afterTs = null;
      this._idBase = 0;
      this.paging = null;
      this.atStart = false;
      this.detached = false;
      this.pagingError = null;
    },
    // The window ran past the live tail, so nothing newer than its last line is loaded. The stream
    // is stopped rather than left running: its lines would land after a gap.
    detach() {
      if (this._stream) {
        this._stream.stop();
        this._stream = null;
      }
      this.detached = true;
      this.paused = false;
      this.suspended = false;
      this.loading = false;
      this.clearPending();
    },
    // The window has caught up with the present: rejoin the stream, taking only what is newer.
    reattach() {
      this.detached = false;
      this.startStream({ keep: true, afterTs: newestTimestamp(this.lines) });
    },
    // The line at the top of the viewport and how far into it the scroll is, so a page spliced in
    // above or trimmed from below can put the same line back where it was.
    captureAnchor() {
      const el = this.$refs.logView;
      if (!el || !el.children.length) return null;
      const idx = topIndexByOffset(el.children.length, (i) => el.children[i].offsetTop, el.scrollTop);
      const line = idx === -1 ? null : this.filteredLines[idx];
      return line ? { id: line.id, offset: el.scrollTop - el.children[idx].offsetTop } : null;
    },
    restoreAnchor(anchor) {
      const el = this.$refs.logView;
      if (!el || !anchor) return;
      const idx = this.filteredLines.findIndex((l) => l.id === anchor.id);
      const child = idx === -1 ? null : el.children[idx];
      if (child) this.scrollWithoutBroadcast(() => (el.scrollTop = child.offsetTop + anchor.offset));
    },
    // "All" is a sliding window over the log, not the whole of it: a page is fetched when the user
    // reaches either end, added there, and the same number of lines dropped from the far end. See
    // docs/architecture/server.md for the history route and docs/architecture/frontend.md for the window.
    async loadPage(direction) {
      const older = direction === 'older';
      if (this.tail !== 'all' || this.paging || Date.now() < this._retryPagingAt) return;
      if (older ? this.atStart : !this.detached) return;
      const cursor = older ? oldestTimestamp(this.lines) : newestTimestamp(this.lines);
      if (!cursor) {
        // A window with no stamped line at that end cannot say where to continue from.
        if (older) this.atStart = true;
        else this.startStream();
        return;
      }
      const gen = this._streamGen;
      this.paging = direction;
      try {
        const page = await apiGetLogHistory(this.hostId, this.containerId, older ? { before: cursor } : { after: cursor }, LOG_PAGE_LINES);
        if (gen !== this._streamGen) return;
        this.pagingError = null;
        const anchor = this.captureAnchor();
        if (older) {
          const result = prependPage(this.lines, page.lines, this.maxLines);
          this.lines = result.lines;
          if (!page.more) this.atStart = true;
          if (result.droppedNewer) this.detach();
        } else {
          const result = appendPage(this.lines, page.lines, this.maxLines);
          this.lines = result.lines;
          if (result.droppedOlder) this.atStart = false;
          if (!page.more) this.reattach();
        }
        await this.$nextTick();
        this.restoreAnchor(anchor);
      } catch (err) {
        if (gen !== this._streamGen) return;
        this.pagingError = `Couldn't load ${direction} lines: ${err.message}`;
        this._retryPagingAt = Date.now() + 5000;
      } finally {
        if (gen === this._streamGen) this.paging = null;
      }
    },
    // Opens the window on the log around `tsMs` rather than at the tail: a page from a minute before
    // it, detached from the stream like any window that doesn't reach the present. Everything after
    // that - older, newer, rejoining live - is the same paging as scrolling "All".
    async seek(tsMs) {
      if (this._stream) {
        this._stream.stop();
        this._stream = null;
      }
      this.lines = [];
      this.resetHistory();
      this.detached = true;
      this.loading = true;
      const gen = this._streamGen;
      try {
        const page = await apiGetLogHistory(this.hostId, this.containerId, { after: seekCursorFor(tsMs) }, LOG_PAGE_LINES);
        if (gen !== this._streamGen) return;
        if (!page.lines.length) return this.seekFailed('No log lines from that time on - showing the latest instead');
        this.lines = appendPage([], page.lines, this.maxLines).lines;
        this.atBottom = false;
        // A short page means the window already reaches the present, so go live straight away.
        if (!page.more) this.reattach();
        await this.$nextTick();
        this.centerOnTimestamp(tsMs);
      } catch (err) {
        if (gen === this._streamGen) this.seekFailed(`Couldn't load the log around that time: ${err.message}`);
      } finally {
        if (gen === this._streamGen) this.loading = false;
      }
    },
    // Falls back to the ordinary live tail, with the reason left in the banner.
    seekFailed(message) {
      this.loading = false;
      this.startStream();
      this.pagingError = message;
    },
    // Scrolls the line closest to `tsMs` to the middle of the pane and marks it for a few seconds.
    centerOnTimestamp(tsMs) {
      const el = this.$refs.logView;
      const index = closestIndexByTs(
        this.filteredLines.map((l) => l.tsMs),
        tsMs
      );
      const child = index === -1 || !el ? null : el.children[index];
      if (!child) return;
      this.targetLineId = this.filteredLines[index].id;
      clearTimeout(this._targetTimer);
      this._targetTimer = setTimeout(() => (this.targetLineId = null), 8000);
      this.scrollWithoutBroadcast(() => child.scrollIntoView({ block: 'center' }));
    },
    // Past the window's end is the live tail, so while detached "bottom" means re-tailing.
    jumpToBottom() {
      if (this.detached) this.startStream();
      else this.scrollToBottom();
    },
    appendLines(incoming) {
      let lines = incoming;
      if (this._afterTs) {
        lines = [];
        for (const line of incoming) {
          const ts = timestampOf(line.text);
          if (this._afterTs && ts && ts <= this._afterTs) continue;
          if (ts) this._afterTs = null;
          lines.push(line);
        }
        if (!lines.length) return;
      }
      if (this._idBase) lines = lines.map((l) => ({ ...l, id: l.id + this._idBase }));
      // Paused: buffer instead of rendering, capped at the same maxLines the visible buffer
      // is - a chatty container left paused for an hour must not grow this without bound.
      if (this.paused) {
        pushCapped(this._pendingLines, decorateLines(lines), this.maxLines);
        this.pendingCount = this._pendingLines.length;
        return;
      }
      pushCapped(this.lines, decorateLines(lines), this.maxLines);
      if (this.lines.length >= this.maxLines) this.atStart = false;
      // First real content since a pending join was requested - honor it instead of the normal
      // tail-to-bottom behavior below, then never again for this stream (one-shot).
      if (this._pendingJoinTsMs != null) {
        const tsMs = this._pendingJoinTsMs;
        this._pendingJoinTsMs = null;
        this.atBottom = false;
        this.$nextTick(() => this.scrollToTimestamp(tsMs));
        return;
      }
      // Not a user scroll - tailing live shouldn't broadcast a sync that drags a sibling pane
      // along too, or a pane the user deliberately scrolled back to read history on would keep
      // getting yanked back to "now" every time a *different*, still-tailing pane got a new line.
      if (this.atBottom) this.$nextTick(() => this.scrollToBottom({ broadcast: false }));
    },
    changeTail(newTail) {
      this.tail = newTail;
      this.startStream();
    },
    togglePause() {
      if (this.paused) this.resumeLogs();
      else this.paused = true;
    },
    resumeLogs() {
      this.paused = false;
      const pending = this._pendingLines;
      this._pendingLines = [];
      this.pendingCount = 0;
      if (!pending.length) return;
      // Straight onto the visible buffer rather than back through appendLines - these are already
      // decorated, and re-running that would decorate them a second time.
      pushCapped(this.lines, pending, this.maxLines);
      // Silent, unlike the ▼ button: catching up after a pause is this pane's own bookkeeping,
      // not the user navigating, so it must not drag a sibling out of the history someone is reading.
      if (this.atBottom) this.$nextTick(() => this.scrollToBottom({ broadcast: false }));
    },
    clearPending() {
      this._pendingLines = [];
      this.pendingCount = 0;
    },
    // The predicate is in lib/logPane.js and unit-tested; preventDefault stays here, because it is
    // the one part that must not run unless this pane is actually taking the press - space still
    // has to scroll the page for anyone who isn't over a log pane.
    onKeydown(e) {
      if (!shouldTogglePause(e, { multiPane: this.multiPane, hovered: this._hovered })) return;
      e.preventDefault();
      this.togglePause();
    },
    downloadLogs() {
      window.location.href = downloadLogsUrl(this.hostId, this.containerId, this.tail);
    },
    // Every scroll this pane makes itself goes through here, because onScroll broadcasts to
    // siblings and a self-made move must not. Cleared a frame later, once the native scroll event
    // it caused has fired and been ignored. See docs/architecture/frontend.md.
    scrollWithoutBroadcast(fn) {
      this._programmatic = true;
      fn();
      requestAnimationFrame(() => {
        this._programmatic = false;
      });
    },
    onScroll() {
      const el = this.$refs.logView;
      if (el) {
        const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        this.atBottom = fromBottom < 40;
        if (el.scrollTop < 300) this.loadPage('older');
        else if (this.detached && fromBottom < 300) this.loadPage('newer');
      }
      // A sync-driven scroll (scrollToTimestamp) shouldn't itself broadcast, or every pane would
      // ping-pong forever. rAF-throttled like logStream.js's own flush, since a real drag scroll
      // fires this dozens of times a frame. A pane with sync off never broadcasts at all.
      if (this._programmatic || this._syncRaf || !this.syncEnabled) return;
      this._syncRaf = requestAnimationFrame(() => {
        this._syncRaf = null;
        const tsMs = this.visibleTopTsMs();
        if (tsMs != null) this.$emit('scroll-sync', { containerId: this.containerId, tsMs });
      });
    },
    // The line at the top of the scrolled viewport; the search is topIndexByOffset in lib/logSync.js.
    // A binary search is valid because <pre>'s children are exactly filteredLines in order with no
    // wrapper between, so offsetTop is monotonic even with wrapped text.
    visibleTopTsMs() {
      const el = this.$refs.logView;
      if (!el) return null;
      const idx = topIndexByOffset(el.children.length, (i) => el.children[i].offsetTop, el.scrollTop);
      const line = idx === -1 ? null : this.filteredLines[idx];
      return line ? line.tsMs : null;
    },
    // Scrolls this pane so the line closest to tsMs sits at the top - the follower half of
    // LogsView's multi-pane sync. _programmatic suppresses the scroll-sync this would otherwise
    // trigger right back (cleared next frame, after the resulting native scroll event has fired).
    scrollToTimestamp(tsMs) {
      // LogsView already skips a sync-disabled pane when broadcasting, but guarding here too means
      // this stays correct even if something else ever calls it directly.
      if (!this.syncEnabled) return;
      const el = this.$refs.logView;
      if (!el || tsMs == null) return;
      const index = closestIndexByTs(
        this.filteredLines.map((l) => l.tsMs),
        tsMs
      );
      const child = index === -1 ? null : el.children[index];
      if (!child) return;
      this.scrollWithoutBroadcast(() => {
        el.scrollTop = child.offsetTop;
      });
    },
    resetMatchCursor() {
      this.activeMatchId = null;
      this.$nextTick(() => this.scrollToActiveMatch());
    },
    nextMatch() {
      this.moveMatch(1);
    },
    prevMatch() {
      this.moveMatch(-1);
    },
    moveMatch(delta) {
      const id = stepHitId(this.matchLines, this.activeMatchId, delta);
      if (id == null) return;
      this.activeMatchId = id;
      this.$nextTick(() => this.scrollToActiveMatch());
    },
    // Clicking a hit reveals the full log around it instead of parking the cursor on it within
    // the still-narrowed view - revealAll switches filteredLines over to "every line, matches
    // highlighted" (see its computed). The filter term itself, and the hits box, both stay put.
    selectMatch(id) {
      if (!this.searchActive) return;
      this.revealAll = true;
      this.activeMatchId = id;
      this.$nextTick(() => this.scrollToActiveMatch());
    },
    // Line-granularity, not per-occurrence: filteredLines' divs are the only stable scroll targets,
    // and centering on the matching line is enough to read which term hit without indexing marks.
    // Looked up by id, not activeHitIndex directly - that index is into matchLines, which is a
    // different array from filteredLines (and from its rendered divs) once revealAll is on.
    scrollToActiveMatch() {
      const el = this.$refs.logView;
      const id = this.activeHitId;
      if (!el || id == null) return;
      const idx = this.filteredLines.findIndex((l) => l.id === id);
      const child = idx === -1 ? null : el.children[idx];
      if (!child) return;
      this.scrollWithoutBroadcast(() => child.scrollIntoView({ block: 'center' }));
    },
    onFilterKeydown(e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) this.prevMatch();
        else this.nextMatch();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.nextMatch();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        this.prevMatch();
      }
    },
    // Two callers that are not the same event, hence the flag: pressing ▼ is the user navigating and
    // should carry the siblings, while the live tail and the post-pause catch-up are this pane's own
    // bookkeeping and stay silent. Default broadcasts, so the template's @click needs no argument.
    scrollToBottom({ broadcast = true } = {}) {
      this.atBottom = true;
      const el = this.$refs.logView;
      if (!el) return;
      const toBottom = () => {
        el.scrollTop = el.scrollHeight;
      };
      if (broadcast) toBottom();
      else this.scrollWithoutBroadcast(toBottom);
    },
    toggleLevel(level) {
      this.levels = { ...this.levels, [level]: !this.levels[level] };
    },
    // Focus goes back to the button, or it would drop to <body> with the menu that held it.
    closeLevelsMenu(e) {
      if (!this.levelsMenuOpen) return;
      e.stopPropagation();
      this.levelsMenuOpen = false;
      this.$refs.levelsMenuBtn.focus();
    },
    // Closes the compact level dropdown on an outside click - clicks on the menu itself or its
    // toggle button are excluded so ticking several levels in a row doesn't close it after each one.
    onDocumentClick(e) {
      if (this.levelsMenuOpen && this.$refs.levelsMenuWrap && !this.$refs.levelsMenuWrap.contains(e.target)) {
        this.levelsMenuOpen = false;
      }
      if (this.jumpMenuOpen && this.$refs.jumpMenuWrap && !this.$refs.jumpMenuWrap.contains(e.target)) {
        this.jumpMenuOpen = false;
      }
    },
    // Opens on ten minutes ago, the usual question; a value typed earlier is kept.
    toggleJumpMenu() {
      this.jumpMenuOpen = !this.jumpMenuOpen;
      this.jumpErrorText = null;
      if (this.jumpMenuOpen && !this.jumpValue) this.jumpValue = toLocalInputValue(Date.now() - 10 * 60_000);
    },
    jumpBack(ms) {
      this.jumpTo(Date.now() - ms);
    },
    jumpFromInput() {
      this.jumpTo(parseLocalInputValue(this.jumpValue));
    },
    // The same path as an alert's Logs button: switch to All, then open the window at that time.
    jumpTo(tsMs) {
      this.jumpErrorText = jumpError(tsMs);
      if (this.jumpErrorText) return;
      this.jumpMenuOpen = false;
      this.tail = 'all';
      this.seek(tsMs);
    },
    utcOffset() {
      return utcOffsetLabel(Date.now());
    },
    toggleFullscreen() {
      this.$emit('update:fullscreen', !this.fullscreen);
    },
  },
  template: `
    <div
      class="log-panel"
      :class="{
        'with-detail': withDetail && !fullscreen,
        fullscreen: fullscreen,
        embedded: embedded,
        'pane-main': multiPane && isMain,
        'pane-desynced': multiPane && !syncEnabled,
        'has-match-pane': matchPaneVisible,
      }"
      @mouseenter="_hovered = true"
      @mouseleave="_hovered = false"
    >
      <div class="log-panel-header">
        <strong class="log-panel-name" :title="containerName">{{ containerName }}</strong>
        <div class="log-panel-statusline">
          <button
            type="button"
            class="log-status-badge"
            :class="statusBadge.cls"
            :aria-pressed="String(paused)"
            :aria-label="'Pause log: ' + statusBadge.text"
            :title="statusBadge.title"
            @click="togglePause"
          >{{ statusBadge.text }}</button>
          <div class="log-panel-controls">
          <div class="log-level-toggle log-level-toggle-full" role="group" aria-label="Log levels">
            <button
              v-for="l in levelOptions"
              :key="l.key"
              type="button"
              :class="['level-' + l.key, { active: levels[l.key] }]"
              :aria-pressed="String(levels[l.key])"
              :title="(levels[l.key] ? 'Hide ' : 'Show ') + l.label.toLowerCase() + ' lines'"
              @click="toggleLevel(l.key)"
            ><span class="level-dot" aria-hidden="true"></span>{{ l.label }}</button>
          </div>
          <div class="log-level-toggle-compact" ref="levelsMenuWrap" @keydown.escape="closeLevelsMenu">
            <button
              ref="levelsMenuBtn"
              class="small-btn log-levels-btn"
              :aria-expanded="String(levelsMenuOpen)"
              @click="levelsMenuOpen = !levelsMenuOpen"
              title="Log level filters"
            >
              <span class="level-dots" aria-hidden="true"><span v-for="l in levelOptions" :key="l.key" class="level-dot" :class="['level-' + l.key, { on: levels[l.key] }]"></span></span>
              <span class="log-levels-label">Levels</span>
            </button>
            <div v-if="levelsMenuOpen" class="log-levels-menu" role="group" aria-label="Log levels">
              <button
                v-for="l in levelOptions"
                :key="l.key"
                type="button"
                :class="['level-' + l.key, { active: levels[l.key] }]"
                :aria-pressed="String(levels[l.key])"
                :title="(levels[l.key] ? 'Hide ' : 'Show ') + l.label.toLowerCase() + ' lines'"
                @click="toggleLevel(l.key)"
              ><span class="level-dot" aria-hidden="true"></span>{{ l.label }}<span class="level-check" aria-hidden="true">✓</span></button>
            </div>
          </div>
          <div class="log-filter-group">
            <div class="log-filter-input-wrap">
              <span class="log-filter-icon">🔍</span>
              <input
                type="text"
                v-model="filter"
                aria-label="Filter log lines"
                @keydown="onFilterKeydown"
                :placeholder="regexMode ? 'Filter logs (regex)…' : 'Filter logs…'"
                :class="{ 'filter-invalid': regexError }"
              />
              <button aria-label="Clear filter" v-if="filter" class="filter-clear-btn" @click="filter = ''" title="Clear filter">✕</button>
            </div>
            <button aria-label="Treat filter text as a regular expression"
              class="small-btn regex-toggle-btn"
              :class="{ active: regexMode }" :aria-pressed="String(regexMode)"
              @click="regexMode = !regexMode"
              title="Treat filter text as a regular expression"
            >
              .*
            </button>
            <span v-if="regexError" class="filter-error-text">{{ regexError }}</span>
            <div v-else-if="searchActive" class="search-hits-box">
              <button aria-label="Previous match (Shift+Enter or ↑)" class="search-hits-btn" @click="prevMatch" :disabled="!matchLines.length" title="Previous match (Shift+Enter or ↑)">▲</button>
              <span class="search-hits-count">{{ matchLines.length ? activeHitIndex + 1 : 0 }} / {{ matchLines.length }}</span>
              <button aria-label="Next match (Enter or ↓)" class="search-hits-btn" @click="nextMatch" :disabled="!matchLines.length" title="Next match (Enter or ↓)">▼</button>
            </div>
            <button
              v-if="!multiPane"
              class="small-btn"
              :class="{ active: showMatchPane }" :aria-pressed="String(showMatchPane)"
              @click="showMatchPane = !showMatchPane"
              title="List every matching line in a strip below - the log itself stays unfiltered, so clicking a match jumps to it in context"
            >
              ☰ <span class="btn-label">Matches</span>
            </button>
          </div>
          <div class="log-jump-wrap" ref="jumpMenuWrap">
            <button
              class="small-btn"
              :class="{ active: jumpMenuOpen }" :aria-expanded="String(jumpMenuOpen)"
              @click="toggleJumpMenu"
              title="Open the log at a moment in the past - ten minutes before a crash, say"
            >
              <span class="btn-icon">⏱</span> <span class="btn-label">Go to</span>
            </button>
            <div v-if="jumpMenuOpen" class="log-jump-menu" @keydown.escape="jumpMenuOpen = false">
              <div class="log-jump-presets">
                <button v-for="p in jumpPresets" :key="p.label" class="small-btn" @click="jumpBack(p.ms)">{{ p.label }}</button>
              </div>
              <div class="log-jump-row">
                <label class="log-jump-field">
                  From
                  <input type="datetime-local" step="1" v-model="jumpValue" @keydown.enter="jumpFromInput" />
                </label>
                <button class="small-btn" @click="jumpFromInput">Go</button>
              </div>
              <div v-if="jumpErrorText" class="error small" role="alert">{{ jumpErrorText }}</div>
              <div class="muted small">Your local time ({{ utcOffset() }}). Opens a minute before it; scroll either way from there, or ↓ Latest to go live.</div>
            </div>
          </div>
          <select :value="tail" aria-label="Lines to load" @change="changeTail($event.target.value === 'all' ? 'all' : Number($event.target.value))" title="How many lines to load - All loads 10000, then older pages as you scroll up">
            <option :value="1000">1000</option>
            <option :value="5000">5000</option>
            <option :value="10000">10000</option>
            <option :value="20000">20000</option>
            <option value="all">All</option>
          </select>
          <button class="small-btn log-download-btn" @click="downloadLogs" title="Download the currently selected tail as a text file"><span class="btn-icon">⬇</span> <span class="btn-label">Download</span></button>
          <button
            class="small-btn"
            :class="{ active: showTimestamps }" :aria-pressed="String(showTimestamps)"
            @click="showTimestamps = !showTimestamps"
            title="Toggle the docker timestamp shown at the start of each line"
          >
            🕐 <span class="btn-label">Time</span>
          </button>
          <button v-if="!embedded" class="small-btn" @click="toggleFullscreen" :title="fullscreen ? 'Exit fullscreen' : 'Fullscreen - hide everything else so you can see more of the log'">
            {{ fullscreen ? '⤡ Exit fullscreen' : '⛶ Fullscreen' }}
          </button>
          <button
            v-if="!embedded"
            class="small-btn"
            :class="{ active: wrap }" :aria-pressed="String(wrap)"
            @click="$emit('update:wrap', !wrap)"
            :title="wrap ? 'Wrapping long lines - turn off to scroll sideways instead' : 'Not wrapping - long lines scroll sideways'"
          >
            {{ wrap ? '↵ Wrap' : '↔ No wrap' }}
          </button>
          <template v-if="multiPane">
            <button
              class="small-btn"
              :class="{ active: syncEnabled }" :aria-pressed="String(syncEnabled)"
              @click="$emit('toggle-sync')"
              :title="syncEnabled ? 'Synced - scroll it to move the other open panes, or turn this off to scroll it independently' : 'Not synced - scrolling this pane does not move, or get moved by, the others'"
            >
              {{ syncEnabled ? '🔗 Synced' : '⛓️‍💥 Independent' }}
            </button>
            <button
              class="log-pane-main-btn"
              :class="{ active: isMain }"
              @click="$emit('set-main')"
              :aria-label="isMain ? 'Main pane - the others follow it' : 'Make this the main pane'"
              :aria-pressed="String(isMain)"
              :title="isMain ? 'This is the pane the others follow when synced - click to unset' : 'Make this the pane the others follow when synced'"
            >
              {{ isMain ? '★' : '☆' }}
            </button>
          </template>
            <button v-if="!embedded" @click="$emit('close')">Close</button>
            <button aria-label="Close this pane" v-else-if="multiPane" class="small-btn log-pane-close-btn" @click="$emit('close')" title="Close this pane">
              ✕
            </button>
          </div>
        </div>
      </div>
      <div class="log-view-wrap">
        <div v-if="loading" class="log-loading-overlay"><span class="spinner"></span> Loading…</div>
        <div v-if="pagingNote" class="log-older-note"><span v-if="paging" class="spinner"></span> {{ pagingNote }}</div>
        <pre class="log-view log-viewer-pane" :class="{ 'hide-ts': !showTimestamps, 'no-wrap': !wrap }" ref="logView" @scroll="onScroll"><div v-for="line in filteredLines" :key="line.id" class="log-line" :class="{ 'log-line-error': line.level === 'error', 'log-line-warn': line.level === 'warn', 'search-active-line': searchActive && line.id === activeHitId, 'log-line-target': line.id === targetLineId, 'search-line-clickable': searchActive && line.isMatch }" @click="line.isMatch && selectMatch(line.id)" v-html="line.html"></div></pre>
        <button v-show="!atBottom || detached" class="scroll-bottom-btn" @click="jumpToBottom()" :title="detached ? 'Jump to the live end of the log' : 'Scroll to bottom'">&#8595; {{ detached ? 'Latest' : 'Bottom' }}</button>
      </div>
      <log-match-pane
        v-if="matchPaneVisible"
        :lines="matchLines"
        :active-id="activeHitId"
        :search-active="searchActive"
        :max-height-for="matchMaxHeightFor"
        v-model:height="matchListHeight"
        @select="selectMatch"
        @close="showMatchPane = false"
      ></log-match-pane>
    </div>
  `,
};
