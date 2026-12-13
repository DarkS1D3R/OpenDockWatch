# Agent API (v1)

An OpenDockWatch instance with `AGENT_ENABLED=true` serves an API under `/api/agent/v1`, for another program (such as a central OpenDockWatch) to monitor and control the Docker or Podman host it runs on. Setting it up from the operator's side, including headless `AGENT_ONLY=true` agents, is in [hosts.md](hosts.md#opendockwatch-agent-hosts). It is separate from the dashboard's own `/api` and versioned on its own: v1 only gains fields.

Every endpoint is the remote form of one function the server already uses to talk to a daemon. **Each one returns the same shape as the function of that name in `server/docker.js`**, so a client can hand the result to code written for a local host without translating it. Names, types and nesting are unchanged. Where an endpoint differs, this page says so.

A central OpenDockWatch consumes this API through `server/agentClient.js`: add the agent in Settings > Hosts as an OpenDockWatch agent (address, port, HTTPS, token) and give the central a `SECRETS_KEY` ([how](../.env.example)). The client refuses any `apiVersion` other than 1, sends one `/events` request per host and resumes it with `since`, and asks again while `/inventory/df` or `/networks` answer `202`. It reads logs through the `logs` endpoints and runs start, stop and restart (single containers and compose projects) through the action endpoints below.

## Authentication

`Authorization: Bearer odw_...` on every request. Create tokens in Settings > API tokens, or with `npm run create-token -- --name central --scope read`. Scopes are cumulative: `read` < `logs` < `admin`. The log endpoints need `logs` or above. A missing, malformed, unknown or revoked token is a `401`; a token whose scope is too low is a `403`. Ten failed (401) attempts from one address in 15 minutes block that address with `429`; a request with a valid token never counts. Behind a reverse proxy, set `TRUST_PROXY=true` on the agent so the limit counts real client addresses. The session cookie is never read, and a token is refused on the dashboard's own `/api`.

## Which host is served

The API serves exactly one of the instance's configured hosts, chosen on each request so a config reload applies:

- `AGENT_HOST_ID` set: that host. It must be a `unix://` host (for example a mounted Podman socket) or the local socket. An `ssh://` host is refused: an agent does not chain to other machines.
- Otherwise: the configured host with no `dockerHost` (the local socket).

The agent never serves other agents or SSH hosts it may also monitor. If no host qualifies, every endpoint except `/token` answers `503 {"error": "..."}` naming the problem.

## Where it is served

On `PORT`, next to the dashboard, or on its own plain-HTTP listener when `AGENT_PORT` is set (then it is not served on `PORT`). With `AGENT_ONLY=true` there is no dashboard at all: `/healthz`, this API and a token-protected `/metrics` are the only routes, and everything else answers `404 {"error": "not found"}`. Outside the API, `GET /healthz` answers `200 ok` without a token.

## Errors

A failed call answers `{ "error": "<message>" }`: `401` or `403` for the token (see Authentication), `400` for a bad parameter, `404` for an unknown compose project, `429` when a failure limit or a stream cap is hit, `409` for `top` on a stopped container, `502` when the docker call failed, `503` for the host problems above, `504` when a request outlives the server's request timeout.

## Endpoints

"Snapshot" means the agent's own collector, which polls every 5 seconds. Where an endpoint can use it, it does, so a request costs no docker call and is at most about 10 seconds old.

