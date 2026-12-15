/* =====================================================================
   storage.test.js — what gets stored and how it comes back.
   ===================================================================== */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, makeChannel, plainSignature, postJson, getJson } from './helpers.js';

test('an accepted event is stored byte for byte', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'invoice.paid', amount: 12500.5, note: 'a "quoted" value' });
    const sent = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });
    assert.equal(sent.status, 202);

    const fetched = await getJson(app.base + '/events/' + sent.body.id);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.payload, payload);
    assert.equal(fetched.body.channelId, channel.id);
    assert.equal(fetched.body.replayCount, 0);
    assert.equal(fetched.body.signature, plainSignature(channel.secret, payload));
  } finally {
    await app.close();
  }
});

test('the event keeps the request headers', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'x' });
    const sent = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload),
      'x-custom-thing': 'kept'
    });
    const fetched = await getJson(app.base + '/events/' + sent.body.id);
    assert.equal(fetched.body.headers['x-custom-thing'], 'kept');
    assert.equal(fetched.body.headers['x-tapeline-signature'], plainSignature(channel.secret, payload));
  } finally {
    await app.close();
  }
});

test('an unknown event id is a 404', async () => {
  const app = await startTestServer();
  try {
    const result = await getJson(app.base + '/events/ev_nope');
    assert.equal(result.status, 404);
    assert.equal(result.body.error, 'no_such_event');
  } finally {
    await app.close();
  }
});

test('an event can be deleted', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'x' });
    const sent = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });
    const response = await fetch(app.base + '/events/' + sent.body.id, { method: 'DELETE' });
    assert.equal(response.status, 200);
    assert.equal(app.store.countAllEvents(), 0);
    const after = await getJson(app.base + '/events/' + sent.body.id);
    assert.equal(after.status, 404);
  } finally {
    await app.close();
  }
});

test('deleting an unknown event is a 404', async () => {
  const app = await startTestServer();
  try {
    const response = await fetch(app.base + '/events/ev_nope', { method: 'DELETE' });
    assert.equal(response.status, 404);
  } finally {
    await app.close();
  }
});

test('every response carries a request id', async () => {
  const app = await startTestServer();
  try {
    const result = await getJson(app.base + '/health');
    assert.ok(result.response.headers.get('x-tapeline-request-id'));
  } finally {
    await app.close();
  }
});

test('an unknown route is a 404 with a readable message', async () => {
  const app = await startTestServer();
  try {
    const result = await getJson(app.base + '/nothing/here');
    assert.equal(result.status, 404);
    assert.equal(result.body.error, 'not_found');
    assert.ok(result.body.message.length > 5);
  } finally {
    await app.close();
  }
});
