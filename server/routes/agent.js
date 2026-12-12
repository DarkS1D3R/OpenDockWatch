const express = require('express');
const { requireApiToken } = require('../apiTokens');

// The agent API: bearer-token only, mounted outside the session-guarded `/api` (see index.js).
// Phase 1 has the one endpoint; the rest of v1 lands here. Design: docs/architecture/server.md#api-tokens.
const router = express.Router();

router.get('/token', requireApiToken('read'), (req, res) => {
  res.json({ name: req.apiToken.name, scope: req.apiToken.scope });
});

module.exports = router;
