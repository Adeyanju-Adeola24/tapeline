/* =====================================================================
   cli.test.js — the command line, run for real.

   Every command is spawned as a child process against a throwaway
   database, so the output is what a user would actually see.
   ===================================================================== */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { plainSignature } from './helpers.js';

const execFileAsync = promisify(execFile);
const CLI = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'bin', 'tapeline.js');

let counter = 0;

function workDir() {
  counter += 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapeline-cli-' + counter + '-'));
  return { dir, db: path.join(dir, 'cli.db') };
}

/** Run the CLI and capture its output. */
async function runCli(args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      env: { ...process.env, TAPELINE_MASTER_KEY: Buffer.alloc(32, 9).toString('base64'), ...(options.env || {}) }
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code === undefined ? 1 : err.code, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('--help prints the usage', async () => {
  const result = await runCli(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /tapeline serve/);
  assert.match(result.stdout, /tapeline channels/);
  assert.match(result.stdout, /tapeline key/);
  assert.match(result.stdout, /tapeline send/);
});

test('an unknown command exits with 2 and prints the usage on stderr', async () => {
  const result = await runCli(['wat']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /Unknown command/);
});

test('channels lists the channels that exist', async () => {
  const { dir, db } = workDir();
  try {
    const created = await runCli(['channels', '--db', db]);
    assert.match(created.stdout, /No channels yet/);

    /* create one through the API by starting the server in-process */
    const { createServer } = await import('../src/server.js');
    const { server, store } = createServer({
      dbFile: db,
      masterKey: Buffer.alloc(32, 9)
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await fetch('http://127.0.0.1:' + port + '/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'billing' })
    });
    await new Promise((resolve) => server.close(resolve));
    store.close();

    const listed = await runCli(['channels', '--db', db]);
    assert.match(listed.stdout, /billing/);
    assert.match(listed.stdout, /ch_/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('events and inspect show what was stored', async () => {
  const { dir, db } = workDir();
  try {
    const { createServer } = await import('../src/server.js');
    const { server, store } = createServer({ dbFile: db, masterKey: Buffer.alloc(32, 9) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = 'http://127.0.0.1:' + port;

    const created = await (
      await fetch(base + '/channels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'billing' })
      })
    ).json();
    const secret = created.secret;

    const payload = JSON.stringify({ event: 'invoice.paid', amount: 500 });
    await fetch(base + '/hooks/' + created.channel.id, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tapeline-signature': plainSignature(secret, payload) },
      body: payload
    });

    await new Promise((resolve) => server.close(resolve));
    store.close();

    const events = await runCli(['events', '--db', db]);
    assert.match(events.stdout, /ev_/);
    assert.match(events.stdout, /created\.channel\.id|ch_/);

    const listed = await runCli(['events', '--db', db]);
    const eventId = listed.stdout.match(/ev_[0-9a-f]+/)[0];

    const inspected = await runCli(['inspect', eventId, '--db', db]);
    assert.equal(inspected.code, 0);
    assert.match(inspected.stdout, /invoice\.paid/);
    assert.match(inspected.stdout, new RegExp(eventId));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspect with no id explains itself and exits 2', async () => {
  const { dir, db } = workDir();
  try {
    const result = await runCli(['inspect', '--db', db]);
    assert.equal(result.code, 2);
    assert.match(result.stdout, /Which event/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('key rotates the secret and prints the new one once', async () => {
  const { dir, db } = workDir();
  try {
    const { createServer } = await import('../src/server.js');
    const { server, store } = createServer({ dbFile: db, masterKey: Buffer.alloc(32, 9) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const created = await (
      await fetch('http://127.0.0.1:' + port + '/channels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'billing' })
      })
    ).json();
    await new Promise((resolve) => server.close(resolve));
    store.close();

    const rotated = await runCli(['key', created.channel.id, '--db', db]);
    assert.equal(rotated.code, 0);
    const match = rotated.stdout.match(/whsec_[A-Za-z0-9_-]+/);
    assert.ok(match, 'the new secret should be printed');
    assert.notEqual(match[0], created.secret);
    assert.match(rotated.stdout, /old secret stops working/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('key on an unknown channel exits 1', async () => {
  const { dir, db } = workDir();
  try {
    const result = await runCli(['key', 'ch_nope', '--db', db]);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /No channel/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('send signs and posts an event to a receiver', async () => {
  const { dir, db } = workDir();
  try {
    const received = [];
    const receiver = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200);
        res.end('ok');
      });
    });
    await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const receiverUrl = 'http://127.0.0.1:' + receiver.address().port + '/hook';

    const { createServer } = await import('../src/server.js');
    const { server, store } = createServer({ dbFile: db, masterKey: Buffer.alloc(32, 9) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const created = await (
      await fetch('http://127.0.0.1:' + port + '/channels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'billing' })
      })
    ).json();
    await new Promise((resolve) => server.close(resolve));
    store.close();

    const sent = await runCli([
      'send',
      '--channel',
      created.channel.id,
      '--url',
      receiverUrl,
      '--body',
      JSON.stringify({ event: 'ping' }),
      '--db',
      db
    ]);
    assert.equal(sent.code, 0);
    assert.match(sent.stdout, /status\s+200/);
    assert.equal(received.length, 1);
    assert.equal(JSON.parse(received[0].body).event, 'ping');
    assert.match(received[0].headers['x-tapeline-signature'], /^t=\d+,v1=[0-9a-f]+$/);

    await new Promise((resolve) => receiver.close(resolve));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('send without a url explains itself and exits 2', async () => {
  const { dir, db } = workDir();
  try {
    const result = await runCli(['send', '--channel', 'ch_x', '--db', db]);
    assert.equal(result.code, 2);
    assert.match(result.stdout, /--channel and --url/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
