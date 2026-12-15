/* =====================================================================
   server.js — create and start the HTTP server.
   ===================================================================== */
import http from 'node:http';
import { createApp } from './app.js';
import { Store } from './store.js';
import { resolveMasterKey } from './crypto.js';

/**
 * Build a server without starting it (used by the tests).
 * @param {{dbFile?: string, masterKey?: Buffer, now?: () => number, fetchImpl?: typeof fetch}} [options]
 */
export function createServer(options = {}) {
  const dbFile = options.dbFile || './tapeline.db';
  const masterKey = options.masterKey || resolveMasterKey(dbFile);
  const store = new Store(dbFile, masterKey);
  const app = createApp(store, options);
  const server = http.createServer(app);
  return { server, store, app };
}

/**
 * Start the server and resolve once it is listening.
 * @param {{host?: string, port?: number, dbFile?: string}} [options]
 */
export async function startServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = options.port === undefined ? 4000 : Number(options.port);
  const { server, store } = createServer(options);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const url = 'http://' + (host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host) + ':' + address.port;

  return {
    server,
    store,
    host,
    port: address.port,
    url,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          store.close();
          resolve();
        });
      })
  };
}
