/* =====================================================================
   replay.test.js — replaying a stored event to a subscriber.
   ===================================================================== */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startTestServer, makeChannel, plainSignature, postJson } from './helpers.js';

/** Start a tiny subscriber server that records what it receives. */
function startSubscriber(handler) {
  return new Promise((resolve) => {
    const received = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        received.push({ headers: req.headers, body });
        if (handler) return handler(req, res, received);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        received,
        url: 'http://127.0.0.1:' + port + '/hook',
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

test('a replay posts the payload to the subscriber and records the status', async () => {
  const subscriber = await startSubscriber();
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store, { subscriberUrl: subscriber.url });
    const payload = JSON.stringify({ event: 'invoice.paid' });
    const sent = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });

    const replay = await postJson(app.base + '/events/' + sent.body.id + '/replay', {});
    assert.equal(replay.status, 200);
    assert.equal(replay.body.status, 200);
    assert.equal(replay.body.replayCount, 1);

    assert.equal(subscriber.received.length, 1);
    assert.equal(subscriber.received[0].body, payload);
    assert.ok(subscriber.received[0].headers['x-tapeline-signature']);
    assert.equal(subscriber.received[0].headers['x-tapeline-event-id'], sent.body.id);
  } finally {
    await app.close();
    await subscriber.close();
  }
});

test('a replay bumps the replay count and keeps the last result', async () => {
  const subscriber = await startSubscriber();
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store, { subscriberUrl: subscriber.url });
    const payload = JSON.stringify({ event: 'x' });
    const sent = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });

    await postJson(app.base + '/events/' + sent.body.id + '/replay', {});
    const second = await postJson(app.base + '/events/' + sent.body.id + '/replay', {});
    assert.equal(second.body.replayCount, 2);

    const fetched = await (await fetch(app.base + '/events/' + sent.body.id)).json();
    assert.equal(fetched.replayCount, 2);
    assert.equal(fetched.lastReplayStatus, 200);
    assert.ok(fetched.lastReplayAt);
  } finally {
    await app.close();
    await subscriber.close();
  }
});

test('a replay with no subscriber is a 409', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'x' });
    const sent = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });
    const replay = await postJson(app.base + '/events/' + sent.body.id + '/replay', {});
    assert.equal(replay.status, 409);
    assert.equal(replay.body.error, 'no_subscriber');
  } finally {
    await app.close();
  }
});

test('replaying to an arbitrary url is refused unless the channel allows it', async () => {
  const subscriber = await startSubscriber();
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store);
    const payload = JSON.stringify({ event: 'x' });
    const sent = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });
    const refused = await postJson(app.base + '/events/' + sent.body.id + '/replay', { url: subscriber.url });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, 'replay_url_not_allowed');
    assert.equal(subscriber.received.length, 0);
  } finally {
    await app.close();
    await subscriber.close();
  }
});

test('a channel that allows arbitrary urls can replay to one', async () => {
  const subscriber = await startSubscriber();
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store, { allowReplayUrl: true });
    const payload = JSON.stringify({ event: 'x' });
    const sent = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });
    const replay = await postJson(app.base + '/events/' + sent.body.id + '/replay', { url: subscriber.url });
    assert.equal(replay.status, 200);
    assert.equal(subscriber.received.length, 1);
  } finally {
    await app.close();
    await subscriber.close();
  }
});

test('a failing subscriber is recorded as an error', async () => {
  const subscriber = await startSubscriber((req, res) => {
    res.writeHead(500);
    res.end('nope');
  });
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store, { subscriberUrl: subscriber.url });
    const payload = JSON.stringify({ event: 'x' });
    const sent = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });
    const replay = await postJson(app.base + '/events/' + sent.body.id + '/replay', {});
    assert.equal(replay.status, 200);
    assert.equal(replay.body.status, 500);
  } finally {
    await app.close();
    await subscriber.close();
  }
});

test('an unreachable subscriber is reported as a 502', async () => {
  const app = await startTestServer();
  try {
    const channel = makeChannel(app.store, { subscriberUrl: 'http://127.0.0.1:1/nothing' });
    const payload = JSON.stringify({ event: 'x' });
    const sent = await postJson(app.base + '/hooks/' + channel.id, payload, {
      'x-tapeline-signature': plainSignature(channel.secret, payload)
    });
    const replay = await postJson(app.base + '/events/' + sent.body.id + '/replay', {});
    assert.equal(replay.status, 502);
    assert.ok(replay.body.error);
  } finally {
    await app.close();
  }
});

test('replaying an unknown event is a 404', async () => {
  const app = await startTestServer();
  try {
    const replay = await postJson(app.base + '/events/ev_nope/replay', {});
    assert.equal(replay.status, 404);
  } finally {
    await app.close();
  }
});
