const hostDriver = require('./hostDriver');
const eventWatcher = require('./eventWatcher');
const logger = require('./logger');

// Concurrent /events streams. One central needs one; the spare slots cover its reconnect overlap.
const MAX_EVENT_STREAMS = 4;
// A blank line every so often keeps a proxy's idle timeout from cutting a quiet stream. Consumers skip blanks.
const HEARTBEAT_MS = 30_000;

const open = new Map(); // cleanup function -> { tokenId, openedAt } for each stream held right now

function openCount() {
  return open.size;
}

// The docker-shaped line for a synthesized health transition: its `raw` plus the timestamps docker adds.
function synthesizedLine(event) {
  return JSON.stringify({ ...event.raw, scope: 'local', time: Math.floor(event.ts / 1000), timeNano: event.ts * 1e6 });
}

// Streams the host's raw `docker events` lines to the response. Every callback here is wrapped:
// one that throws inside the child's stdout handler would exit the process.
function serveEvents(req, res, since) {
  const host = req.odwHost;
  // At the cap, a reconnect replaces the same token's oldest stream: a central that vanished without
  // closing leaves a half-open stream the agent may not notice for minutes. Other tokens get 429.
  if (open.size >= MAX_EVENT_STREAMS) {
    const oldest = [...open].find(([, meta]) => meta.tokenId === req.apiToken.id);
    if (!oldest) return res.status(429).json({ error: `too many event streams (max ${MAX_EVENT_STREAMS})` });
    oldest[0]('replaced');
  }

  res.set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const child = since ? hostDriver.streamEvents(host, { since }) : hostDriver.streamEvents(host);

  const openedAt = Date.now();
  let lines = 0;
  let closed = false;
  let buffer = '';
  const write = (text) => {
    try {
      return res.write(text);
    } catch {
      return true;
    }
  };

  const onSynthesized = (event) => {
    try {
      write(synthesizedLine(event) + '\n');
      lines += 1;
    } catch (err) {
      logger.error('agent.events.failed', { host: host.id, error: err.message });
    }
  };
  const channel = `host:${host.id}`;
  eventWatcher.synthesizedEvents.on(channel, onSynthesized);
  const heartbeat = setInterval(() => write('\n'), HEARTBEAT_MS);
  if (heartbeat.unref) heartbeat.unref();

  const cleanup = (closedBy) => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    eventWatcher.synthesizedEvents.off(channel, onSynthesized);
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
    logger.info('agent.events.close', {
      host: host.id,
      closedBy,
      heldSec: Math.round((Date.now() - openedAt) / 1000),
      lines,
      open: open.size,
    });
  };
  open.set(cleanup, { tokenId: req.apiToken.id, openedAt });
  logger.info('agent.events.open', { host: host.id, since: since || null, token: req.apiToken.name, open: open.size });

  if (child.stdout) {
    child.stdout.on('data', (chunk) => {
      try {
        buffer += chunk.toString('utf8');
        const parts = buffer.split('\n');
        buffer = parts.pop();
        let drained = true;
        for (const line of parts) {
          if (!line.trim()) continue;
          lines += 1;
          if (!write(line + '\n')) drained = false;
        }
        if (!drained && typeof child.stdout.pause === 'function') {
          child.stdout.pause();
          res.once('drain', () => child.stdout.resume());
        }
      } catch (err) {
        logger.error('agent.events.failed', { host: host.id, error: err.message });
      }
    });
  }
  if (child.stderr) {
    child.stderr.on('data', () => {
      /* CLI warnings; the central tracks reachability through /check */
    });
  }
  child.on('error', (err) => {
    logger.error('agent.events.stream_failed', { host: host.id, error: err.message });
    cleanup('error');
  });
  child.on('close', () => cleanup('child'));
  res.on('close', () => cleanup('client'));
}

// For shutdown: every held stream is ended and its child killed.
function closeAll() {
  for (const cleanup of [...open.keys()]) cleanup('shutdown');
}

module.exports = { serveEvents, closeAll, openCount, synthesizedLine, MAX_EVENT_STREAMS, HEARTBEAT_MS };
