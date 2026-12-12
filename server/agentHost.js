const hosts = require('./hosts');
const docker = require('./docker');

// The agent API serves exactly one of this instance's hosts: AGENT_HOST_ID, else the local socket.
// Resolved per request so a config reload applies. Why: docs/architecture/server.md#agent-api.
function resolveAgentHost() {
  const wanted = (process.env.AGENT_HOST_ID || '').trim();
  const list = hosts.loadHosts();
  if (!wanted) {
    const local = list.find((h) => !h.dockerHost && h.type !== 'agent');
    if (local) return { host: local };
    return { error: 'no eligible host: configure a host without dockerHost, or set AGENT_HOST_ID to a unix:// host' };
  }
  const host = list.find((h) => h.id === wanted);
  if (!host) return { error: `AGENT_HOST_ID "${wanted}" is not a configured host` };
  if (host.type === 'agent' || docker.isSshHost(host)) {
    return { error: `AGENT_HOST_ID "${wanted}" is a remote host; the agent API serves only the local socket or a unix:// socket` };
  }
  if (host.dockerHost && !host.dockerHost.startsWith('unix://')) {
    return { error: `AGENT_HOST_ID "${wanted}" is not a local or unix:// host` };
  }
  return { host };
}

// Stores the host on req.odwHost (never req.host) or answers 503 naming the problem.
function requireServedHost(req, res, next) {
  const { host, error } = resolveAgentHost();
  if (!host) return res.status(503).json({ error });
  req.odwHost = host;
  next();
}

module.exports = { resolveAgentHost, requireServedHost };
