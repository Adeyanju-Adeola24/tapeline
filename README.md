# tapeline

A webhook receiver that verifies signatures, rejects duplicates and lets you
replay what arrived.

Zero dependencies. Node built-ins only — `node:http`, `node:sqlite`,
`node:crypto`, `node:test`.

## Why

Every product eventually needs a webhook inbox, and almost everybody gets
the same three things wrong:

- **no signature check** — anyone who finds the URL can post anything;
- **no idempotency** — the sender retries, you process the payment twice;
- **no replay** — the event arrived, the handler crashed, and the payload is
  gone.

tapeline is the receiver with those three things done properly, plus an
audit trail you can actually read.

## Install and run

```bash
git clone https://github.com/Adeyanju-Adeola24/tapeline.git
cd tapeline
npm test        # 69 tests, no dependencies to install
npm start       # serves on http://127.0.0.1:4000
```

There is no `npm install` step. There are no dependencies to install.

## Quick start

**1. Create a channel.** The secret is returned once and never again.

```bash
curl -X POST http://127.0.0.1:4000/channels \
  -H 'content-type: application/json' \
  -d '{"name":"billing","subscriberUrl":"https://my-app.example/hooks/tapeline"}'
```

```json
{
  "channel": {
    "id": "ch_1a2b3c4d5e6f",
    "name": "billing",
    "subscriberUrl": "https://my-app.example/hooks/tapeline",
    "allowReplayUrl": false,
    "tolerance": 300,
    "createdAt": "2026-12-15T08:00:00.000Z"
  },
  "secret": "whsec_…"
}
```

**2. Send a signed event.**

```bash
BODY='{"event":"invoice.paid","invoiceId":"inv_42"}'
SECRET='whsec_…'

# mac = HMAC-SHA256(secret, body)
MAC=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $2}')

curl -X POST http://127.0.0.1:4000/hooks/ch_1a2b3c4d5e6f \
  -H 'content-type: application/json' \
  -H "x-tapeline-signature: sha256=$MAC" \
  -d "$BODY"
```

```json
{ "id": "ev_9f8e7d6c5b4a", "received": "2026-12-15T08:00:01.000Z", "channel": "ch_1a2b3c4d5e6f" }
```

**3. Read it back, then replay it.**

```bash
curl http://127.0.0.1:4000/events?channel=ch_1a2b3c4d5e6f
curl -X POST http://127.0.0.1:4000/events/ev_9f8e7d6c5b4a/replay
```

## The signature scheme

Two header forms are accepted in `x-tapeline-signature`.

| Form | Signed payload | Use it when |
|---|---|---|
| `sha256=<hex>` | the raw body | you do not care about replay attacks |
| `t=<unix>,v1=<hex>` | `<unix>.<raw body>` | you want a timestamp window (default 300s) |

The timestamped form is the one to use in production: a captured signature
cannot be replayed after the window closes, and the receiver rejects
anything older with a `401` before the body is ever stored.

Signatures are compared in constant time (`crypto.timingSafeEqual`), and the
signature is always computed over the exact bytes that arrived — the body is
read raw first and parsed only after it verifies.

## Idempotency

Send an `Idempotency-Key` header, or put `tapeline_idempotency_key` in the
payload:

```bash
curl -X POST http://127.0.0.1:4000/hooks/ch_1a2b3c4d5e6f \
  -H "x-tapeline-signature: sha256=$MAC" \
  -H 'idempotency-key: invoice-42' \
  -d "$BODY"
```

The first delivery is stored and answered with `202`. Every repeat comes
back with `200`, the **same** event id and an `x-tapeline-duplicate: true`
header — and nothing new is written.

## The API

| Method | Path | What it does |
|---|---|---|
| `POST` | `/hooks/:channel` | Receive an event (signed) |
| `GET` | `/events` | List events — `channel`, `since`, `limit`, `cursor` |
| `GET` | `/events/:id` | One event in full |
| `POST` | `/events/:id/replay` | Replay it to the subscriber |
| `DELETE` | `/events/:id` | Delete one event |
| `GET` | `/channels` | List channels (never any secret) |
| `POST` | `/channels` | Create a channel — the secret is shown once |
| `GET` | `/health` | `{ ok, events, channels, uptime }` |

`GET /events` takes `channel`, `since` (ISO date), `limit` (default 50,
capped at 500) and `cursor` (the id of the last event you saw). The response
carries `nextCursor` so you can page without repeats.

## The CLI

```bash
tapeline serve [--port 4000] [--db ./tapeline.db] [--host 127.0.0.1]
tapeline channels
tapeline events [--channel ch_1a2b3c] [--limit 20]
tapeline inspect ev_9f8e7d6c5b4a
tapeline key ch_1a2b3c
tapeline send --channel ch_1a2b3c --url https://example.com/hook --body '{"event":"ping"}'
```

`tapeline key` rotates a channel's secret and prints the new one. The old
secret stops working immediately — that is how you recover from a leaked
secret without recreating the channel.

`tapeline send` signs an event with the channel's own secret and posts it,
which is how you test a receiver without writing any signing code.

## Security

- Channel secrets are **encrypted at rest** with AES-256-GCM, using a key
  derived with scrypt from the master key. The plaintext is shown once, at
  creation or at rotation, and never written to disk.
- The master key lives outside the database: `TAPELINE_MASTER_KEY`, or a
  `0600` file next to the database file.
- A body over 1 MiB is refused with `413` before it is parsed.
- Every response carries an `x-tapeline-request-id`.
- The server binds to `127.0.0.1` unless you pass `--host`.
- `GET /channels` never returns a secret. Neither does any other route.

## Storage

SQLite through `node:sqlite`, WAL mode, two tables (`channels`, `events`)
created on first run. The CLI and the server share the same database file.

## Tests

```bash
npm test
```

69 tests covering signature verification (valid, wrong, missing, tampered
body, timestamped in and out of window), idempotency (header and payload
key, duplicates, per-channel isolation), storage (byte-for-byte payloads,
headers kept, delete), listing (channel, since, limit, cursor, cap at 500),
channels (secret shown once, never listed, rotation), replay (status
recorded, count bumped, 409 with no subscriber, 403 for an arbitrary URL,
502 for an unreachable subscriber), limits (1 MiB ceiling), health, and the
CLI run as a real child process.

## Licence

MIT.
