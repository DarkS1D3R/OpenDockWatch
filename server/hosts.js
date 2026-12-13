const fs = require('fs');
const path = require('path');
const logger = require('./logger');

// OPENDOCKWATCH_HOSTS_PATH points the tests at a temp file, the way OPENDOCKWATCH_DB_PATH does for sqlite.
const HOSTS_FILE = process.env.OPENDOCKWATCH_HOSTS_PATH || path.join(__dirname, '../config/hosts.json');
const CONFIG_DIR = path.dirname(HOSTS_FILE);
const EXAMPLE_FILE = path.join(__dirname, '../config/hosts.example.json');

let cache = null;

function readHostsFile() {
  const file = fs.existsSync(HOSTS_FILE) ? HOSTS_FILE : EXAMPLE_FILE;
  if (file === EXAMPLE_FILE) {
    logger.warn('hosts.config.missing', { using: 'config/hosts.example.json', hint: 'copy it to config/hosts.json and edit for real use' });
  }
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw);
}

function loadHosts() {
  if (!cache) cache = readHostsFile();
  return cache;
}

function getHost(id) {
  return loadHosts().find((h) => h.id === id);
}

// Always writes hosts.json (even if the process booted from hosts.example.json), so the first
// GUI-added host is what promotes a fresh install off the example file for good.
function saveHosts(list) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(HOSTS_FILE, JSON.stringify(list, null, 2) + '\n', 'utf8');
  cache = list;
}

const HOST_ID_RE = /^[a-zA-Z0-9_-]+$/;

function isValidHostId(id) {
  return typeof id === 'string' && HOST_ID_RE.test(id);
}

// Blank is the local socket; otherwise ssh://user@host, or unix:///absolute/path for another
// socket on this machine (a mounted Podman socket). The leading-dash refusal is argv-injection
// defence, same reasoning as index.js's CONTAINER_ID_RE. See docs/architecture/server.md.
function isValidDockerHostUrl(url) {
  if (!url) return true;
  if (typeof url !== 'string') return false;
  if (url.startsWith('unix://')) return /^unix:\/\/\/[^\s-][^\s]*$/.test(url) && !url.includes('..');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'ssh:' || !parsed.hostname) return false;
  return !parsed.hostname.startsWith('-') && !parsed.username.startsWith('-');
}

// Two hosts both pointing at the local socket would just monitor the same daemon twice under
// different ids - excludeId lets an edit check against every *other* host without tripping on
// itself when it was already the local one.
function hasLocalHost(hosts, excludeId = null) {
  return hosts.some((h) => !h.dockerHost && !isAgentHost(h) && h.id !== excludeId);
}

// No type means a CLI host, so existing hosts.json entries need no migration.
function isAgentHost(host) {
  return !!host && host.type === 'agent';
}

const DEFAULT_AGENT_PORT = 3000;
const DEFAULT_HTTPS_PORT = 443;

// Strict on purpose: the token is sent to whatever this names. Returns { url } in canonical form
// (scheme://host:port, no path) or { error }. No port means 443 for https and 3000 (the agent's own) for http.
function parseAgentUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return { error: 'agentUrl is required' };
  const raw = input.trim();
  if ([...raw].some((ch) => ch === '\\' || ch.charCodeAt(0) <= 0x20 || ch.charCodeAt(0) === 0x7f)) {
    return { error: 'agentUrl must not contain spaces, backslashes or control characters' };
  }
  const match = /^(https?):\/\/(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)(?::(\d+))?\/?$/i.exec(raw);
  if (!match) return { error: 'agentUrl must look like http(s)://host[:port] with no credentials, path, query or fragment' };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { error: 'agentUrl is not a valid URL' };
  }
  // The parser's reading must be the one that was matched, so nothing can be re-interpreted into another host.
  if (!parsed.hostname || parsed.hostname !== match[2].toLowerCase()) return { error: 'agentUrl needs a plain host name or IP address' };
  const secure = match[1].toLowerCase() === 'https';
  const port = match[3] === undefined ? (secure ? DEFAULT_HTTPS_PORT : DEFAULT_AGENT_PORT) : Number(match[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'agentUrl port must be 1 to 65535' };
  return { url: `${parsed.protocol}//${parsed.hostname}:${port}` };
}

// The token never goes over plain HTTP unless this host opted in (allowInsecure: true). Returns the refusal text or null.
function insecureTransportError(agentUrl, allowInsecure) {
  if (typeof agentUrl !== 'string' || !/^http:/i.test(agentUrl) || allowInsecure === true) return null;
  return 'plain HTTP to an agent is refused because the token would travel unencrypted: use https (behind a reverse proxy), or allow plain HTTP for this host on a trusted network only (allowInsecure)';
}

// Invalidate on any change under config/ - covers editing hosts.json in place and it being
// created/removed (which switches the active file) - so config changes apply live. unref() so
// this background watcher alone doesn't keep the process (or a test requiring this module) alive.
try {
  fs.watch(CONFIG_DIR, () => {
    cache = null;
  }).unref();
} catch (err) {
  logger.warn('hosts.config.watch_failed', { dir: CONFIG_DIR, error: err.message });
}

module.exports = {
  loadHosts,
  getHost,
  saveHosts,
  isValidHostId,
  isValidDockerHostUrl,
  hasLocalHost,
  isAgentHost,
  parseAgentUrl,
  insecureTransportError,
  DEFAULT_AGENT_PORT,
};
