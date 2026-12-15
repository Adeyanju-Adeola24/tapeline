/* =====================================================================
   limits.test.js — body limits, health and the server basics.
   ===================================================================== */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, makeChannel, plainSignature, postJson, getJson } from './helpers.js';

test('a body over 1 MiB is refused with 413', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ blob: 'x'.repeat(1024 * 1024 + 200) });
    const result = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });
    assert.equal(result.status, 413);
    assert.equal(result.body.error, 'payload_too_large');
    assert.equal(app.store.countAllEvents(), 0);
  } finally {
    await app.close();
  }
});

test('a body just under the limit is accepted', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ blob: 'x'.repeat(1000 * 1000) });
    const result = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });
    assert.equal(result.status, 202);
  } finally {
    await app.close();
  }
});

test('GET /health reports ok and the counts', async () => {
  const app = await startTestServer();
  try {
    const before = await getJson(app.base + '/health');
    assert.equal(before.status, 200);
    assert.equal(before.body.ok, true);
    assert.equal(before.body.events, 0);
    assert.equal(before.body.channels, 0);

    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'x' });
    await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });

    const after = await getJson(app.base + '/health');
    assert.equal(after.body.events, 1);
    assert.equal(after.body.channels, 1);
    assert.ok(typeof after.body.uptime === 'number');
  } finally {
    await app.close();
  }
});

test('the health route needs no signature', async () => {
  const app = await startTestServer();
  try {
    const result = await getJson(app.base + '/health');
    assert.equal(result.status, 200);
  } finally {
    await app.close();
  }
});
