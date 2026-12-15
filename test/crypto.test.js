/* =====================================================================
   crypto.test.js — the pieces the security of tapeline rests on.
   ===================================================================== */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  generateSecret,
  encryptSecret,
  decryptSecret,
  resolveMasterKey,
  hmacHex,
  safeEqualHex,
  signBody,
  signBodyPlain
} from '../src/crypto.js';
import { verifySignature } from '../src/app.js';

test('a generated secret has the whsec_ prefix and is long enough', () => {
  const secret = generateSecret();
  assert.ok(secret.startsWith('whsec_'));
  assert.ok(secret.length > 30);
  assert.notEqual(secret, generateSecret());
});

test('a secret survives an encrypt and decrypt round trip', () => {
  const key = Buffer.alloc(32, 3);
  const secret = generateSecret();
  const blob = encryptSecret(secret, key);
  assert.equal(blob.includes(secret), false);
  assert.equal(decryptSecret(blob, key), secret);
});

test('the wrong master key cannot decrypt a secret', () => {
  const blob = encryptSecret(generateSecret(), Buffer.alloc(32, 1));
  assert.throws(() => decryptSecret(blob, Buffer.alloc(32, 2)));
});

test('the master key file is created with owner-only permissions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapeline-key-'));
  try {
    const dbFile = path.join(dir, 'x.db');
    const key = resolveMasterKey(dbFile);
    assert.equal(key.length, 32);
    const keyPath = dbFile + '.master.key';
    assert.ok(fs.existsSync(keyPath));
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
    assert.deepEqual(resolveMasterKey(dbFile), key);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the master key comes from the environment when it is set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapeline-key-'));
  const previous = process.env.TAPELINE_MASTER_KEY;
  try {
    process.env.TAPELINE_MASTER_KEY = Buffer.alloc(32, 4).toString('base64');
    const key = resolveMasterKey(path.join(dir, 'x.db'));
    assert.deepEqual(key, Buffer.alloc(32, 4));
    assert.equal(fs.existsSync(path.join(dir, 'x.db.master.key')), false);
  } finally {
    if (previous === undefined) delete process.env.TAPELINE_MASTER_KEY;
    else process.env.TAPELINE_MASTER_KEY = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('safeEqualHex compares without leaking length differences', () => {
  assert.equal(safeEqualHex('aabb', 'aabb'), true);
  assert.equal(safeEqualHex('aabb', 'aabc'), false);
  assert.equal(safeEqualHex('aabb', 'aa'), false);
  assert.equal(safeEqualHex('aabb', 'zzzz'), false);
  assert.equal(safeEqualHex('', ''), false);
  assert.equal(safeEqualHex(null, 'aabb'), false);
});

test('hmacHex is stable and differs per secret', () => {
  assert.equal(hmacHex('one', 'body'), hmacHex('one', 'body'));
  assert.notEqual(hmacHex('one', 'body'), hmacHex('two', 'body'));
  assert.equal(hmacHex('one', 'body').length, 64);
});

test('a signed body verifies against its own secret', () => {
  const secret = generateSecret();
  const body = JSON.stringify({ event: 'x' });
  const header = signBody(secret, body, 1_700_000_000_000);
  const result = verifySignature(header, secret, body, 300, 1_700_000_000);
  assert.equal(result.ok, true);
});

test('a plain signed body verifies too', () => {
  const secret = generateSecret();
  const body = 'hello';
  const result = verifySignature(signBodyPlain(secret, body), secret, body, 300, 1_700_000_000);
  assert.equal(result.ok, true);
});

test('verification fails for the wrong secret, a changed body and a stale stamp', () => {
  const secret = generateSecret();
  const body = 'hello';
  const stamp = 1_700_000_000;

  assert.equal(verifySignature(signBodyPlain(secret, body), generateSecret(), body, 300, stamp).ok, false);
  assert.equal(verifySignature(signBodyPlain(secret, body), secret, body + '!', 300, stamp).ok, false);
  assert.equal(verifySignature(signBody(secret, body, stamp * 1000), secret, body, 300, stamp + 1000).ok, false);
});
