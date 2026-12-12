// What the UI offers on a host: from its type, the agent token's scope, and what this central supports.
// Why and how: docs/architecture/frontend.md#host-capabilities.
const SCOPE_RANK = { read: 0, logs: 1, admin: 2 };

// What an agent token needs for each capability. Logs and actions also need the central side below.
const NEEDS_SCOPE = { logs: 'logs', actions: 'admin', top: 'admin', unmaskedInspect: 'admin' };

// What this central can do through an agent. Phase 5 sets actions to true.
export const AGENT_SUPPORT = { logs: true, actions: false, top: true, unmaskedInspect: true };

// What the agent must list in its /info capabilities, checked once the central has read them (a null list is unknown).
const NEEDS_AGENT_CAPABILITY = { logs: 'logs' };

export function scopeAtLeast(scope, needed) {
  return Object.hasOwn(SCOPE_RANK, scope) && SCOPE_RANK[scope] >= SCOPE_RANK[needed];
}

// `host` is a /hosts or /overview row ({ type, agent: { scope } }); a CLI host, or none, can do everything.
export function hostCan(host, capability) {
  if (!host || host.type !== 'agent') return true;
  if (!Object.hasOwn(NEEDS_SCOPE, capability)) return false;
  if (!AGENT_SUPPORT[capability]) return false;
  if (!scopeAtLeast(host.agent ? host.agent.scope : null, NEEDS_SCOPE[capability])) return false;
  return !agentTooOld(host, capability);
}

// True when the agent has reported its capabilities and this one is not among them (a build from before it existed).
function agentTooOld(host, capability) {
  const needed = NEEDS_AGENT_CAPABILITY[capability];
  const listed = host.agent ? host.agent.capabilities : null;
  return !!needed && Array.isArray(listed) && !listed.includes(needed);
}

// The line for an agent host whose scope or support rules something out, else null.
export function limitNote(host, capability) {
  if (hostCan(host, capability)) return null;
  if (!AGENT_SUPPORT[capability]) return 'Not available on agent hosts yet.';
  if (agentTooOld(host, capability) && scopeAtLeast(host.agent.scope, NEEDS_SCOPE[capability])) {
    return "This host's agent is too old for this; upgrade it.";
  }
  return `This host's API token has ${host.agent && host.agent.scope ? `the ${host.agent.scope} scope` : 'no known scope yet'}, which is too low.`;
}
