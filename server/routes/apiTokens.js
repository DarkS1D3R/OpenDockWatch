const express = require('express');
const { requireAdmin } = require('../auth');
const db = require('../db');
const logger = require('../logger');
const { SCOPES, isValidScope } = require('../apiTokens');

const router = express.Router();

const NAME_MAX = 64;

// Not a container action: host_id is NOT NULL so it carries a marker, and the token's name goes in
// container_name so the Audit log tab shows what was touched. None of the manual stop/start
// counters can match: they filter on action IN (stop/start/restart) and a container id.
function audit(req, action, name) {
  db.insertAuditLog({
    ts: Date.now(),
    username: req.session.username || null,
    hostId: 'app',
    containerId: null,
    containerName: name,
    action,
    result: 'ok',
    error: null,
  });
}

// A privileged GET: it lists who can reach the agent API. Hashes are never selected.
router.get('/api-tokens', requireAdmin, (req, res) => {
  res.json(db.listApiTokens());
});

router.post('/api-tokens', requireAdmin, (req, res) => {
  const { name, scope } = req.body || {};
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || trimmed.length > NAME_MAX) {
    return res.status(400).json({ error: `name is required, up to ${NAME_MAX} characters` });
  }
  if (!isValidScope(scope)) {
    return res.status(400).json({ error: `scope must be one of ${SCOPES.join(', ')}` });
  }
  const { id, token } = db.createApiToken({ name: trimmed, scope, createdBy: req.session.username || null });
  audit(req, 'api_token_create', trimmed);
  logger.info('api_token.create', { user: req.session.username, tokenId: id, name: trimmed, scope });
  // The one and only time the plaintext token leaves the server.
  res.status(201).json({ id, name: trimmed, scope, token });
});

router.post('/api-tokens/:id/revoke', requireAdmin, (req, res) => {
  const id = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : null;
  const known = id !== null && db.listApiTokens().find((t) => t.id === id);
  if (!known || !db.revokeApiToken(id)) {
    return res.status(404).json({ error: 'unknown or already revoked token' });
  }
  audit(req, 'api_token_revoke', known.name);
  logger.info('api_token.revoke', { user: req.session.username, tokenId: id, name: known.name });
  res.json({ ok: true });
});

module.exports = router;
