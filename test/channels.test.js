/* =====================================================================
   channels.test.js — creating channels, listing them, rotating secrets.
   ===================================================================== */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, makeChannel, plainSignature, postJson, getJson } from './helpers.js';

test('POST /channels returns the secret once', async () => {
  const app = await startTestServer();
  try {
    const result = await postJson(app.base + '/channels', { name: 'billing' });
    assert.equal(result.status, 201);
    assert.ok(result.body.channel.id.startsWith('ch_'));
    assert.equal(result.body.channel.name, 'billing');
    assert.ok(result.body.secret.startsWith('whsec_'));
  } finally {
    await app.close();
  }
});

test('GET /channels never returns a secret', async () => {
  const app = await startTestServer();
  try {
    const created = await postJson(app.base + '/channels', { name: 'billing' });
    const listed = await getJson(app.base + '/channels');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.channels.length, 1);
    const channel = listed.body.channels[0];
    assert.equal(channel.id, created.body.channel.id);
    assert.equal(channel.secret, undefined);
    assert.equal(channel.eventCount, 0);
    assert.equal(listed.raw.includes(created.body.secret), false);
  } finally {
    await app.close();
  }
});

test('POST /channels needs a name', async () => {
  const app = await startTestServer();
  try {
    const result = await postJson(app.base + '/channels', { notAName: true });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'bad_request');
  } finally {
    await app.close();
  }
});

test('POST /channels rejects a body that is not JSON', async () => {
  const app = await startTestServer();
  try {
    const result = await postJson(app.base + '/channels', 'not json at all');
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'bad_json');
  } finally {
    await app.close();
  }
});

test('a channel can carry a subscriber url and a tolerance', async () => {
  const app = await startTestServer();
  try {
    const result = await postJson(app.base + '/channels', {
      name: 'with-subscriber',
      subscriberUrl: 'https://example.com/hook',
      tolerance: 120
    });
    assert.equal(result.status, 201);
    assert.equal(result.body.channel.subscriberUrl, 'https://example.com/hook');
    assert.equal(result.body.channel.tolerance, 120);
  } finally {
    await app.close();
  }
});

test('the event count on a channel is accurate', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'x' });
    await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });
    const listed = await getJson(app.base + '/channels');
    assert.equal(listed.body.channels[0].eventCount, 1);
  } finally {
    await app.close();
  }
});

test('rotating a secret stops the old one working and starts the new one', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const oldSecret = channel.secret;
    const newSecret = app.store.rotateSecret(channel.id);
    assert.ok(newSecret);
    assert.notEqual(newSecret, oldSecret);

    const payload = JSON.stringify({ event: 'x' });
    const withOld = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(oldSecret, payload)
    });
    assert.equal(withOld.status, 401);

    const withNew = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(newSecret, payload)
    });
    assert.equal(withNew.status, 202);
  } finally {
    await app.close();
  }
});

test('the secret is stored encrypted, never in plain text', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const row = app.store.getChannel(channel.id);
    assert.equal(row.secret.includes(channel.secret), false);
    assert.notEqual(row.secret, channel.secret);
    assert.equal(app.store.revealSecret(channel.id), channel.secret);
  } finally {
    await app.close();
  }
});

test('rotating an unknown channel returns null', async () => {
  const app = await startTestServer();
  try {
    assert.equal(app.store.rotateSecret('ch_nope'), null);
  } finally {
    await app.close();
  }
});
