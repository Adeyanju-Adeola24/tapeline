/* =====================================================================
   helpers.js — shared test scaffolding.

   Every test gets its own SQLite file in a temp directory and its own
   server on an ephemeral port.
   ===================================================================== */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.js';
import { hmacHex } from '../src/crypto.js';

let counter = 0;

/** A fresh temp directory for one test. */
export function tempDir() {
  counter += 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapeline-test-' + counter + '-'));
  return dir;
}

/** Remove a temp directory. */
export function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Start a server on a random port with its own database.
 * @param {{now?: () => number, fetchImpl?: typeof fetch}} [options]
 */
export async function startTestServer(options = {}) {
  const dir = tempDir();
  const dbFile = path.join(dir, 'test.db');
  const masterKey = Buffer.alloc(32, 7);
  const { server, store } = createServer({ dbFile, masterKey, ...options });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  return {
    dir,
    dbFile,
    store,
    base,
    server,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      store.close();
      cleanup(dir);
    }
  };
}

/**
 * Create a channel through the store and return it with its secret.
 * @param {import('../src/store.js').Store} store
 */
export function makeChannel(store, input = {}) {
  return store.createChannel({
    name: input.name || 'test-channel',
    subscriberUrl: input.subscriberUrl,
    tolerance: input.tolerance,
    allowReplayUrl: input.allowReplayUrl
  });
}

/** A plain signature header value. */
export function plainSignature(secret, body) {
  return 'sha256=' + hmacHex(secret, body);
}

/** A timestamped signature header value. */
export function stampedSignature(secret, body, seconds) {
  return 't=' + seconds + ',v1=' + hmacHex(secret, seconds + '.' + body);
}

/** POST a JSON payload to a URL and return the response plus its body. */
export async function postJson(url, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: text
  });
  let parsed = null;
  const raw = await response.text();
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    parsed = raw;
  }
  return { response, body: parsed, raw, status: response.status };
}

/** GET a URL and return the response plus its parsed body. */
export async function getJson(url) {
  const response = await fetch(url);
  const raw = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    parsed = raw;
  }
  return { response, body: parsed, raw, status: response.status };
}
