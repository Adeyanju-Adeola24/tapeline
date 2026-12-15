/* =====================================================================
   idempotency.test.js — duplicate deliveries.
   ===================================================================== */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, makeChannel, plainSignature, postJson } from './helpers.js';

test('the same Idempotency-Key twice returns the first event and stores one row', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'invoice.paid' });
    const headers = {
      'x-tapeline-signature': plainSignature(channel.secret, payload),
      'idempotency-key': 'order-42'
    };

    const first = await postJson(app.base + '/hooks/' + channel.id, payload, headers);
    assert.equal(first.status, 202);

    const second = await postJson(app.base + '/hooks/' + channel.id, payload, headers);
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(second.response.headers.get('x-tapeline-duplicate'), 'true');
    assert.equal(app.store.countAllEvents(), 1);
  } finally {
    await app.close();
  }
});

test('an idempotency key inside the payload works too', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'invoice.paid', tapeline_idempotency_key: 'abc-123' });
    const headers = { 'x-tapeline-signature': plainSignature(channel.secret, payload) };

    const first = await postJson(app.base + '/hooks/' + channel.id, payload, headers);
    const second = await postJson(app.base + '/hooks/' + channel.id, payload, headers);
    assert.equal(first.status, 202);
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(app.store.countAllEvents(), 1);
  } finally {
    await app.close();
  }
});

test('the same key on a different channel is a separate event', async () => {
  const app = await startTestServer();
  try {
    const one = makeChannel(app.store, { name: 'one' });
    const two = makeChannel(app.store, { name: 'two' });
    const payload = JSON.stringify({ event: 'x' });

    const a = await postJson(app.base + '/hooks/' + one.id, payload, {
      'x-tapeline-signature': plainSignature(one.secret, payload),
      'idempotency-key': 'shared'
    });
    const b = await postJson(app.base + '/hooks/' + two.id, payload, {
      'x-tapeline-signature': plainSignature(two.secret, payload),
      'idempotency-key': 'shared'
    });
    assert.equal(a.status, 202);
    assert.equal(b.status, 202);
    assert.notEqual(a.body.id, b.body.id);
    assert.equal(app.store.countAllEvents(), 2);
  } finally {
    await app.close();
  }
});

test('a delivery without a key is stored every time', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'ping' });
    const headers = { 'x-tapeline-signature': plainSignature(channel.secret, payload) };
    await postJson(app.base + '/hooks/' + channel.id, payload, headers);
    await postJson(app.base + '/hooks/' + channel.id, payload, headers);
    assert.equal(app.store.countAllEvents(), 2);
  } finally {
    await app.close();
  }
});

test('a duplicate response carries no new event id', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'ping' });
    const headers = {
      'x-tapeline-signature': plainSignature(channel.secret, payload),
      'idempotency-key': 'dup-1'
    };
    const first = await postJson(app.base + '/hooks/' + channel.id, payload, headers);
    const second = await postJson(app.base + '/hooks/' + channel.id, payload, headers);
    assert.equal(second.body.id, first.body.id);
    assert.equal(second.body.received, first.body.received);
  } finally {
    await app.close();
  }
});
