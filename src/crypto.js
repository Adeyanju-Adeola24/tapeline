/* =====================================================================
   crypto.js — secrets, signing and verification.

   Secrets are never stored in plain text. Each channel secret is
   encrypted with AES-256-GCM using a key derived with scrypt from the
   server master key and a random per-secret salt. The master key lives
   outside the database: either in TAPELINE_MASTER_KEY or in a 0600 file
   next to the database file.

   The encrypted blob is the only thing that ever touches the disk, so
   reading the database file does not reveal a secret.
   ===================================================================== */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/* A channel secret looks like this: whsec_<base64url> */
const SECRET_PREFIX = 'whsec_';

/**
 * Generate a new channel secret.
 * @param {number} bytes entropy in bytes (default 32)
 * @returns {string}
 */
export function generateSecret(bytes = 32) {
  return SECRET_PREFIX + crypto.randomBytes(bytes).toString('base64url');
}

/**
 * Resolve the master key used to encrypt channel secrets.
 *
 * Order: TAPELINE_MASTER_KEY env var, then "<db path>.master.key".
 * The file is created with mode 0600 on first use.
 *
 * @param {string} dbPath path of the SQLite file
 * @returns {Buffer} 32 bytes
 */
export function resolveMasterKey(dbPath) {
  const fromEnv = process.env.TAPELINE_MASTER_KEY;
  if (fromEnv && fromEnv.trim()) {
    const text = fromEnv.trim();
    if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, 'hex');
    return Buffer.from(text, 'base64');
  }

  const keyPath = dbPath + '.master.key';
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, 'utf8').trim();
    return Buffer.from(raw, 'base64');
  }

  const key = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(path.resolve(keyPath)), { recursive: true });
  fs.writeFileSync(keyPath, key.toString('base64'), { mode: 0o600 });
  return key;
}

/**
 * Derive the per-secret encryption key with scrypt.
 * @param {Buffer} masterKey
 * @param {Buffer} salt
 * @returns {Buffer}
 */
function deriveKey(masterKey, salt) {
  return crypto.scryptSync(masterKey, salt, 32, { N: 16384, r: 8, p: 1 });
}

/**
 * Encrypt a secret for storage.
 * @param {string} plain
 * @param {Buffer} masterKey
 * @returns {string} a compact JSON blob (base64 pieces)
 */
export function encryptSecret(plain, masterKey) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(masterKey, salt), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return JSON.stringify({
    s: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    c: data.toString('base64')
  });
}

/**
 * Decrypt a stored secret.
 * @param {string} blob
 * @param {Buffer} masterKey
 * @returns {string}
 */
export function decryptSecret(blob, masterKey) {
  const parts = JSON.parse(blob);
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    deriveKey(masterKey, Buffer.from(parts.s, 'base64')),
    Buffer.from(parts.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(parts.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(parts.c, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

/**
 * HMAC-SHA256 of a payload, hex encoded.
 * @param {string} secret
 * @param {string|Buffer} payload
 * @returns {string}
 */
export function hmacHex(secret, payload) {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Constant-time comparison of two hex digests.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length || a.length === 0) return false;
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/**
 * Build a timestamped signature header value: "t=<unix>,v1=<hex>".
 * @param {string} secret
 * @param {string} body
 * @param {number} [at] epoch milliseconds (default now)
 * @returns {string}
 */
export function signBody(secret, body, at = Date.now()) {
  const seconds = Math.floor(at / 1000);
  const mac = hmacHex(secret, seconds + '.' + body);
  return 't=' + seconds + ',v1=' + mac;
}

/**
 * Build a plain signature header value: "sha256=<hex>".
 * @param {string} secret
 * @param {string} body
 * @returns {string}
 */
export function signBodyPlain(secret, body) {
  return 'sha256=' + hmacHex(secret, body);
}
