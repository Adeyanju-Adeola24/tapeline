/* =====================================================================
   signature.test.js — signature verification.
   ===================================================================== */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, makeChannel, plainSignature, stampedSignature, postJson } from './helpers.js';

test('a valid plain signature is accepted', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'invoice.paid' });
    const result = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });
    assert.equal(result.status, 202);
    assert.ok(result.body.id);
    assert.equal(result.body.channel, channel.id);
  } finally {
    await app.close();
  }
});

test('a wrong signature is rejected with 401 and nothing is stored', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'invoice.paid' });
    const result = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature('whsec_not_the_secret', payload)
    });
    assert.equal(result.status, 401);
    assert.equal(result.body.error, 'bad_signature');
    assert.equal(app.store.countAllEvents(), 0);
  } finally {
    await app.close();
  }
});

test('a missing signature is rejected with 401', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const result = await postJson(app.base + '/hooks/' + channel.id, { event: 'x' });
    assert.equal(result.status, 401);
    assert.match(result.body.message, /missing signature/i);
    assert.equal(app.store.countAllEvents(), 0);
  } finally {
    await app.close();
  }
});

test('a tampered body is rejected with 401', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const original = JSON.stringify({ event: 'invoice.paid', amount: 100 });
    const signature = plainSignature(channel.secret, original);
    const tampered = JSON.stringify({ event: 'invoice.paid', amount: 1 });
    const result = await postJson(app.base + '/hooks/' + channel.id, tampered, {
      'x-tapeline-signature': signature
    });
    assert.equal(result.status, 401);
    assert.equal(app.store.countAllEvents(), 0);
  } finally {
    await app.close();
  }
});

test('an unrecognised signature format is rejected with 401', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const result = await postJson(app.base + '/hooks/' + channel.id, { event: 'x' }, {
      'x-tapeline-signature': 'garbage'
    });
    assert.equal(result.status, 401);
    assert.match(result.body.message, /unrecognised signature format/i);
  } finally {
    await app.close();
  }
});

test('a timestamped signature inside the window is accepted', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store, { tolerance: 300 });
    const payload = JSON.stringify({ event: 'ping' });
    const seconds = Math.floor(Date.now() / 1000);
    const result = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': stampedSignature(channel.secret, payload, seconds)
    });
    assert.equal(result.status, 202);
  } finally {
    await app.close();
  }
});

test('a timestamped signature outside the window is rejected with 401', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store, { tolerance: 300 });
    const payload = JSON.stringify({ event: 'ping' });
    const seconds = Math.floor(Date.now() / 1000) - 3600;
    const result = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': stampedSignature(channel.secret, payload, seconds)
    });
    assert.equal(result.status, 401);
    assert.match(result.body.message, /tolerance/i);
    assert.equal(app.store.countAllEvents(), 0);
  } finally {
    await app.close();
  }
});

test('a stale timestamp with a fresh-looking mac is still rejected', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store, { tolerance: 60 });
    const payload = JSON.stringify({ event: 'ping' });
    const stale = Math.floor(Date.now() / 1000) - 120;
    const result = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': stampedSignature(channel.secret, payload, stale)
    });
    assert.equal(result.status, 401);
  } finally {
    await app.close();
  }
});

test('a signature made with another channel secret is rejected', async () => {
  const app = await startTestServer();
  try {
    const one = makeChannel(app.store, { name: 'one' });
    const two = makeChannel(app.store, { name: 'two' });
    const payload = JSON.stringify({ event: 'x' });
    const result = await postJson(app.base + '/hooks/' + one.id, payload, {
      'x-tapeline-signature': plainSignature(two.secret, payload)
    });
    assert.equal(result.status, 401);
  } finally {
    await app.close();
  }
});

test('posting to an unknown channel is a 404', async () => {
  const app = await startTestServer();
  try {
    const result = await postJson(app.base + '/hooks/ch_doesnotexist', { event: 'x' }, {
      'x-tapeline-signature': plainSignature('whsec_x', '{}')
    });
    assert.equal(result.status, 404);
    assert.equal(result.body.error, 'no_such_channel');
  } finally {
    await app.close();
  }
});
