const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Agent tokens the central has to send, so they cannot be hashed. Design: docs/architecture/server.md#agent-host-tokens.
const SECRETS_FILE = path.join(__dirname, '../config/secrets.json');
const KEY_RE = /^[0-9a-fA-F]{64}$/;

class SecretsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SecretsError';
    this.code = code;
  }
}

function filePath() {
  return process.env.OPENDOCKWATCH_SECRETS_PATH || SECRETS_FILE;
}

// 32 bytes as 64 hex characters, or null with the reason. Read at call time so a test can set it.
function keyState() {
  const raw = (process.env.SECRETS_KEY || '').trim();
  if (!raw) return { error: new SecretsError('no_key', 'SECRETS_KEY is not set in .env, so agent tokens cannot be read or stored') };
  if (!KEY_RE.test(raw)) {
    return {
      error: new SecretsError('bad_key', 'SECRETS_KEY must be 64 hex characters (32 bytes); see .env.example for how to generate one'),
    };
  }
  return { key: Buffer.from(raw, 'hex') };
}

let cached = null; // { mtimeMs, size, data }

function readFile() {
  const file = filePath();
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    cached = null;
    return { v: 1, tokens: {} };
  }
  if (cached && cached.file === file && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.data;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new SecretsError('corrupt', 'config/secrets.json is not valid JSON');
  }
  if (!data || typeof data !== 'object' || typeof data.tokens !== 'object' || !data.tokens) data = { v: 1, tokens: {} };
  cached = { file, mtimeMs: stat.mtimeMs, size: stat.size, data };
  return data;
}

// Temp file then rename, so a crash mid-write cannot leave half a file. 0600 on POSIX; Windows ignores the mode.
function writeFile(data) {
  const file = filePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* not supported on this platform */
  }
  fs.renameSync(tmp, file);
  cached = null;
}

// The host id is bound in as additional data, so a blob copied under another host's id fails to decrypt.
function encrypt(key, hostId, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(hostId, 'utf8'));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decrypt(key, hostId, entry) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'base64'));
  decipher.setAAD(Buffer.from(hostId, 'utf8'));
  decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(entry.data, 'base64')), decipher.final()]).toString('utf8');
}

function hasToken(hostId) {
  try {
    return Object.hasOwn(readFile().tokens, hostId);
  } catch {
    return false;
  }
}

function setToken(hostId, token) {
  const { key, error } = keyState();
  if (error) throw error;
  const data = readFile();
  writeFile({ v: 1, tokens: { ...data.tokens, [hostId]: encrypt(key, hostId, token) } });
}

// Throws SecretsError (no_key, bad_key, missing, wrong_key, corrupt); the message names the fix and never the token.
function getToken(hostId) {
  const { key, error } = keyState();
  if (error) throw error;
  const entry = readFile().tokens[hostId];
  if (!entry) throw new SecretsError('missing', `no token is stored for host "${hostId}"; edit the host and enter one`);
  try {
    return decrypt(key, hostId, entry);
  } catch {
    throw new SecretsError(
      'wrong_key',
      `the token for host "${hostId}" cannot be decrypted: SECRETS_KEY is not the key it was saved with; enter the token again or restore the old key`
    );
  }
}

// null when a token is stored and readable, else the reason; for the Hosts list, without the token.
function tokenProblem(hostId) {
  if (!hasToken(hostId)) return null;
  try {
    getToken(hostId);
    return null;
  } catch (err) {
    return err.message;
  }
}

function deleteToken(hostId) {
  const data = readFile();
  if (!Object.hasOwn(data.tokens, hostId)) return;
  const tokens = { ...data.tokens };
  delete tokens[hostId];
  writeFile({ v: 1, tokens });
}

module.exports = { SecretsError, hasToken, setToken, getToken, tokenProblem, deleteToken, SECRETS_FILE };