| Endpoint                              | Scope | Query                             | Same shape as                                                             |
| ------------------------------------- | ----- | --------------------------------- | ------------------------------------------------------------------------- |
| `GET /token`                          | read  |                                   | `{ name, scope }` of the calling token                                    |
| `GET /info`                           | read  |                                   | see below                                                                 |
| `GET /check`                          | read  |                                   | `{ reachable }`, from `docker.checkHost` (a boolean)                      |
| `GET /containers`                     | read  | `fresh=1`                         | `docker.listContainers`, plus `iconHint` per row                          |
| `GET /stats`                          | read  |                                   | `docker.getStats`                                                         |
| `GET /host-info`                      | read  |                                   | `docker.getHostInfo`                                                      |
| `GET /disk-usage`                     | read  |                                   | `{ rows, error }`: `rows` is `docker.getDiskUsage`, `error` a string/null |
| `GET /disk-usage/images`              | read  |                                   | `docker.getDiskUsageImages`                                               |
| `GET /inventory/df`                   | read  |                                   | `docker.getInventoryDf`, or `202 { refreshing: true }` (see below)        |
| `GET /networks`                       | read  |                                   | `docker.getNetworks`, or `202 { refreshing: true }`                       |
| `GET /topology-meta`                  | read  |                                   | `docker.getTopologyMeta`, built from the agent's own containers           |
| `GET /topology`                       | read  |                                   | `docker.getTopology`                                                      |
| `GET /images`                         | read  | `ids=a,b,c` (max 500)             | `docker.getContainerImages`, as an object (see below)                     |
| `GET /repo-digests`                   | read  | `ids=a,b,c` (max 500)             | `docker.getImageRepoDigests`, as an object                                |
| `GET /containers/:id/inspect`         | read  |                                   | `docker.getContainerInspect`, masked unless the token is `admin`          |
| `GET /containers/:id/status`          | read  |                                   | `docker.getContainerStatus` (a string, or `null`)                         |
| `GET /containers/:id/restart-policy`  | read  |                                   | `docker.getRestartPolicy` (a string, or `null`)                           |
| `GET /containers/:id/top`             | admin |                                   | `docker.getContainerTop`; `409` when the container is not running         |
| `GET /events`                         | read  | `since=<unix ms>`                 | the raw lines of `docker events --format '{{json .}}'` (see below)        |
| `GET /containers/:id/logs`            | logs  | `tail`                            | the lines of `docker logs -f --timestamps` (see Logs)                     |
| `GET /containers/:id/logs/download`   | logs  | `tail`                            | the lines of `docker logs --timestamps` (see Logs)                        |
| `GET /containers/:id/logs/history`    | logs  | `before` or `after`, `limit`      | `docker.getLogsBefore` / `getLogsAfter`: `{ lines, more }`                |
| `GET /containers/:id/logs/search`     | logs  | `q`, `since`, `limit`, `budgetMs` | `docker.searchLogs`: `{ lines, matched, timedOut }`                       |
| `GET /compose/:project/logs/search`   | logs  | `q`, `sinceMinutes`, `limit`      | the dashboard's compose search answer (see Logs)                          |
| `POST /containers/:id/:action`        | admin |                                   | `{ ok: true }` (see Actions)                                              |
| `POST /compose/:project/:action`      | admin |                                   | per-container results, or `202` for a script (see Actions)                |
| `GET /compose/:project/script/status` | admin |                                   | `{ run }`, the last script run (see Actions)                              |

`top` needs `admin`, not `read`: a process's command line is where passwords and tokens end up, and the dashboard's own top route is admin-only for the same reason. Inspect with a non-admin token has environment values and the healthcheck command masked, exactly as a viewer's does.

### `/info`

```json
{
  "agentVersion": "2.9.6",
  "apiVersion": 1,
  "capabilities": [
    "info",
    "check",
    "containers",
    "stats",
    "host-info",
    "disk-usage",
    "inventory",
    "topology",
    "images",
    "inspect",
    "top",
    "events",
    "logs",
    "actions"
  ],
  "host": { "id": "local", "name": "Edge 01" },
  "engine": "docker",
  "serverTime": 1700000000000
}
```

`engine` is `"docker"`, `"podman"`, or `null` before the agent has read it. A client should refuse an `apiVersion` it does not know, and treat an unlisted capability as absent.

### Extra and missing fields

- **`/containers` rows** are `listContainers` rows plus `iconHint` (a logo slug or `null`), which the agent learns from a container's environment and a client cannot compute. `health` is already in each row, including health the agent tracked itself on Podman. The dashboard's other per-row fields (`restartCount1h`, `unexpectedRestarts1h`, `imageUpdate`) are not included: a client derives them from its own history.
- **`/stats`** comes from the agent's snapshot, whose rows may already carry `netRxRate`, `netTxRate`, `blockReadRate` and `blockWriteRate`. The raw cumulative counters (`netRxBytes`, `netTxBytes`, `blockReadBytes`, `blockWriteBytes`) are always there, so a client can compute its own rates and ignore those four fields.
- **`/images` and `/repo-digests`** return a `Map` in `docker.js`. Over JSON it is an object with the same keys: `{ "<container id>": { "imageId": "...", "configImage": "..." } }` and `{ "<image id>": ["repo@sha256:..."] }`. Ids are validated: container ids and names must match `[A-Za-z0-9][A-Za-z0-9_.-]*`, image ids `sha256:<hex>` or bare hex of 12 to 64 characters. Anything else, or more than 500 ids, is a `400`.
- **`/disk-usage`** is `{ rows, error }`: the last measurement and the last failure, so an empty `rows` with an `error` reads as "could not measure".

### Slow endpoints

`/inventory/df` runs `docker system df -v`, which can take over a minute on some storage. The agent keeps one call in flight, caches the result for 15 seconds, and if the call has not finished after 40 seconds answers `202 { "refreshing": true }` and keeps measuring; ask again shortly. `/disk-usage/images` and a `/disk-usage` request with no snapshot yet make the live call and can answer `504`.

### `/events`

