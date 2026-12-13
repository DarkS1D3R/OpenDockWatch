// Pure helpers for the Settings > Hosts form: agent host drafts, request bodies and the one-line texts.
export const DEFAULT_AGENT_PORT = 3000;
export const DEFAULT_HTTPS_PORT = 443;

// The port a blank field means: 443 behind TLS (a reverse proxy), the agent's own 3000 over plain HTTP.
export function defaultPortFor(https) {
  return https ? DEFAULT_HTTPS_PORT : DEFAULT_AGENT_PORT;
}

// After the HTTPS toggle: a port still at the other scheme's default follows it; blank or typed ports stay.
export function portAfterHttpsToggle(port, https) {
  const other = defaultPortFor(!https);
  return port !== '' && port !== null && port !== undefined && Number(port) === other ? defaultPortFor(https) : port;
}

export function emptyHostDraft() {
  return {
    type: 'docker',
    id: '',
    name: '',
    dockerHost: '',
    address: '',
    port: DEFAULT_AGENT_PORT,
    https: false,
    allowInsecure: false,
    token: '',
  };
}

// Splits a saved agentUrl back into the form's address, port and HTTPS fields.
export function draftFromAgentUrl(agentUrl) {
  try {
    const url = new URL(agentUrl);
    return {
      address: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
      https: url.protocol === 'https:',
    };
  } catch {
    return { address: '', port: DEFAULT_AGENT_PORT, https: false };
  }
}

// The body for POST/PUT /settings/hosts and POST /settings/hosts/test. A blank token is left out, so an
// edit keeps the stored one (and the draft test falls back to it when the id names a saved host).
export function agentBody(draft) {
  const body = {
    type: 'agent',
    address: String(draft.address || '').trim(),
    port: Number(draft.port) || defaultPortFor(!!draft.https),
    https: !!draft.https,
  };
  body.allowInsecure = !draft.https && !!draft.allowInsecure;
  if (draft.id) body.id = draft.id;
  if (draft.name) body.name = draft.name;
  if (draft.token) body.token = draft.token;
  return body;
}

// Plain HTTP needs the explicit opt-in before the form may save or test.
export function insecureBlocked(draft) {
  return !draft.https && !draft.allowInsecure;
}

// The tooltip of the "Plain HTTP" marker on a host row.
export const INSECURE_TITLE = 'Plain HTTP: the API token travels unencrypted. Use only on a trusted network.';

// "Connected. Agent 1.4.0, Docker, token scope admin." for a successful test.
export function agentTestMessage(result) {
  const a = (result && result.agent) || {};
  const parts = [];
  if (a.version) parts.push(`agent ${a.version}`);
  if (a.engine) parts.push(a.engine === 'podman' ? 'Podman' : 'Docker');
  parts.push(a.scope ? `token scope ${a.scope}` : 'token scope unknown');
  return `Connected: ${parts.join(', ')}.`;
}

export function hostTypeLabel(host) {
  return host && host.type === 'agent' ? 'OpenDockWatch agent' : 'Docker CLI';
}

// The muted line under a host's name in the list.
export function hostAddressLabel(host) {
  if (host.type === 'agent') return host.agentUrl;
  return host.dockerHost || 'local socket';
}
