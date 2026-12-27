# Features in detail

The full feature reference. The [README](../README.md) has the short version.

## Navigation

The topbar has four tabs, and a row under it switches between the views inside the current one:

| Tab        | Views                   |
| ---------- | ----------------------- |
| Hosts      | All hosts, Resources    |
| Containers | List, Flow              |
| Logs       | Logs                    |
| Activity   | Alerts & events, Uptime |

A tab reopens the view you last used in it. The All / Running / Stopped filter sits at the right of that row on the views it applies to: List, Flow and Logs.

## Hosts tab

Every monitored host on one screen, one row each: reachable or not (and for how long), running/total containers with any unhealthy or restarting ones called out, CPU and memory, and open alerts. Problem hosts sort to the top, and a one-line summary above the table answers "is anything wrong anywhere". Clicking a row switches to that host; clicking its alert count opens that host's Activity. Built from what the server already polls, so it adds no work on the hosts themselves. Can be made the landing tab from Settings → General or `DEFAULT_VIEW=overview`.

## List view

Containers grouped by `docker compose` project (collapsible), with live CPU/memory columns each carrying its own sparkline of the last couple of minutes, a one-click Logs button straight to the Log Viewer, and Start/Stop/Restart actions. Filter by All / Running / Stopped.

- **Group actions** — a Start all / Stop all / Restart all row on each compose group's header batches the action across every container in that project, in `depends_on` order (dependencies first for start/restart, dependents first for stop; containers with no ordering relationship between them run in parallel). This is a real docker-CLI-level batch, not `docker compose up`/`down`/`pull` — those need the compose YAML itself, which OpenDockWatch never reads, so it works identically on a remote SSH host where there's no local copy of the file to hand a compose command anyway. One container failing doesn't stop the rest; the response reports each container's own result.
- **Compose scripts** — set `COMPOSE_SCRIPTS_DIR` and drop a `start.sh` or `stop.sh` into `<dir>/<hostId>/<composeProject>/`, and that project's Start all / Stop all button runs your script instead of the batch (the local host, or an agent host, whose script lives on the agent). The script runs in the background with `ODW_HOST_ID`, `ODW_COMPOSE_PROJECT` and `ODW_ACTION` set; the button stays busy until it exits, and a non-zero exit shows its last output line. Each run writes an audit row per container. A project or action with no script keeps the batch action. Use `compose stop` rather than `down` in a stop script, or the group disappears from the list. Setup and examples: [compose-scripts.md](compose-scripts.md).
- **Service logos** — each row starts with the logo of what the container runs (Postgres, Redis, nginx, Grafana and ~85 more, from [Simple Icons](https://simpleicons.org)), matched from the image name. When the name says nothing — a custom `myorg/app:latest` — the runtime is recognised from the environment variables its base image sets, so an app built `FROM eclipse-temurin` with Spring config shows the Spring logo (only variable _names_ are read; values never leave the server). Add an `opendockwatch.url` label (http/https only) to turn the container's name into a link to its own UI, also shown in the detail panel. Pin one explicitly with the `opendockwatch.icon` label, e.g. `opendockwatch.icon=springboot`. Anything unrecognised falls back to a lettered badge.
- **Logs button** — opens that container on the Logs tab in single-pane mode, rather than the in-place viewer — that's where the multi-pane, timestamp-sync and match-strip tools live. The Detail panel's own Logs button still opens the viewer in place, for reading a container's log without leaving List/Flow.

**Status icons carry health, not just state:** a running container's dot is green when healthy, **amber while `starting`**, and **red when `unhealthy`**, so "running" stops reading as "fine" during a failing healthcheck. A container that was `docker create`d but never started gets its own dashed blue square, distinct from the gray one meaning it ran and exited. The same colouring applies everywhere the icon appears — List, Detail, Flow (node borders included) and the Logs tab's container list — and survives the Flow view's SVG export.

## Container metrics

Clicking a row's CPU or memory sparkline opens that container's full recorded history: CPU, memory, network I/O and block I/O over a selectable 1h / 24h / 7d window, stacked and sharing one hover crosshair, so a CPU spike can be read against what memory and the network were doing at that same moment. The I/O charts are rates derived from Docker's cumulative counters rather than the counters themselves, so a container restart reads as a gap instead of a cliff.

The host card's ⛶ Fullscreen view adds a **Live / 1h / 24h / 7d** range switch over the CPU and RAM charts, the same windows the per-container metrics modal offers.

Both history views can move back through time: **◀ Earlier** and **Later ▶** step the chart one whole window at a time (an hour on 1h, a day on 24h, a week on 7d), the label between them shows the period on screen, and **Now** jumps back to the live window. How far back you can go is set by `METRICS_RETENTION_DAYS` (30 days by default).

## Host card

The host card's CPU/RAM tiles show two numbers: the Docker figure (sum of container stats, the same one used by the `host_cpu`/`host_mem` alert rules) and, for the local host only, a "host total" line — real host-wide usage from every process, not just Docker's. It's local-only because there's no way to read a remote SSH host's own `/proc` without installing an agent there; a remote host's tile just omits that second line.

The RAM tile's "host total" figure is Node's own `/proc`-derived reading, which isn't cgroup-virtualized — if OpenDockWatch itself runs inside something that caps its memory below what that reading reports (most commonly a Proxmox LXC container, whose `lxcfs` virtualization corrects `dockerd`'s own view but doesn't reach into a second, separately-nested Docker container the way OpenDockWatch itself runs), the corner box auto-detects the mismatch (Docker's own reported total, from `docker info`, coming in more than 5% below the raw `/proc` total) and repurposes to an "LXC total" figure instead, demoting the raw physical-machine total to a small secondary "physical host" line. The "used" half of that LXC figure is an approximation — the summed usage of this app's own monitored Docker containers, not a true whole-LXC measurement including non-Docker processes (sshd, cron, `lxcfs`, systemd, ...), since there's no way to read that from inside a second, separately-nested container without extra host-level plumbing (e.g. bind-mounting the LXC's own already-`lxcfs`-corrected `/proc/meminfo` in).

## Flow view

A graph of containers, grouped visually by compose project, with zoom/fit controls, a name filter, per-edge-kind toggles, PNG/SVG export, and a Fullscreen toggle that hides the host stats card so the graph gets the room. Nodes show a state indicator, an uptime/status string, live CPU/RAM bars, network/disk I/O as current rates (not lifetime totals), published ports, and a badge for open alerts.

- **PNG export** — captures exactly what's currently framed on screen (zoom/pan in first to crop to a specific area), at 2x pixel density for crisp text and lines.
- **SVG export** — a vector alternative with no fixed size/resolution ceiling, drawn directly from the graph's own layout data rather than screenshotting the page, and always covers the whole graph regardless of current zoom/pan. Better for a host running a lot of compose projects: scales losslessly to any zoom level and stays a small file regardless of how big the graph gets.
- **Compose-group collapse** — collapse a group to a single aggregate box (container count, summed CPU/RAM, worst health, total open alerts) via the +/- cue on the group or the Collapse/Expand-all buttons — drilling into a large host instead of staring at a hairball.
- **Blast-radius selection** — selecting a node walks its `depends_on` chain both directions and tints the result: what it needs to be healthy (upstream) and what breaks if it dies (downstream) get distinct colors, with everything else dimmed — not just the immediate neighborhood.
- **Semantic zoom** — below native size, nodes switch to a compact state/icon/name rendering instead of shrinking their full metrics down to unreadable, one zoom-in gesture away from the rest.
- **Depends-on edges** — read straight from Compose's own `com.docker.compose.depends_on` label (service + startup condition), so it reflects the real `depends_on:` block — no compose file parsing needed, and it works for remote SSH hosts too.
- **Auto (network) edges** — containers sharing a custom Docker network are connected, labeled with the network's name — but only across different compose projects (or when at least one side isn't grouped). Same-project network edges are suppressed, since the group box already conveys that relationship.
- **Manual edges** — for relationships Docker can't see itself — e.g. a non-dockerized frontend calling a backend API, or cross-project dependencies. Preferred way is the `opendockwatch.depends_on` label on the dependent service itself: a comma-separated `target[:label]` list, e.g. `opendockwatch.depends_on: "payments-gateway:http,shop-db:reads"` on `shop-api`'s own `labels:` — `target` matches a service in the same compose project first, falling back to a literal container name for cross-project or non-dockerized targets. It lives in the compose file next to the service it describes and needs no separate config. `hosts.json` (`edges: [{ from, to, label }]`) is still there for the one case the label can't cover: a relationship where one end isn't a container at all.
- **Tree mode** — a Graph/Tree toggle switches to a `project → container → (network | volume)` layout instead: no compose-group boxes, just a left-to-right dependency tree. A network or volume shared by more than one container renders once and gets multiple incoming edges, so shared infrastructure is immediately obvious. Container boxes are the same live nodes as Graph mode (CPU/RAM, health, badges); tapping a network/mount pill fades the graph down to just the containers using it and shows which ones in the toolbar. Networks/volumes can each be hidden via their own toggle. Positions, camera, and the mode itself are all remembered per host.

## Logs tab

A dedicated view for jumping between container logs: a compact, searchable, project-grouped list of every container on the left, and a full log viewer on the right that switches streams the moment you click a different one, with the host stats card tucked away so the log gets the room. Each compose project in the list has a **Search** button that looks for a piece of text (a request id, an email, an error) in every container of that project at once, stopped ones included, over the last 15 minutes to 7 days. The matches come back as one timeline tagged by container, and clicking one opens that container's log at the line.

## Log Viewer

Expand the preview into a full-width bottom panel with a tail-size selector (100/200/1000/5000 lines — capped, never loads unbounded history), level filters, and a live text filter that can be switched to regex matching (with a match count and invalid-pattern warning). The current tail can also be downloaded as a `.txt` file. **Go to** opens the log at a moment in the past — 5 minutes to 24 hours ago, or any date and time you type (in your local time) — starting a minute before it, with the line nearest that time highlighted; from there you can scroll back for older lines, forward for newer ones, or press **Latest** to go live again. Reachable from the details panel, directly via the Logs button on any row in List view, or from the Logs tab.

Each log pane shows its container name on its own line, with a status badge under it reading **active**, **paused** or **suspended**. **Clicking the badge, or pressing space, pauses and resumes** the log — new lines are held rather than dropped, and the badge shows how many are waiting (with several panes open, space applies to the one under the cursor).

A single pane also gets a **☰ Matches** toggle: a strip under the log listing every matching line for the current filter, where clicking one jumps to it in context. With the strip open the log itself stays unfiltered — the strip is the list of hits, so the log above it stays the place you read them in context. **Drag the strip's header bar** (the "N matching lines" row) to resize it — up for more matches, down for more log. It stops before squeezing the log out entirely, and the height you set is remembered while the pane stays open. The header is also focusable, so ↑/↓ resize it from the keyboard.

Logs are streamed via Server-Sent Events (`docker logs -f --timestamps`), stdout and stderr both included.

## Details panel

Clicking a container (in either view) opens a side panel with status, image, CPU/mem, network/disk I/O rates, ports, networks, actions, and a small live log preview (last 100 lines). Created time, restart policy, environment variables, mounts, and labels — the things you'd otherwise `docker inspect` for — are one click away in collapsed sections. A container with a healthcheck also gets a **Healthcheck** section with the check's schedule, its command, and the last five results with their output — so "why is it unhealthy" is answered without a shell. It opens by itself while the container is unhealthy. Viewer accounts see the results but not the command, which can carry credentials.

## Image updates

Marks containers whose image is behind what its tag now points at on the registry: a ⬆ before the image in the List view, a line in the details panel showing the running and registry digests, and a count on the Hosts tab. Detection only — nothing is pulled or recreated. It is off until you set a check interval (Settings → General, or `IMAGE_UPDATE_CHECK_HOURS`), since it contacts each image's registry; an admin can also press **Check now** in the details panel at any time. Each check is one lightweight `HEAD` request per tag, which Docker Hub does not count against its pull limit, and the answer is cached so a restart does not ask again. No registry credentials are read, so images on private registries show as "not on its registry, or private" — as do images you built locally. An image pinned by digest, or run by id, has nothing to check.

## Activity view

Alerts and the raw container event log (start/stop/die/oom, etc.) side by side, each independently searchable and scrollable, with a count badge on the tab itself for alerts that are unacknowledged and still firing (one that has resolved stays listed but stops counting) and a checkmark on any alert you've acknowledged. See [alerts.md](alerts.md) for the rule list and webhook setup.

The Alerts and Events columns each carry count badges in the top right — alerts broken down by rule, events by action — so a burst of one kind is visible without scrolling the list. They follow the column's search box, so filtering re-counts them. **Clicking a badge filters the list to that rule or action**, and clicking it again clears the filter — the other badges stay put while one is active, so you can move straight from one to the next. It's an exact match on the badge's own kind, independent of and combinable with the search box: filtering by `start` will not drag in `restart` rows the way typing it would. Both columns share one colour language: red for `die`/`kill`/`oom`/unhealthy, amber for `stop`/`restart`/`destroy`/`pause`, green for `start`/`create`/`unpause`/healthy, and no colour for routine actions like `exec_create` or `attach`. The row and its badge always agree.

An admin can empty either column for the selected host with its **Clear alerts** / **Clear events** button. It takes two clicks — the first arms the button and turns it red, and clicking away (or waiting a few seconds) cancels. Both clears only hide what is already there; neither resets anything the app derives from it. A rule that is still breaching stays quiet for the rest of its 10-minute cooldown rather than immediately re-firing (and re-sending its webhook), so an alert that reappears after a clear is a condition that genuinely alerted again — and clearing the events column leaves crash-loop detection, the List view's 1h restart count and the Prometheus restart metric reading exactly what the containers actually did.

## Uptime view

A 24h/7d/30d SLA-style report, per container and for the host itself: reachable/up percentage, healthy percentage (for containers with a healthcheck), restart count, and total down time, reconstructed entirely from the container event log and host reachability history already kept for Activity/alerts — no extra sampling or retention window. A container that crashed badly enough to get replaced under a new id still shows up, tagged "removed", instead of silently dropping out of the report the moment it no longer exists.

## Resources view

A read-only inventory of the selected host's **images**, **volumes** and **networks**, one table each, largest first. Each row is flagged **In use**, **Unused** or (for `bridge`/`host`/`none` and the like) **Built-in**; "unused" means no container at all references it, stopped ones included. Untagged images are also marked **dangling**, and anonymous volumes show a short id. A summary line gives the count, the total size and what the unused ones add up to — for images that is their _unique_ size, since layers shared with another image stay on disk anyway — and the Images table adds the build cache's size underneath. A filter box and an **Unused only** toggle narrow each table; networks can also be found by the name of a container on them.

Nothing here changes anything on the host: there is no prune or remove button. Sizes come from `docker system df -v`, which can take a minute or more on some hosts (Docker Desktop and WSL2 especially), so the server reads it in the background and keeps the result for five minutes: the tab opens at once, says it is reading, and fills in when the measurement lands. Networks come from a much cheaper call and usually appear first. **Refresh** re-reads the host (at most once every 15 seconds). Viewers can use it.

## Settings panel

Instead of (or in addition to) `.env`, an admin account can set the webhook and the resource thresholds from the UI: the ⚙ Settings button in the topbar opens a tabbed panel (General / Alerts / Hosts / Appearance / Audit log / API tokens; Alerts holds the webhook, thresholds and container rules) to save them, clear an override back to the `.env` default, and (for the webhook) send a test alert. Values saved from the UI are stored in the database and take effect immediately (no restart) — a saved value always wins over `.env`, even set to empty/0 to deliberately disable something `.env` configured. The General tab sets which view (for example Containers › List or Activity › Uptime) the app lands on after login for every user — `DEFAULT_VIEW` in `.env` is the optional config-file equivalent.

The Appearance tab holds two per-browser preferences, kept in that browser's local storage rather than on the server. **Theme** switches the whole app between Dark (the default), Light, and Match system, which follows the operating system's setting and changes with it. The light theme uses soft greys, not white, so it stays comfortable on a dashboard left open all day. **Log viewer** sets the log panes' own background and text colours from a few presets or a colour picker. Until you pick one, the log follows the app theme: Default with Dark, Paper with Light. Once you pick, your choice is kept in both themes (so a dark log can sit inside a light app), and **Follow app theme** goes back to following.

## API tokens

Settings > API tokens (admin only) creates bearer tokens with a scope of `read`, `logs` or `admin`, shown once when created and revocable at any time. They are accepted only on the agent API (`/api/agent/v1`), never on the dashboard's own API, and only when `AGENT_ENABLED=true` is set. The read endpoints and their response shapes are listed in [agent-api.md](agent-api.md). On a headless instance, `npm run create-token -- --name central --scope admin` prints one (`--list` and `--revoke <id>` manage them); inside the container image, which has no `npm`, run `node scripts/create-token.js` with the same flags.

## Agent hosts

A host can be another OpenDockWatch instance with `AGENT_ENABLED=true`, reached over HTTP(S) with an API token instead of SSH. It gets the same views as any host (List, Flow, Logs, Activity, Uptime, Resources, alerts, history) and container and compose actions, limited by the token's scope. `AGENT_ONLY=true` runs the remote side headless, with no dashboard or login. Setup, tokens, HTTPS through a reverse proxy and troubleshooting: [hosts.md](hosts.md#opendockwatch-agent-hosts).

## Access control

- Actions are limited to `start` / `stop` / `restart` — no `rm`, by design.
- The optional viewer login (`VIEWER_USER`/`VIEWER_PASS_HASH`) can see everything but gets a 403 from the server (not just a hidden button) on any start/stop/restart request — enforced server-side, not just in the UI.
