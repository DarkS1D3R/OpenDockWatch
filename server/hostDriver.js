const docker = require('./docker');
const agentClient = require('./agentClient');

// Resolves a host's implementation: an agent host goes to agentClient, anything else to docker.js.
function driverFor(host) {
  return host && host.type === 'agent' ? agentClient : docker;
}

// Every function that takes a host and talks to its daemon. Each wrapper looks the implementation
// up at call time, so a test stub on the docker module object is still the one that runs.
const HOST_FUNCTIONS = [
  'listContainers',
  'getStats',
  'streamStats',
  'getHostInfo',
  'checkHost',
  'testHostConnection',
  'streamEvents',
  'containerAction',
  'getContainerStatus',
  'getRestartPolicy',
  'getContainerInspect',
  'getContainerTop',
  'streamLogs',
  'downloadLogs',
  'getLogsBefore',
  'getLogsAfter',
  'searchLogs',
  'getDiskUsage',
  'getDiskUsageImages',
  'getInventoryDf',
  'getNetworks',
  'getTopologyMeta',
  'getTopology',
  'getContainerImages',
  'getImageRepoDigests',
  'refreshIconHints',
  'refreshPodmanHealth',
];

const wrappers = {};
for (const name of HOST_FUNCTIONS) {
  wrappers[name] = (host, ...rest) => driverFor(host)[name](host, ...rest);
}

module.exports = { driverFor, ...wrappers };
