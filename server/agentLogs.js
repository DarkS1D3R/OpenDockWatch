const hostDriver = require('./hostDriver');
const logger = require('./logger');

// Held log streams and downloads on the agent. One central needs one stream per open pane, so the
// caps are generous; they exist to bound docker children. Why: docs/architecture/server.md#agent-api.
const MAX_LOG_STREAMS = 32;
const MAX_LOG_DOWNLOADS = 4;
// One token's share, below the global cap so it can never take the last slots (never evicts either).
const MAX_LOG_STREAMS_PER_TOKEN = 24;
const MAX_LOG_DOWNLOADS_PER_TOKEN = 3;
// A blank line (never a real log line: --timestamps prefixes every one) keeps a quiet stream from looking dead.
const HEARTBEAT_MS = 30_000;

const open = new Map(); // cleanup function -> { kind, tokenId, openedAt }

function openCount(kind, tokenId) {
  return [...open.values()].filter((meta) => (!kind || meta.kind === kind) && (tokenId === undefined || meta.tokenId === tokenId)).length;
}

// Room for one more: never evicts, since one token legitimately holds many streams (several viewers
// and panes) and replacing one would flap through reconnects. Returns null, or why the caller answers 429.
function refusal(kind, tokenId) {
  const stream = kind === 'stream';
  const total = stream ? MAX_LOG_STREAMS : MAX_LOG_DOWNLOADS;
  const mine = stream ? MAX_LOG_STREAMS_PER_TOKEN : MAX_LOG_DOWNLOADS_PER_TOKEN;
  if (openCount(kind) >= total) return `too many open log ${kind}s on this agent (max ${total}); close a pane and retry`;
  if (openCount(kind, tokenId) >= mine) return `too many open log ${kind}s for this token (max ${mine}); close a pane and retry`;
  return null;
}

// Whole lines only, per stream: stdout and stderr are independent byte streams, and a line split
// across chunks must not be interleaved with the other stream's. `flush` writes a trailing partial line.
function lineWriter(write) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk.toString('utf8');
      const parts = buffer.split('\n');
      buffer = parts.pop();
      for (const line of parts) if (line.length) write(line + '\n');
    },
    flush() {
      if (buffer.length) write(buffer + '\n');
      buffer = '';
    },
  };
}

// kind 'stream': `docker logs -f` as raw text lines, stdout and stderr merged as the UI does.
// kind 'download': `docker logs` to the end, the same bytes the UI's download sends.
function serveLogs(kind, req, res, { tail }) {
  const host = req.odwHost;
  const id = req.params.id;
  const refused = refusal(kind, req.apiToken.id);
  if (refused) return res.status(429).json({ error: refused });

  res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  if (kind === 'download') {
    logger.info('logs.download', { host: host.id, container: id, tail, token: req.apiToken.name });
  }
  res.flushHeaders();
  const child = kind === 'stream' ? hostDriver.streamLogs(host, id, { tail }) : hostDriver.downloadLogs(host, id, { tail });

  const openedAt = Date.now();
  let closed = false;
  let bytes = 0;
  let draining = false;
  const write = (text) => {
    try {
      bytes += text.length;
      const ok = res.write(text);
      if (!ok && !draining) {
        draining = true;
        for (const s of [child.stdout, child.stderr]) if (s && typeof s.pause === 'function') s.pause();
        res.once('drain', () => {
          draining = false;
          for (const s of [child.stdout, child.stderr]) if (s && typeof s.resume === 'function') s.resume();
        });
      }
    } catch {
      /* socket gone: res 'close' runs cleanup */
    }
  };

  const heartbeat =
    kind === 'stream'
      ? setInterval(() => {
          try {
            res.write('\n');
          } catch {
            /* socket gone */
          }
        }, HEARTBEAT_MS)
      : null;
  if (heartbeat && heartbeat.unref) heartbeat.unref();

  const out = lineWriter(write);
  const err = lineWriter(write);
  const cleanup = (closedBy) => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    open.delete(cleanup);
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    try {
      res.end();
    } catch {
      /* socket already closed */
    }
    logger.info(`agent.logs.${kind}.close`, {
      host: host.id,
      container: id,
      closedBy,
      heldSec: Math.round((Date.now() - openedAt) / 1000),
      bytes,
      open: open.size,
    });
  };
  open.set(cleanup, { kind, tokenId: req.apiToken.id, openedAt });
  if (kind === 'stream') {
    logger.info('agent.logs.stream.open', { host: host.id, container: id, tail, token: req.apiToken.name, open: openCount('stream') });
  }

  // Every callback below is wrapped: one that throws inside a child's stdout handler exits the process.
  const guarded = (fn) => (arg) => {
    try {
      fn(arg);
    } catch (e) {
      logger.error('agent.logs.failed', { host: host.id, container: id, error: e.message });
    }
  };
  if (child.stdout)
    child.stdout.on(
      'data',
      guarded((chunk) => out.push(chunk))
    );
  if (child.stderr)
    child.stderr.on(
      'data',
      guarded((chunk) => err.push(chunk))
    );
  child.on('error', (e) => {
    logger.error('agent.logs.stream_failed', { host: host.id, container: id, error: e.message });
    write(`[opendockwatch] failed to ${kind === 'stream' ? 'stream' : 'fetch'} logs: ${e.message}\n`);
    cleanup('error');
  });
  child.on('close', () => {
    out.flush();
    err.flush();
    cleanup('child');
  });
  res.on('close', () => cleanup('client'));
}

// For shutdown: every held stream and download is ended and its child killed.
function closeAll() {
  for (const cleanup of [...open.keys()]) cleanup('shutdown');
}

module.exports = {
  serveLogs,
  closeAll,
  openCount,
  lineWriter,
  MAX_LOG_STREAMS,
  MAX_LOG_DOWNLOADS,
  MAX_LOG_STREAMS_PER_TOKEN,
  MAX_LOG_DOWNLOADS_PER_TOKEN,
  HEARTBEAT_MS,
};