A held-open response with `Content-Type: application/x-ndjson`: one line per event, exactly the line `docker events --format '{{json .}}'` printed, so a consumer can feed it to the same parser it would use on a local child process. Lines are not filtered (exec and Podman bookkeeping events are included). A blank line is sent every 30 seconds so a proxy does not close an idle stream; consumers skip blank lines.

- **`since`** (unix milliseconds) is passed to docker as `--since`, so a client that reconnects with the time of the last event it saw misses nothing. Events at the boundary may be sent again; deduplicate on `timeNano` and the actor.
- **Podman health.** Podman does not report health changes in its event stream, so the agent works them out itself. Each one is written into the stream as a docker-shaped line (`Type`, `Action` such as `health_status: unhealthy`, `Actor`, `time`, `timeNano`) with an extra `"synthesized": "podman-health"` field. These are live only: they are not replayed by `since`.
- At most 4 streams are open at once. A fifth from a token that already holds one replaces that token's oldest stream, so a central that dropped off without closing its connection can always reconnect; a fifth from any other token gets `429`. The agent stops the underlying docker process when the client disconnects, when docker exits, and when the agent shuts down. When the stream ends from the agent's side, reconnect with `since`.

### Logs

Scope `logs` or `admin`; a `read` token gets `403` on all five. The parameters and guards are the dashboard's own: `tail` is a positive number or `all` (default 200 for a stream, 5000 for a download), history takes exactly one of `before` or `after` (a docker log timestamp) and a `limit` up to 20000, a container id that could be read as a flag is a `400`.

- **`/logs` and `/logs/download`** answer `text/plain`: the raw lines, each ending in `\n`, with stdout and stderr merged (the dashboard shows them merged too, so nothing is lost by it). Lines are whole; a trailing partial line is sent when docker exits. A blank line on `/logs` is a heartbeat every 30 seconds and must be skipped; a real line always starts with its timestamp. When docker cannot start or fails, the reason arrives as a last line `[opendockwatch] failed to stream logs: ...` and the response ends. A stream ends when docker does (a removed container), and the client reconnects.
- **Caps.** At most 32 streams are held at once, and one token may hold at most 24 of them, so it cannot take the last slots. At either cap a further stream gets `429` ("too many open log streams", saying whether it is this token's limit or the agent's total); nothing is evicted. At most 4 downloads run at once, 3 per token, and a further one gets `429`. The agent kills the docker process when the client disconnects, when docker exits, and when the agent shuts down.
- **`/logs/history`** returns `{ lines, more }`; **`/containers/:id/logs/search`** returns `{ lines, matched, timedOut }` for one container. `since` is an ISO UTC timestamp and `budgetMs` (at most 30000) how long the scan may run, a length of time because the caller's clock is not the agent's.
- **`/compose/:project/logs/search`** is the dashboard route's whole answer (`project`, `query`, `sinceMinutes`, `searched`, `matches`, `matched`, `truncated`, `failed`, `timedOut`), an unknown project is `404`, and at most two searches run at once on the agent (`429` beyond). A central uses the per-container form, because its own route already fans out over the project.
- The agent logs `logs.download` and `logs.search` with the token name, never the search query.

### Actions

Scope `admin` only: a `logs` or `read` token gets `403` on all three, and nothing runs. Both POST routes take no body.

- **`POST /containers/:id/:action`** (`start`, `stop` or `restart`) answers `200 { "ok": true }`, or `502 { "error": "<docker's message>" }` when the action failed. An unknown action or an id that could be read as a flag is a `400`. It goes through the agent's own action code, so the agent writes its own audit row and its alerts treat the stop as manual.
- **`POST /compose/:project/:action`** acts on the whole compose project. With no script it answers `200 { project, action, results: [{ containerId, containerName, ok, error? }] }`, one entry per container, run dependency-first (reversed for `stop`). If the agent has a script for the project and action (`COMPOSE_SCRIPTS_DIR/<agent's host id>/<project>/<action>.sh`, on the agent), it runs that instead and answers `202 { project, action, script }` at once. `404` for an unknown project, `409` while a script for it is still running, `400` for a project name that is not a valid compose name.
- **`GET /compose/:project/script/status`** answers `{ run }`, the last script run for the project (`null` if none; memory only), with `running`, `exitCode`, `timedOut`, `error` and the last 16 KiB of `output`. Scope `admin`, because the output can carry anything the script prints.
- **`X-ODW-Actor`** (optional request header) names the user on the calling side. The agent records the audit username as `<token name> (via <actor>)`, or just the token name without it. The value is information, not authentication: anyone holding the token can send any name. It must match `[A-Za-z0-9._@+-]{1,64}`; anything else is dropped without an error (the action still runs) and is never written to a log.
- A POST is not idempotent: do not retry one after a timeout. A slow stop can take tens of seconds, so give the call longer than the agent's own limit (about 45 seconds for one container; compose actions size their own).
