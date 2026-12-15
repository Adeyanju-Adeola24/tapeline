/* =====================================================================
   app.js — the HTTP surface of tapeline.

   Every route is a plain function over (req, res). The request body is
   read as raw bytes first, because the signature is always computed over
   exactly the bytes that arrived.
   ===================================================================== */
import crypto from 'node:crypto';
import { hmacHex, safeEqualHex } from './crypto.js';

const MAX_BODY = 1024 * 1024; /* 1 MiB */

const SIGNATURE_HEADER = 'x-tapeline-signature';
const IDEMPOTENCY_HEADER = 'idempotency-key';

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'x-tapeline-request-id': res.locals.requestId,
    ...headers
  });
  res.end(text);
}

function sendError(res, status, code, message, headers = {}) {
  sendJson(res, status, { error: code, message }, headers);
}

/**
 * Read the whole request body as a Buffer, refusing anything over the
 * limit. The body is never parsed before the signature is checked.
 *
 * When the limit is passed the remaining bytes are drained rather than
 * destroyed, so the client always gets a real 413 answer instead of a
 * broken socket. A hard ceiling stops a runaway body.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} limit
 */
function readBody(req, limit = MAX_BODY) {
  const ceiling = limit * 8;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    let done = false;

    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
      }
      if (size > ceiling) {
        done = true;
        req.destroy();
        const err = new Error('payload too large');
        err.code = 'BODY_TOO_LARGE';
        reject(err);
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });

    req.on('end', () => {
      if (done) return;
      done = true;
      if (tooLarge) {
        const err = new Error('payload too large');
        err.code = 'BODY_TOO_LARGE';
        reject(err);
        return;
      }
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

/**
 * Pull the idempotency key out of the request: the header first, then a
 * `tapeline_idempotency_key` field in the payload.
 * @param {import('node:http').IncomingMessage} req
 * @param {Buffer} raw
 */
function findIdempotencyKey(req, raw) {
  const header = req.headers[IDEMPOTENCY_HEADER];
  if (typeof header === 'string' && header.trim()) return header.trim();

  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (parsed && typeof parsed === 'object' && typeof parsed.tapeline_idempotency_key === 'string') {
      const key = parsed.tapeline_idempotency_key.trim();
      if (key) return key;
    }
  } catch (err) {
    /* not JSON — no key inside it */
  }
  return null;
}

/**
 * Check a signature header against the channel secret.
 *
 * Two forms are accepted:
 *   sha256=<hex>              HMAC of the raw body
 *   t=<unix>,v1=<hex>         HMAC of "<unix>.<body>", with a timestamp
 *                              that must be inside the channel tolerance
 *
 * @param {string} header the raw header value
 * @param {string} secret the channel secret
 * @param {string} body the raw body
 * @param {number} tolerance seconds
 * @param {number} [now] epoch seconds, for tests
 * @returns {{ok: boolean, reason?: string}}
 */
export function verifySignature(header, secret, body, tolerance, now = Math.floor(Date.now() / 1000)) {
  if (typeof header !== 'string' || !header.trim()) {
    return { ok: false, reason: 'missing signature' };
  }

  const parts = {};
  header.split(',').forEach((piece) => {
    const idx = piece.indexOf('=');
    if (idx === -1) return;
    parts[piece.slice(0, idx).trim()] = piece.slice(idx + 1).trim();
  });

  if (parts.v1 && parts.t !== undefined) {
    const timestamp = Number(parts.t);
    if (!Number.isFinite(timestamp)) return { ok: false, reason: 'bad timestamp' };
    if (Math.abs(now - timestamp) > tolerance) {
      return { ok: false, reason: 'timestamp outside the tolerance window' };
    }
    const expected = hmacHex(secret, parts.t + '.' + body);
    if (!safeEqualHex(expected, parts.v1)) return { ok: false, reason: 'signature mismatch' };
    return { ok: true };
  }

  if (parts.sha256) {
    const expected = hmacHex(secret, body);
    if (!safeEqualHex(expected, parts.sha256)) return { ok: false, reason: 'signature mismatch' };
    return { ok: true };
  }

  return { ok: false, reason: 'unrecognised signature format' };
}

/**
 * Build a timestamped signature for an outbound delivery.
 * @param {string} secret
 * @param {string} body
 * @param {number} [at] epoch seconds
 */
export function signForDelivery(secret, body, at = Math.floor(Date.now() / 1000)) {
  return 't=' + at + ',v1=' + hmacHex(secret, at + '.' + body);
}

/* ------------------------------------------------------------------ *
 * the app
 * ------------------------------------------------------------------ */

/**
 * @param {import('./store.js').Store} store
 * @param {{now?: () => number, fetchImpl?: typeof fetch}} [options]
 */
export function createApp(store, options = {}) {
  const now = options.now || (() => Date.now());
  const fetchImpl = options.fetchImpl || fetch;
  const startedAt = now();

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  return async function handle(req, res) {
    res.locals = res.locals || {};
    res.locals.requestId = crypto.randomBytes(8).toString('hex');

    let url;
    try {
      url = new URL(req.url, 'http://tapeline.local');
    } catch (err) {
      sendError(res, 400, 'bad_request', 'That URL could not be parsed.');
      return;
    }

    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method.toUpperCase();

    try {
      /* ---------------- health ---------------- */
      if (method === 'GET' && path === '/health') {
        sendJson(res, 200, {
          ok: true,
          events: store.countAllEvents(),
          channels: store.listChannels().length,
          uptime: Math.round((now() - startedAt) / 1000)
        });
        return;
      }

      /* ---------------- channels ---------------- */
      if (method === 'GET' && path === '/channels') {
        sendJson(res, 200, {
          channels: store.listChannels().map((row) => store.publicChannel(row))
        });
        return;
      }

      if (method === 'POST' && path === '/channels') {
        const raw = await readBody(req);
        let input = {};
        try {
          input = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        } catch (err) {
          sendError(res, 400, 'bad_json', 'The channel body is not valid JSON.');
          return;
        }
        if (!input || typeof input !== 'object' || !String(input.name || '').trim()) {
          sendError(res, 400, 'bad_request', 'A channel needs a name.');
          return;
        }
        const created = store.createChannel(input);
        sendJson(res, 201, {
          channel: {
            id: created.id,
            name: created.name,
            subscriberUrl: created.subscriberUrl,
            allowReplayUrl: created.allowReplayUrl,
            tolerance: created.tolerance,
            createdAt: created.createdAt
          },
          secret: created.secret
        });
        return;
      }

      /* ---------------- receiving a webhook ---------------- */
      if (method === 'POST' && path.startsWith('/hooks/')) {
        const channelId = decodeURIComponent(path.slice('/hooks/'.length));
        const channel = store.getChannel(channelId);
        if (!channel) {
          sendError(res, 404, 'no_such_channel', 'No channel with that id.');
          return;
        }

        const raw = await readBody(req);
        const bodyText = raw.toString('utf8');
        const secret = store.revealSecret(channel.id);

        const check = verifySignature(
          req.headers[SIGNATURE_HEADER],
          secret,
          bodyText,
          Number(channel.tolerance),
          Math.floor(now() / 1000)
        );
        if (!check.ok) {
          sendError(res, 401, 'bad_signature', 'The signature did not verify: ' + check.reason + '.');
          return;
        }

        const idempotencyKey = findIdempotencyKey(req, raw);
        if (idempotencyKey) {
          const existing = store.findByIdempotencyKey(channel.id, idempotencyKey);
          if (existing) {
            sendJson(
              res,
              200,
              { id: existing.id, received: existing.receivedAt, channel: channel.id },
              { 'x-tapeline-duplicate': 'true' }
            );
            return;
          }
        }

        const headers = {};
        Object.keys(req.headers).forEach((name) => {
          if (name === 'authorization' || name === 'cookie') return;
          headers[name] = req.headers[name];
        });

        const event = store.insertEvent({
          channelId: channel.id,
          headers,
          payload: bodyText,
          signature: String(req.headers[SIGNATURE_HEADER] || ''),
          idempotencyKey,
          receivedAt: new Date(now()).toISOString()
        });

        sendJson(res, 202, {
          id: event.id,
          received: event.receivedAt,
          channel: channel.id
        });
        return;
      }

      /* ---------------- events ---------------- */
      if (method === 'GET' && path === '/events') {
        const events = store.listEvents({
          channel: url.searchParams.get('channel') || undefined,
          since: url.searchParams.get('since') || undefined,
          limit: url.searchParams.get('limit') || undefined,
          cursor: url.searchParams.get('cursor') || undefined
        });
        const nextCursor = events.length ? events[events.length - 1].id : null;
        sendJson(res, 200, { events, nextCursor });
        return;
      }

      const eventMatch = path.match(/^\/events\/([^/]+)(\/replay)?$/);
      if (eventMatch) {
        const eventId = decodeURIComponent(eventMatch[1]);
        const isReplay = Boolean(eventMatch[2]);

        if (method === 'GET' && !isReplay) {
          const event = store.getEvent(eventId);
          if (!event) {
            sendError(res, 404, 'no_such_event', 'No event with that id.');
            return;
          }
          sendJson(res, 200, event);
          return;
        }

        if (method === 'DELETE' && !isReplay) {
          const removed = store.deleteEvent(eventId);
          if (!removed) {
            sendError(res, 404, 'no_such_event', 'No event with that id.');
            return;
          }
          sendJson(res, 200, { deleted: eventId });
          return;
        }

        if (method === 'POST' && isReplay) {
          const event = store.getEvent(eventId);
          if (!event) {
            sendError(res, 404, 'no_such_event', 'No event with that id.');
            return;
          }
          const channel = store.getChannel(event.channelId);
          if (!channel) {
            sendError(res, 404, 'no_such_channel', 'The channel for this event is gone.');
            return;
          }

          const raw = await readBody(req);
          let input = {};
          try {
            input = raw.length ? JSON.parse(raw.toString('utf8')) : {};
          } catch (err) {
            sendError(res, 400, 'bad_json', 'The replay body is not valid JSON.');
            return;
          }

          let target = channel.subscriber_url;
          if (input && input.url) {
            if (!Number(channel.allow_replay_url)) {
              sendError(res, 403, 'replay_url_not_allowed', 'This channel may only replay to its own subscriber.');
              return;
            }
            target = String(input.url);
          }
          if (!target) {
            sendError(res, 409, 'no_subscriber', 'This channel has no subscriber URL, so there is nowhere to replay to.');
            return;
          }

          const secret = store.revealSecret(channel.id);
          const signature = signForDelivery(secret, event.payload, Math.floor(now() / 1000));

          let status = null;
          let failure = null;
          try {
            const response = await fetchImpl(target, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-tapeline-signature': signature,
                'x-tapeline-event-id': event.id,
                'x-tapeline-channel': channel.id
              },
              body: event.payload
            });
            status = response.status;
          } catch (err) {
            failure = String((err && err.message) || err);
          }

          const updated = store.recordReplay(event.id, { status, error: failure });
          sendJson(res, failure ? 502 : 200, {
            replayed: event.id,
            url: target,
            status,
            error: failure,
            replayCount: updated.replayCount
          });
          return;
        }
      }

      sendError(res, 404, 'not_found', 'No route matches that path.');
    } catch (err) {
      if (err && err.code === 'BODY_TOO_LARGE') {
        if (!res.headersSent) {
          sendError(res, 413, 'payload_too_large', 'That body is larger than 1 MiB.');
        }
        return;
      }
      if (!res.headersSent) {
        sendError(res, 500, 'server_error', 'Something went wrong handling that request.');
      } else {
        res.end();
      }
    }
  };
}
