const crypto = require('crypto');
const rateLimit = require('express-rate-limit');

const { MemoryStore, ipKeyGenerator } = rateLimit;
const db = require('./db');
const logger = require('./logger');

// Why SHA-256 and not bcrypt, and the whole token design: docs/architecture/server.md#api-tokens.
const TOKEN_PREFIX = 'odw_';
const TOKEN_RE = /^odw_[A-Za-z0-9_-]{43}$/;
const SCOPES = ['read', 'logs', 'admin'];
const TOUCH_INTERVAL_MS = 60_000;

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function generateToken() {
  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  // The first 8 characters after `odw_`: enough to tell tokens apart in a list, nowhere near enough to guess.
  return { token, hash: hashToken(token), prefix: token.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + 8) };
}

function isValidScope(scope) {
  return typeof scope === 'string' && SCOPES.includes(scope);
}

// Scopes are cumulative (read < logs < admin). An unknown scope on either side never passes.
function hasScope(tokenScope, required) {
  const have = SCOPES.indexOf(tokenScope);
  const need = SCOPES.indexOf(required);
  return have !== -1 && need !== -1 && have >= need;
}

// Returns the token from an `Authorization: Bearer <token>` header, or null if absent or malformed
// in any way. The format check runs before anything is hashed or looked up.
function parseBearer(header) {
  if (typeof header !== 'string') return null;
  const m = /^Bearer ([^\s]+)$/i.exec(header);
  return m && TOKEN_RE.test(m[1]) ? m[1] : null;
}

// At most one write per token per interval: a central polls every few seconds and a sqlite write
// per request is event-loop time for a timestamp nobody needs to the second.
function createTouchThrottle(write, intervalMs = TOUCH_INTERVAL_MS) {
  const last = new Map();
  return function touch(id, now = Date.now()) {
    const prev = last.get(id);
    if (prev !== undefined && now - prev < intervalMs) return false;
    last.set(id, now);
    write(id, now);
    return true;
  };
}

const touchLastUsed = createTouchThrottle((id, ts) => db.touchApiToken(id, ts));

// Counts only 401s (a bad or missing token): a 403/404/500 from a caller holding a valid token is
// not guessing, and counting it would lock a central out over an ordinary error. Logged once per window.
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const limitedLoggedAt = new Map();
// Held here so a request with a valid token can give its hit back early (releaseHit).
const failureStore = new MemoryStore();
const failureLimiter = rateLimit({
  store: failureStore,
  keyGenerator: (req) => {
    req.apiTokenLimitKey = ipKeyGenerator(req.ip);
    return req.apiTokenLimitKey;
  },
  windowMs: FAILURE_WINDOW_MS,
  limit: 10,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.statusCode !== 401 && !req.apiTokenHitReleased,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too many failed token attempts, try again later' },
  handler: (req, res, next, options) => {
    const now = Date.now();
    if (!(now - (limitedLoggedAt.get(req.ip) || 0) < FAILURE_WINDOW_MS)) {
      limitedLoggedAt.set(req.ip, now);
      logger.warn('api_token.rate_limited', { ip: req.ip, limit: options.limit });
    }
    res.status(options.statusCode).json(options.message);
  },
});

function reject(req, res, reason) {
  // Never the token, its hash or its prefix: a failed attempt may be a mistyped real one.
  logger.warn('api_token.failure', { ip: req.ip, reason, path: req.path });
  res.set('WWW-Authenticate', 'Bearer');
  return res.status(401).json({ error: 'invalid or missing API token' });
}

// Bearer only: the session cookie is never read here, so a browser session alone gets a 401.
function authenticate(requiredScope) {
  return (req, res, next) => {
    const token = parseBearer(req.get('authorization'));
    if (!token) return reject(req, res, req.get('authorization') ? 'malformed' : 'missing');
    const row = db.findActiveTokenByHash(hashToken(token));
    if (!row) return reject(req, res, 'unknown_or_revoked');
    if (!hasScope(row.scope, requiredScope)) {
      logger.warn('api_token.forbidden', { ip: req.ip, tokenId: row.id, scope: row.scope, required: requiredScope });
      return res.status(403).json({ error: `token scope "${row.scope}" is not enough - "${requiredScope}" required` });
    }
    touchLastUsed(row.id);
    req.apiToken = { id: row.id, name: row.name, scope: row.scope };
    next();
  };
}

// The limiter refunds a hit only on 'finish', which a dropped stream or a request the central gave
// up on never emits. Refunding as soon as the token checks out means only bad tokens ever count.
function releaseHit(req) {
  if (req.apiTokenHitReleased || !req.apiTokenLimitKey) return;
  req.apiTokenHitReleased = true;
  Promise.resolve(failureStore.decrement(req.apiTokenLimitKey)).catch(() => {});
}

function requireApiToken(requiredScope) {
  if (!SCOPES.includes(requiredScope)) throw new Error(`unknown scope "${requiredScope}"`);
  const release = (req, res, next) => {
    releaseHit(req);
    next();
  };
  return [failureLimiter, authenticate(requiredScope), release];
}

module.exports = {
  SCOPES,
  TOKEN_RE,
  hashToken,
  generateToken,
  isValidScope,
  hasScope,
  parseBearer,
  createTouchThrottle,
  failureLimiter,
  requireApiToken,
};
