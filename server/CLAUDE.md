# CLAUDE.md — server/

Rules for changing `server/**`. Each rule below is a must-keep, and most are test-enforced. The reasons behind them, with measurements, are in [`docs/architecture/server.md`](../docs/architecture/server.md). Read the matching section there before you change a subsystem, and before you "simplify" anything that looks odd. For commands and repo-wide conventions, see the [root CLAUDE.md](../CLAUDE.md).

## Map

- `index.js`: app setup only (security headers, session, static assets, `/login`, `/healthz`, `/metrics`, vitals, boot/shutdown).
- `routes/`: one router per area, mounted at `/` on `api`: `session`, `hostData`, `activity`, `settings`, `containers`, `apiTokens`. `routes/agent.js` is the exception: bearer-only, mounted on `app` (not `api`) when `AGENT_ENABLED=true`. `middleware.js` holds the param guards and timeouts. `dashboardData.js` holds the dashboard-bundle builders and their caches.
- `hostDriver.js`: per-host dispatch in front of `docker.js` (CLI hosts) or `agentClient.js` (`type: "agent"` hosts); callers use it for every host-touching call.
- `docker.js`: every docker CLI call (`execFile`/`spawn`, `-H <dockerHost>` per host via `hostArgs()`), plus the exported pure parsers.
- Background jobs: `eventWatcher.js` (`docker events`), `metricsCollector.js` (5s poll plus the derived-interval disk poll), `statsWatcher.js` (`docker stats` stream). The first two share their lifecycle code through `restartingWatcher.js`.
- `alerts.js`: the rule engine and webhook delivery. `db.js`: one better-sqlite3 database. `auth.js`: sessions and the admin/viewer roles. `apiTokens.js`: bearer tokens for the agent API. `watchdog.js`: stall detection and self-exit. `logger.js`: all log output.
- Feature modules: `uptime.js`, `overview.js`, `inventory.js`, `imageUpdates.js`/`registry.js`/`imageRef.js`, `composeGroup.js`/`composeScripts.js`, `prometheus.js`, `sse.js`, `hosts.js`, `views.js`. Agent hosts: `agentClient.js`, `secrets.js`. Agent API support: `agentHost.js` (which host is served), `agentEvents.js` (the `/events` stream), `agentLogs.js` (held log streams and downloads), `slowCache.js`. `logQueries.js`: log paging and search shared by the UI routes and the agent.

## Staying responsive (the core constraint)

- **Answer every request.** Every route sits under `requestTimeout`; only SSE routes are exempt. A route that can legitimately run long sizes its own budget (`armResponseTimeout`) and gets a `SLOW_ROUTE_OVERRIDES` entry. A slow docker call answers at once and refreshes in the background (see `inventory.js` and the image-update check, which returns 202).
- **Don't multiply work per viewer.** Routes serve from the collector snapshot, not a fresh shell-out. `GET /hosts/:id/dashboard` must stay memory and sqlite only. Its parity tests need seeded rows to mean anything.
- **Share `run()`'s 12 slots.** Batch work goes through `mapLimit` at a small concurrency. Background refreshes allow one in flight per host (the `inFlight` pattern). After `forgetHost`, re-check the state object's identity before writing a late result.
- **Code in a child's stdout handler never throws.** One example is `ingestEvent`'s per-event try/catch, because a throw there exits the process. Restart watchers on `'close'`, never `'exit'`.
- **Never `await` inside a better-sqlite3 transaction.** A poll collects, writes everything in one `insertMetrics` transaction, and only then runs alerting.
- Anything that changes alerts or hosts calls `forgetDashboardCaches(hostId)`.

## Logging

- No `console.*` outside `logger.js` (enforced by `test/logger.test.js`).
- Log state transitions and discrete operations, never per-poll steady state. Aggregate a sustained condition into one line; don't log each occurrence.
- Never log secrets. A webhook URL is logged only through `alerts.webhookScheme()`. Search queries go through `loggableUrl`. Env values never leave `docker.js`.
- Log container actions as a pair: `.requested` before the call, and the result with `tookMs` after.

## Security

