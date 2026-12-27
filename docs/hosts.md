# Hosts

How to add remote Docker hosts and Podman hosts, and how to run OpenDockWatch behind a reverse proxy. The [README](../README.md) has the quick start.

## How it works

The server shells out to the `docker` CLI rather than talking to the Engine API directly. For remote hosts it passes `-H ssh://user@host` per request, which the Docker CLI resolves using your normal SSH client/config/keys — no extra tunneling code needed. This means:

- Local host: no `dockerHost` set, uses the default local socket.
- Remote hosts: reachable via key-based SSH the same way you'd already `ssh` into them.
- Podman: through its Docker-compatible API, either as a socket or over SSH — see [Podman hosts](#podman-hosts).

Notes on `config/hosts.json`:

- `name` is optional for local (non-SSH) hosts — if omitted, it's auto-filled from the machine's real hostname via `docker info`. Remote SSH hosts still need an explicit `name` since there's no local machine to introspect.
- `config/hosts.json` is gitignored since it may contain internal hostnames — only `hosts.example.json` is committed.

## Remote hosts

Any host you can `ssh user@host` into (with a key, no password prompt) and that has a reachable Docker socket for that user can be added from the Settings panel or directly to `config/hosts.json`:

```json
{ "id": "prod", "name": "Production", "dockerHost": "ssh://deploy@prod.example.com" }
```

Recommended setup for a remote host:

- Create a **dedicated SSH key with no passphrase** for OpenDockWatch (`ssh-keygen -t ed25519 -f ~/.ssh/opendockwatch -N ""`) rather than reusing your personal key — a passphrase can't be entered by a non-interactive `docker` CLI call, so a passphrased key just hangs until it times out.
- Add the host's key to the known-hosts file before adding it here — `ssh-keyscan prod.example.com >> ~/.ssh/known_hosts` — so the first real connection doesn't hang on an interactive host-key prompt (`StrictHostKeyChecking ask` is `ssh`'s default, and there's nothing here to answer it).
- Use a **dedicated remote user in the `docker` group**, not `root` and not your own login, so it's obvious in the remote's own logs/audit trail which access is OpenDockWatch's.
- After adding a host, use its **Test connection** button in Settings — it runs the same reachability probe as the background poller but shows the actual `ssh`/`docker` error (`Host key verification failed`, `Permission denied (publickey)`, etc.) instead of just "unreachable".

**Connection reuse:** the container ships an `ssh_config.d` entry (`ControlMaster auto`, `ControlPersist 10m`) so the first `docker` call to a remote host opens one SSH connection and every call for the next 10 minutes — there are several per 5s poll — rides that same connection instead of opening its own. No configuration needed; this is why polling several remote hosts doesn't multiply into dozens of new SSH sessions a minute.

**Trust model:** SSH access to a host's Docker socket is root-equivalent on that host — anyone who can run arbitrary containers there can mount the host filesystem. Treat the dedicated key/user above with the same care as root SSH access, not as a limited-scope credential. For a genuinely least-privilege setup, look at [rootless Docker](https://docs.docker.com/engine/security/rootless/) on the remote host instead.

## OpenDockWatch agent hosts

A host can also be another OpenDockWatch instance, reached over HTTP(S) with an API token instead of SSH. No SSH access to that machine is needed. The instance you look at is the **central**; the one on the remote machine is the **agent**. The central shows an agent host like any other (List, Flow, Logs, Activity, Uptime, Resources, alerts, history) and can start, stop and restart containers on it. The wire format is in [agent-api.md](agent-api.md).

Setting one up has four steps: switch the agent API on, create a token, make the address reachable (HTTPS if it crosses an untrusted network), and add the host on the central.

### 1. Switch the agent API on

On the remote machine, run OpenDockWatch as usual (same image) and set in its `.env`:

```
AGENT_ENABLED=true
```

Nothing is exposed until you do. The agent API is then served on `PORT` (default 3000) under `/api/agent/v1`, next to the dashboard, and accepts only bearer tokens. Optional settings:

- `AGENT_HOST_ID`: which of the agent's hosts it serves. Blank means the local Docker socket. Set it to the id of a `unix://` host in the agent's `hosts.json` (for example a mounted Podman socket) to serve that one. An agent serves only its own machine: never an `ssh://` host, and never another agent.
- `AGENT_PORT` and `AGENT_BIND`: serve the agent API on its own plain-HTTP port instead of `PORT`, so a firewall or proxy can expose that port alone ([below](#securing-the-connection-to-an-agent)).
- `AGENT_ONLY=true`: no dashboard at all ([headless agent](#headless-agent-agent_only)).

### 2. Create a token

On the agent, in Settings > API tokens (admin), or on a headless agent from a shell:

```
npm run create-token -- --name central --scope admin
```

The token (`odw_...`) is shown once and stored only as a hash on the agent. `--list` and `--revoke <id>` manage them. Pick the scope by what the central should be allowed to do on that host:

| Scope   | The central can                                                                                                                                         |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`  | Monitor: containers, stats, history, events, inspect (environment values and the healthcheck command masked). No Logs tab, no actions, no process list. |
| `logs`  | Everything in `read`, plus the Logs tab: live tail, history paging, search, download.                                                                   |
| `admin` | Everything in `logs`, plus start, stop and restart (single containers and whole compose projects), process lists, and unmasked inspect.                 |

An `admin` token is root-equivalent on the agent's host, like SSH access to its Docker socket. Use the lowest scope that does the job, give each central its own token, and revoke it if it leaks. The central hides what the token cannot do (action buttons, the Logs tab) and says why.

### Headless agent (`AGENT_ONLY`)

With `AGENT_ONLY=true` the instance serves no dashboard: no login page, no session routes, no static files and no dashboard `/api`. It answers only `/healthz`, the agent API, and `/metrics` if `METRICS_TOKEN` is set (still token-protected). Everything else is a `404`. `AUTH_*` and `SESSION_SECRET` are not needed. It requires `AGENT_ENABLED=true` and refuses to start without it. The collector, event watcher, alerts and retention keep running, because the agent API serves from them. The image's health check probes `/healthz` on `PORT`, which still answers, so it passes unchanged. The central keeps the history, so a headless agent can prune its own early: `METRICS_RETENTION_DAYS=1` is enough.

A compose file for a headless agent called `edge-01`:

```yaml
services:
  opendockwatch-agent:
    image: darks1d3r/opendockwatch
    container_name: opendockwatch-agent
    restart: unless-stopped
    ports:
      - '3000:3000' # or '3001:3001' with AGENT_PORT=3001
    environment:
      - AGENT_ENABLED=true
      - AGENT_ONLY=true
      # - AGENT_PORT=3001
      - METRICS_RETENTION_DAYS=1
      # - ALERT_WEBHOOK_URL=ntfy://ntfy.example.com/edge-01
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./config:/app/config # hosts.json, see below
      - ./data:/app/data # the database; keeps API tokens across restarts
```

`./config/hosts.json` on the agent should hold only the local host, or the example file's SSH hosts are used instead:

```json
[{ "id": "local", "name": "Edge 01", "dockerHost": null, "edges": [] }]
```

Then create the token inside the container:

```
docker compose up -d
docker compose exec opendockwatch-agent node scripts/create-token.js --name central --scope admin
```

The image ships without `npm`, so inside the container the script runs with `node` directly.

Every setting can go under `environment` as above or in a mounted `.env`. Check it with `curl http://edge-01.example.com:3000/healthz` (`ok`) and `curl -H "Authorization: Bearer odw_..." .../api/agent/v1/info`.

### Securing the connection to an agent

An `admin` token is root-equivalent on the agent's host, like SSH access to its Docker socket. Beyond a trusted LAN, put the agent behind HTTPS. OpenDockWatch has no TLS code of its own: HTTPS is a reverse proxy you run in front of the agent, with a certificate the central can verify. Certificate checking is always on, and there is no switch to turn it off or to pin a self-signed certificate.

- **HTTPS (recommended).** Add the host with HTTPS on and the proxy's port (443). An untrusted certificate is refused with "the agent's certificate is not trusted (...)", and the token is not sent.
- **A private CA.** Set `NODE_EXTRA_CA_CERTS` on the central to a PEM file holding your CA certificate (Node reads it at start, so restart the central). In Docker, mount the file and set the variable:

  ```yaml
  services:
    opendockwatch:
      environment:
        - NODE_EXTRA_CA_CERTS=/certs/ca.pem
      volumes:
        - ./certs/ca.pem:/certs/ca.pem:ro
  ```

- **Plain HTTP, trusted network only.** An `http://` agent is refused unless that host has `allowInsecure: true` in `hosts.json` (the Settings form's **Allow plain HTTP** checkbox sets it). A host without it shows the reason in Settings, and its token is never sent. An allowed plain-HTTP host is marked **Plain HTTP** on the Hosts tab and in Settings.

**A separate port for the agent API.** Set `AGENT_PORT` on the agent (for example `3001`) and the agent API and `/healthz` are served on a second plain-HTTP listener, and the agent API is no longer served on `PORT`. A proxy or firewall can then expose just that port while the UI stays internal. `AGENT_BIND` sets its address (default: all interfaces, like `PORT`); `AGENT_BIND=127.0.0.1` suits a proxy on the same machine. Without `AGENT_PORT` the agent API shares `PORT`.

Minimal nginx in front of an agent (`AGENT_PORT=3001`, `AGENT_BIND=127.0.0.1`):

```nginx
server {
    listen 443 ssl;
    server_name edge-01.example.com;
    ssl_certificate     /etc/ssl/edge-01.example.com/fullchain.pem;
    ssl_certificate_key /etc/ssl/edge-01.example.com/privkey.pem;

    location /api/agent/v1/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Authorization $http_authorization;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;        # /events and /containers/*/logs are streams
        proxy_read_timeout 120s;    # the agent sends a heartbeat every 30 s
    }
}
```

Minimal Caddy (it sends `X-Forwarded-For` and `X-Forwarded-Proto` by default):

```caddy
edge-01.example.com {
    reverse_proxy /api/agent/v1/* 127.0.0.1:3001 {
        flush_interval -1
        transport http {
            read_timeout 120s
        }
    }
}
```

**Behind a proxy, set `TRUST_PROXY=true` on the agent**, and only then (see [Reverse proxy](#reverse-proxy): trusting `X-Forwarded-For` on a directly reachable agent lets a client spoof its address). The agent's bad-token rate limiter counts per client address. Without `TRUST_PROXY` every request arrives from the proxy's address, so anyone sending bad tokens through the proxy would lock out the central too. When the proxy runs on the same machine, also set `AGENT_BIND=127.0.0.1` with `AGENT_PORT`, so the agent port cannot be reached around the proxy.

What the streams need from any proxy:

- **No response buffering** on `/api/agent/v1/events` and `/api/agent/v1/containers/*/logs`, or lines arrive in bursts or not at all.
- **A read timeout well above the 30 s heartbeat** (120 s above). The central drops a stream that is silent for 90 s and reconnects.
- **A read timeout longer than your slowest action.** One container can take 48 s, and a compose group about 45 s for each container in it, so raise the 120 s above for large groups. When the proxy gives up first, the central reports the result as unknown.
- **The `Authorization` header passed through** to the agent.
- **No redirect from http to https for the API path.** The central never follows a redirect, because that could send the token somewhere it was not entered. Enter the https address in the host form; an http address that redirects fails with "redirects are never followed".
- Expose only `/api/agent/v1/` (and `/healthz` if you want it). The agent's UI does not belong on the internet.

## Adding the agent on the central

1. Give the central a `SECRETS_KEY` in its `.env` (64 hex characters; `.env.example` shows how to generate one) and restart it. The central has to send the token, so it keeps it in `config/secrets.json`, encrypted under that key and never shown again. Back the key up: a lost key means entering each token again.
2. Open Settings > Hosts, switch the form to **OpenDockWatch agent (API)** and enter the address (IP or domain), the port (3000 or `AGENT_PORT`, or 443 behind a reverse proxy; left blank it is 443 with HTTPS and 3000 without), whether to use HTTPS, and the token.
3. Press **Test connection**. It checks the values before anything is saved and reports the agent's version, engine and token scope, or the reason it failed.
4. Save. The Hosts tab marks the host **API** and the host card shows the agent's version.

Editing a saved agent host shows "token set" with a Replace button; changing the address needs the token typed again. A host cannot change type: remove it and add it again.

## Alerts with an agent

The central alerts on an agent host like on any host, including **host unreachable** when the agent stops answering. An agent running with `AGENT_ENABLED` also runs its own alert rules and webhooks, since it is a full OpenDockWatch instance. **Both alert**, so a problem on an agent host is reported by both sides: once by the central's webhook, once by the agent's.

A headless agent has no Settings page, so its alert settings come from its `.env` only (`ALERT_WEBHOOK_URL`, thresholds and the rest of [alerts.md](alerts.md)). If you prefer central-only alerts, leave the agent's webhook variable unset: it still records its alerts but sends nothing.

## Agent behaviour worth knowing

- The agent answers from its own collector snapshot, which polls every 5 seconds, so figures on the central can be up to about 10 seconds old.
- Compose scripts work on agent hosts, but they live on the agent: put them under the agent's own `COMPOSE_SCRIPTS_DIR/<its host id>/<project>/` ([compose scripts](compose-scripts.md)).
- Actions are done by the agent, and both instances write an audit row (the agent's names the central user, as `<token name> (via <user>)`). If the connection drops mid-action, the central reports that the result is unknown rather than guessing; check the container's state.
- An agent from before a feature existed (logs, actions) is reported as such, with "upgrade it"; the central refuses an agent whose API major version differs.

## Agent troubleshooting

**Test connection** and the host's error text in Settings give the real reason:

| Message                                                            | Meaning and fix                                                                                                                                               |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rejected the token (401)`                                         | The token is wrong, revoked, or from another agent. Create a new one on the agent and press Replace.                                                          |
| `refused ... (403): the token's scope is too low`                  | The action needs a higher scope than the token has; see the scope table above.                                                                                |
| `has no agent API (404)`                                           | `AGENT_ENABLED=true` is not set there, the port is wrong, or the proxy path does not pass `/api/agent/v1/`. With `AGENT_PORT` set, use that port, not `PORT`. |
| `is rate limiting this central (429)`                              | Too many bad tokens from this address. Behind a proxy, set `TRUST_PROXY=true` on the agent.                                                                   |
| `connection refused`, `host name not found`, `timed out`           | The address, port or firewall. The agent must accept inbound connections; the central pulls.                                                                  |
| `the agent's certificate is not trusted (...)`                     | The proxy's certificate does not verify. Use a CA-signed one, or add your CA with `NODE_EXTRA_CA_CERTS` on the central.                                       |
| `plain HTTP to an agent is refused ...`                            | An `http://` address needs the host's **Allow plain HTTP** box, on a trusted network only.                                                                    |
| `redirects are never followed`                                     | The address answered a redirect (often http to https). Enter the https address.                                                                               |
| `speaks API version N but this OpenDockWatch speaks version 1`     | Upgrade the older side.                                                                                                                                       |
| `SECRETS_KEY is not set` or `not the one the token was saved with` | Set the central's original key, or enter the token again.                                                                                                     |
| `answered, but its Docker daemon is not reachable`                 | The agent is up but cannot reach its own Docker socket (mount `/var/run/docker.sock`).                                                                        |
| `503` naming a host                                                | The agent's `AGENT_HOST_ID` points at a host that is missing, `ssh://`, or not served.                                                                        |

## Podman hosts

Podman works through its Docker-compatible API, so the same `docker` CLI inside the container talks to it. A Podman host is labelled **Podman** on the Hosts tab and its version reads "Podman 5.8.7" on the host card. Two ways to add one:

- **A socket on the same machine.** Enable the API socket (`sudo systemctl enable --now podman.socket` for rootful Podman, or `systemctl --user enable --now podman.socket` for rootless), mount it into the container and add a host with a `unix://` address:

  ```yaml
  volumes:
    - /run/podman/podman.sock:/run/podman/podman.sock # rootless: /run/user/<uid>/podman/podman.sock
  ```

  ```json
  { "id": "podman", "name": "Podman", "dockerHost": "unix:///run/podman/podman.sock" }
  ```

  On a machine with no Docker at all, mounting the Podman socket at `/var/run/docker.sock` and leaving `dockerHost` blank works too.

- **A remote host over SSH**, exactly like a Docker host (`ssh://user@host`). `docker -H ssh://` runs `docker system dial-stdio` on the remote, so the remote needs `docker` to mean Podman — install the `podman-docker` package, which provides that — and the API socket enabled for the SSH user as above. For a rootless user, also run `loginctl enable-linger <user>` so their socket and healthcheck timers keep running when nobody is logged in.

What is different from Docker, and how it is handled:

- **Health** is not in Podman's container list or its health events, so for a Podman host it is read with one `inspect` when Podman reports that a check ran — the health dot and an `unhealthy` alert can lag the check by one poll (5 seconds). Podman runs healthchecks from systemd timers; on a host without systemd they never run, and every container stays "starting".
- **`podman stop` sends no kill event**, so the `unexpected_exit` rule checks a few seconds later whether the restart policy brought the container back. If it stayed stopped, someone stopped it.
- Podman's extra `init`, `cleanup` and `exec` events are not shown, and its `remove` is shown as `destroy`, the same as a Docker host.

Tested against Podman 5.8, rootful, both through a mounted socket and over SSH.

## Reverse proxy

If you're putting OpenDockWatch behind a reverse proxy (nginx, Caddy, Traefik, etc.) that terminates TLS, set `TRUST_PROXY=true` in `.env` so Express trusts the proxy's `X-Forwarded-For`/`X-Forwarded-Proto` headers — this is needed for the session cookie's `Secure` flag and for the login rate limiter to see the real client IP rather than the proxy's.

Make the proxy pass the original host name (nginx: `proxy_set_header Host $http_host;`; Caddy and Traefik do this by default). OpenDockWatch refuses actions sent from another site or port, and over plain HTTP it compares the browser's `Origin` with `Host`. A rewritten `Host` makes every login and action fail with "cross-site request refused".

Leave `TRUST_PROXY` unset (the default) if OpenDockWatch is reachable directly, without a proxy in front. Trusting `X-Forwarded-For` from an untrusted client lets them spoof `req.ip` on every request, which defeats the login rate limiter (each spoofed IP gets its own fresh attempt budget) and lets an attacker forge the IP recorded in `auth.failure` log lines.
