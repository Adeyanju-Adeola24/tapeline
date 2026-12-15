/* =====================================================================
   store.js — the SQLite storage layer.

   Two tables:
     channels  — id, name, subscriber url, tolerance, and the encrypted
                 secret plus its scrypt salt for outbound signing.
     events    — every accepted webhook: channel, headers, payload,
                 signature, idempotency key and delivery time.

   The plaintext secret is never written here. It is shown once at
   creation and can be rotated, but it cannot be read back out.
   ===================================================================== */
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { encryptSecret, decryptSecret, generateSecret } from './crypto.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS channels (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  secret        TEXT NOT NULL,
  secret_salt   TEXT NOT NULL,
  secret_hash   TEXT NOT NULL,
  subscriber_url TEXT,
  allow_replay_url INTEGER NOT NULL DEFAULT 0,
  tolerance     INTEGER NOT NULL DEFAULT 300,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id              TEXT PRIMARY KEY,
  channel_id      TEXT NOT NULL,
  headers         TEXT NOT NULL,
  payload         TEXT NOT NULL,
  signature       TEXT NOT NULL,
  idempotency_key TEXT,
  received_at     TEXT NOT NULL,
  replay_count    INTEGER NOT NULL DEFAULT 0,
  last_replay_at  TEXT,
  last_replay_status INTEGER,
  last_replay_error TEXT
);

