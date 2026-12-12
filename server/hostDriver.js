const docker = require('./docker');

// Resolves a host's implementation. Phase 3 adds the agent branch keyed on host.type === 'agent'.
function driverFor() {
  return docker;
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
