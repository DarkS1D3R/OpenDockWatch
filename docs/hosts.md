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

A host can also be another OpenDockWatch instance with `AGENT_ENABLED=true`, reached over HTTP(S) with an API token instead of SSH ([agent API](agent-api.md)). In Settings > Hosts the central stores the address, port and token; the token is kept in `config/secrets.json`, encrypted under `SECRETS_KEY` from `.env` (generate one as `.env.example` shows), and is never shown again. Without `SECRETS_KEY`, or with a different one than the token was saved under, agent hosts report an error and are not monitored; other hosts are unaffected. Monitoring and logs work (live tail, history paging, compose search and download, with a token of scope `logs` or `admin` on an agent that is up to date); start, stop and restart (single containers and whole compose projects) work with a token of scope `admin` on an up-to-date agent; the agent performs them, and both instances keep an audit row (the agent's names the central user, as `<token name> (via <user>)`). Compose scripts work too, but they live on the agent: put them under the agent's own `COMPOSE_SCRIPTS_DIR/<its host id>/<project>/` (see [compose scripts](compose-scripts.md)). If the connection drops mid-action, the central reports that the result is unknown rather than guessing; check the container's state. A token below `admin` hides the start/stop/restart buttons, a `read` token, or an agent from before logs existed, hides the Logs tab, and each says why. Process lists (`top`) need an `admin` token.

To add one, open Settings > Hosts, switch the form to **OpenDockWatch agent (API)** and enter the address (IP or domain), the port (default 3000, or 443 behind a reverse proxy), whether to use HTTPS, and the token created on the agent (Settings > API tokens there, or `npm run create-token`). **Test connection** checks those values before anything is saved, and reports the agent version, engine and token scope, or the real reason it failed (rejected token, refused connection, timeout, untrusted certificate, incompatible API version). Plain HTTP sends the token unencrypted, so it is refused unless you tick **Allow plain HTTP (trusted network only)** for that host; see [Securing the connection](#securing-the-connection-to-an-agent). Editing a saved agent host shows "token set" with a Replace button; the token is never shown again. A host cannot change type: remove it and add it again. The Hosts tab marks these hosts **API** and the host card shows the agent's version.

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
- **The `Authorization` header passed through** to the agent.
- **No redirect from http to https for the API path.** The central never follows a redirect, because that could send the token somewhere it was not entered. Enter the https address in the host form; an http address that redirects fails with "redirects are never followed".
- Expose only `/api/agent/v1/` (and `/healthz` if you want it). The agent's UI does not belong on the internet.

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

Leave `TRUST_PROXY` unset (the default) if OpenDockWatch is reachable directly, without a proxy in front. Trusting `X-Forwarded-For` from an untrusted client lets them spoof `req.ip` on every request, which defeats the login rate limiter (each spoofed IP gets its own fresh attempt budget) and lets an attacker forge the IP recorded in `auth.failure` log lines.
