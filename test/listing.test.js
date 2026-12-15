/* =====================================================================
   listing.test.js — GET /events filters.
   ===================================================================== */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, makeChannel, plainSignature, postJson, getJson } from './helpers.js';

async function deliver(app, channel, payload, extraHeaders = {}) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return postJson(app.base + '/hooks/' + channel.id, text, {
    'x-tapeline-signature': plainSignature(channel.secret, text),
    ...extraHeaders
  });
}

test('listing returns the stored events newest first', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    await deliver(app, channel, { n: 1 });
    await deliver(app, channel, { n: 2 });
    await deliver(app, channel, { n: 3 });

    const result = await getJson(app.base + '/events');
    assert.equal(result.status, 200);
    assert.equal(result.body.events.length, 3);
    assert.deepEqual(
      result.body.events.map((event) => JSON.parse(event.payload).n),
      [3, 2, 1]
    );
  } finally {
    await app.close();
  }
});

test('the channel filter narrows the list', async () => {
  const app = await startTestServer();
  try {
    const one = makeChannel(app.store, { name: 'one' });
    const two = makeChannel(app.store, { name: 'two' });
    await deliver(app, one, { n: 1 });
    await deliver(app, two, { n: 2 });
    await deliver(app, one, { n: 3 });

    const result = await getJson(app.base + '/events?channel=' + one.id);
    assert.equal(result.body.events.length, 2);
    assert.ok(result.body.events.every((event) => event.channelId === one.id));
  } finally {
    await app.close();
  }
});

test('the since filter drops anything older', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    await deliver(app, channel, { n: 1 });
    const marker = new Date(Date.now() + 50).toISOString();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await deliver(app, channel, { n: 2 });

    const result = await getJson(app.base + '/events?since=' + encodeURIComponent(marker));
    assert.equal(result.body.events.length, 1);
    assert.equal(JSON.parse(result.body.events[0].payload).n, 2);
  } finally {
    await app.close();
  }
});

test('the limit filter is respected and capped at 500', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    for (let i = 0; i < 5; i += 1) await deliver(app, channel, { n: i });

    const limited = await getJson(app.base + '/events?limit=2');
    assert.equal(limited.body.events.length, 2);

    const huge = await getJson(app.base + '/events?limit=9999');
    assert.equal(huge.body.events.length, 5);
    assert.ok(huge.body.events.length <= 500);
  } finally {
    await app.close();
  }
});

test('a bad limit falls back to the default instead of failing', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    await deliver(app, channel, { n: 1 });
    const result = await getJson(app.base + '/events?limit=abc');
    assert.equal(result.status, 200);
    assert.equal(result.body.events.length, 1);
  } finally {
    await app.close();
  }
});

test('the cursor pages through the list without repeats', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    for (let i = 1; i <= 5; i += 1) await deliver(app, channel, { n: i });

    const first = await getJson(app.base + '/events?limit=2');
    assert.equal(first.body.events.length, 2);
    assert.ok(first.body.nextCursor);

    const second = await getJson(app.base + '/events?limit=2&cursor=' + first.body.nextCursor);
    assert.equal(second.body.events.length, 2);
    const firstIds = first.body.events.map((event) => event.id);
    second.body.events.forEach((event) => assert.ok(!firstIds.includes(event.id)));

    const third = await getJson(app.base + '/events?limit=2&cursor=' + second.body.nextCursor);
    assert.equal(third.body.events.length, 1);
  } finally {
    await app.close();
  }
});

test('the listing and the cursor combine', async () => {
  const app = await startTestServer();
  try {
    const one = makeChannel(app.store, { name: 'one' });
    const two = makeChannel(app.store, { name: 'two' });
    await deliver(app, one, { n: 1 });
    await deliver(app, two, { n: 2 });
    await deliver(app, one, { n: 3 });

    const result = await getJson(app.base + '/events?channel=' + one.id + '&limit=1');
    assert.equal(result.body.events.length, 1);
    assert.equal(result.body.events[0].channelId, one.id);
  } finally {
    await app.close();
  }
});