CREATE INDEX IF NOT EXISTS events_channel_received ON events (channel_id, received_at);
CREATE UNIQUE INDEX IF NOT EXISTS events_idempotency ON events (channel_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
`;

export class Store {
  /**
   * @param {string} file path of the SQLite file
   * @param {Buffer} masterKey used to encrypt channel secrets
   */
  constructor(file, masterKey) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.masterKey = masterKey;
  }

  close() {
    try {
      this.db.close();
    } catch (err) {
      /* already closed */
    }
  }

  /* -------------------- channels -------------------- */

  /**
   * Create a channel. The plaintext secret is returned once and never
   * stored in plain text.
   * @param {{name: string, subscriberUrl?: string, tolerance?: number, allowReplayUrl?: boolean}} input
   */
  createChannel(input) {
    const id = 'ch_' + crypto.randomBytes(6).toString('hex');
    const secret = generateSecret();
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(secret, salt, 32).toString('hex');
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO channels (id, name, secret, secret_salt, secret_hash, subscriber_url, allow_replay_url, tolerance, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        String(input.name || 'channel'),
        encryptSecret(secret, this.masterKey),
        salt,
        hash,
        input.subscriberUrl ? String(input.subscriberUrl) : null,
        input.allowReplayUrl ? 1 : 0,
        Number.isFinite(input.tolerance) ? Number(input.tolerance) : 300,
        now
      );

    return {
      id,
      name: String(input.name || 'channel'),
      secret,
      subscriberUrl: input.subscriberUrl ? String(input.subscriberUrl) : null,
      allowReplayUrl: Boolean(input.allowReplayUrl),
      tolerance: Number.isFinite(input.tolerance) ? Number(input.tolerance) : 300,
      createdAt: now
    };
  }

  /** @returns {object|null} the channel row, or null */
  getChannel(id) {
    const row = this.db.prepare('SELECT * FROM channels WHERE id = ?').get(String(id));
    return row || null;
  }

  /** @returns {object[]} every channel, newest first */
  listChannels() {
    return this.db.prepare('SELECT * FROM channels ORDER BY created_at DESC').all();
  }

  /**
   * The plaintext secret for a channel. Kept in memory only for the
   * lifetime of the process and never written down.
   * @param {string} id
   * @returns {string|null}
   */
  revealSecret(id) {
    const row = this.getChannel(id);
    if (!row) return null;
    return decryptSecret(row.secret, this.masterKey);
  }

  /**
   * Rotate a channel secret. The old secret stops working immediately.
   * @param {string} id
   * @returns {string|null} the new plaintext secret
   */
  rotateSecret(id) {
    const row = this.getChannel(id);
    if (!row) return null;
    const secret = generateSecret();
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(secret, salt, 32).toString('hex');
    this.db
      .prepare('UPDATE channels SET secret = ?, secret_salt = ?, secret_hash = ? WHERE id = ?')
      .run(encryptSecret(secret, this.masterKey), salt, hash, String(id));
    return secret;
  }

  /** Number of events on a channel. @param {string} id */
  countEvents(id) {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM events WHERE channel_id = ?')
      .get(String(id));
    return row ? Number(row.n) : 0;
  }

  /* -------------------- events -------------------- */

  /**
   * Store an event.
   * @param {{channelId: string, headers: object, payload: string, signature: string, idempotencyKey?: string|null, receivedAt?: string}} event
   */
  insertEvent(event) {
    const id = 'ev_' + crypto.randomBytes(8).toString('hex');
    const receivedAt = event.receivedAt || new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO events (id, channel_id, headers, payload, signature, idempotency_key, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        event.channelId,
        JSON.stringify(event.headers || {}),
        String(event.payload === undefined ? '' : event.payload),
        String(event.signature || ''),
        event.idempotencyKey ? String(event.idempotencyKey) : null,
        receivedAt
      );
    return this.getEvent(id);
  }

  /** @param {string} id */
  getEvent(id) {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(String(id));
    return row ? this.hydrateEvent(row) : null;
  }

  /**
   * Find an event by its idempotency key on a channel.
   * @param {string} channelId
   * @param {string} key
   */
  findByIdempotencyKey(channelId, key) {
    const row = this.db
      .prepare('SELECT * FROM events WHERE channel_id = ? AND idempotency_key = ?')
      .get(String(channelId), String(key));
    return row ? this.hydrateEvent(row) : null;
  }

  /**
   * List events, newest first, with filters.
   *
   * The cursor is the id of the last event you already saw. Events are
   * ordered by delivery time and then by insertion order, so the cursor
   * always points at a stable place in the list.
   *
   * @param {{channel?: string, since?: string, limit?: number, cursor?: string}} filters
   */
  listEvents(filters = {}) {
    const where = [];
    const params = [];

    if (filters.channel) {
      where.push('channel_id = ?');
      params.push(String(filters.channel));
    }
    if (filters.since) {
      where.push('received_at >= ?');
      params.push(String(filters.since));
    }

    const limit = Math.min(Math.max(Number(filters.limit) || 50, 1), 500);

    if (filters.cursor) {
      const cursor = this.db
        .prepare('SELECT received_at, rowid FROM events WHERE id = ?')
        .get(String(filters.cursor));
      if (cursor) {
        where.push('(received_at < ? OR (received_at = ? AND rowid < ?))');
        params.push(cursor.received_at, cursor.received_at, Number(cursor.rowid));
      }
    }

    const sql =
      'SELECT * FROM events' +
      (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY received_at DESC, rowid DESC LIMIT ?';
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params);
    return rows.map((row) => this.hydrateEvent(row));
  }

  /** @param {string} id */
  deleteEvent(id) {
    const info = this.db.prepare('DELETE FROM events WHERE id = ?').run(String(id));
    return Number(info.changes) > 0;
  }

  /**
   * Record a replay attempt against an event.
   * @param {string} id
   * @param {{status?: number|null, error?: string|null}} outcome
   */
  recordReplay(id, outcome) {
    this.db
      .prepare(
        `UPDATE events
         SET replay_count = replay_count + 1,
             last_replay_at = ?,
             last_replay_status = ?,
             last_replay_error = ?
         WHERE id = ?`
      )
      .run(
        new Date().toISOString(),
        outcome.status === undefined ? null : outcome.status,
        outcome.error === undefined ? null : outcome.error,
        String(id)
      );
    return this.getEvent(id);
  }

  /** Total number of stored events. */
  countAllEvents() {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM events').get();
    return row ? Number(row.n) : 0;
  }

  /** Turn a database row into the shape the API returns. */
  hydrateEvent(row) {
    let headers = {};
    try {
      headers = JSON.parse(row.headers);
    } catch (err) {
      headers = {};
    }
    return {
      id: row.id,
      channelId: row.channel_id,
      headers,
      payload: row.payload,
      signature: row.signature,
      idempotencyKey: row.idempotency_key,
      receivedAt: row.received_at,
      replayCount: Number(row.replay_count || 0),
      lastReplayAt: row.last_replay_at || null,
      lastReplayStatus: row.last_replay_status === null ? null : Number(row.last_replay_status),
      lastReplayError: row.last_replay_error || null
    };
  }

  /** A channel without its secret, safe to return over HTTP. */
  publicChannel(row) {
    return {
      id: row.id,
      name: row.name,
      subscriberUrl: row.subscriber_url || null,
      allowReplayUrl: Boolean(row.allow_replay_url),
      tolerance: Number(row.tolerance),
      createdAt: row.created_at,
      eventCount: this.countEvents(row.id)
    };
  }
}