- Every non-GET route needs `requireAdmin` (a structural test walks the router). A privileged **GET** (audit, `top`) needs its own viewer-403 test, because the walk can't see it. Exemptions go in `ADMIN_EXEMPT` with a reason.
- Every cookie-authenticated non-GET route sits behind `refuseCrossSite` (`/login`, `/logout`, the whole `api` router); `sameSite` alone does not stop another port of the same host ([why](../docs/architecture/server.md#cross-site-requests)).
- A viewer gets masked data: env values through `maskEnvValues`, the healthcheck command through `maskInspectForViewer`.
- URL input goes through the `routes/middleware.js` guards (`intParam`, `tailParam`, `requireContainerId`, `requireContainerAction`) before it reaches sqlite or argv. An id starting with `-` would be read as a docker flag.
- Store the resolved host on `req.odwHost`, never `req.host`. Express's `req.host` is getter-only, so writing to it silently does nothing and the call falls back to the local socket.
- CSP: `script-src` must never gain `'unsafe-inline'`, and it must keep `'unsafe-eval'` (Vue compiles templates in the browser).
- An API token is accepted only on `/api/agent/v1`, never on the session `/api`, and `requireApiToken` never reads the session. No route may return `token_hash` or a plaintext token after creation ([why](../docs/architecture/server.md#api-tokens)).
- Every agent endpoint returns what the `docker.js` function of the same name returns (a Map goes out as an object), and serves from the collector snapshot where the UI does. The agent never serves an `ssh://` host. A request with a valid token gives its rate-limit hit back at once, so only bad tokens count ([why](../docs/architecture/server.md#agent-api)).
- Agent tokens live only in `config/secrets.json` (AES-256-GCM under `SECRETS_KEY`), never in `hosts.json`, a response, a log line or an error message. Host routes answer through `publicHost(s)`. A missing or wrong key fails agent hosts only ([why](../docs/architecture/server.md#agent-host-tokens)).
- Certificate verification is never disabled (no `rejectUnauthorized`/`checkServerIdentity`), and a token goes over plain HTTP only for a host with `allowInsecure: true`, checked in `stateFor` before the token is read ([why](../docs/architecture/server.md#agent-transport-security)).
- A stored agent token is only ever sent to the address it was saved for: a changed address (edit or draft test) needs the token typed again.
- `agentClient` returns what `docker.js` returns, never follows a redirect, and bounds every call in time, size and per-host concurrency ([why](../docs/architecture/server.md#agent-hosts-on-the-central)). An agent host has no `dockerHost`: never read that as "local" (use `hosts.isAgentHost`).
- A log stream's docker child is killed on client disconnect, on docker exit and on shutdown, and a stream is never ended by silence alone (the agent heartbeats; see [why](../docs/architecture/server.md#agent-api)).
- `AGENT_ONLY` never mounts session, login, static or UI `/api` routes (everything in the `!AGENT_ONLY` blocks of `index.js`), and refuses to start without `AGENT_ENABLED` ([why](../docs/architecture/server.md#agent-only-mode)).
- `/metrics` returns 404 when `METRICS_TOKEN` is unset, and compares tokens with `timingSafeEqual`.

## Database (`db.js`)

- Prepare statements once, in the `stmts` map.
- Clearing `alerts`/`events` is a soft delete. Every query against them filters `cleared_at IS NULL` unless it answers "what actually happened". Exceptions go in `CLEARED_AT_EXEMPT` with a reason (enforced by `test/db.test.js`).
- There is no migration framework. Add tables and indexes as `CREATE ... IF NOT EXISTS` in the schema block. A new column goes in **both** the `CREATE TABLE` and a `try { ALTER TABLE ... ADD COLUMN }` after the schema block. An index on a new column is created **after** the `ALTER` block.
- Keep `BUCKET_EXPR` as `ts - (ts % @bucketMs)`. Division is float, so it groups nothing. Prune by rowid range, not `WHERE ts <`.
- Choose indexes for the whole query, including its `ORDER BY`. `USE TEMP B-TREE` in `EXPLAIN QUERY PLAN` is the warning sign.

## Testability and structure

- Keep docker-output parsing pure and separate from the shell-out, and export it for `test/*.test.js`.
- Call docker through the module object (`docker.parseTop(...)`, `hostDriver.listContainers(...)`), not a destructured binding, so tests can stub it.
- Anything that takes a `host` and reaches its daemon goes through `hostDriver`, never `docker.X` directly (enforced by `test/hostDriver.test.js`; [why](../docs/architecture/server.md#host-driver)).
- A host edit is `removeHost` + `addHost`, never an in-place update. A poll re-checks its `stopped` flag after every `await` before it writes or alerts.
- Container actions, single or compose-group, go through `performContainerAction`. Its `audit_log` row is what stops the app's own stops from looking like crashes. A compose script writes the same pending row per container before it starts ([why](../docs/architecture/server.md#compose-scripts)).
- An action on an agent host is never retried, and a timeout, a reset or a gateway error reports "result unknown", never success or failure. A compose-group action on an agent host is forwarded whole, with a pending audit row per container written first ([why](../docs/architecture/server.md#actions-through-an-agent)).
- A compose script gets a built env (`scriptEnv`), never `process.env`: the server's env holds the session secret and password hashes.
- An alert setting resolves `.env` default < DB value. The DB value wins even when it's empty or 0.
- Constants the client mirrors (`ALERT_RULES`, `VALID_VIEWS` in `views.js`, the history ranges) are checked by `test/sharedConstants.test.js`. Change both sides together.
- Claims about Docker/Podman behaviour in this codebase were verified against a real daemon. Verify new ones the same way, not from memory.
