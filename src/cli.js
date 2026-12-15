/* =====================================================================
   cli.js — the tapeline command line.

   Usage:
     tapeline serve   [--port 4000] [--db ./tapeline.db] [--host 127.0.0.1]
     tapeline channels
     tapeline events  [--channel <id>] [--limit 20]
     tapeline inspect <eventId>
     tapeline key     <channelId>
     tapeline send    --channel <id> --url <url> [--body '<json>']
   ===================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store.js';
import { resolveMasterKey, hmacHex } from './crypto.js';
import { startServer } from './server.js';

const USAGE = `tapeline — a webhook receiver that verifies signatures, rejects duplicates and lets you replay what arrived.

Usage:
  tapeline serve [--port <n>] [--db <file>] [--host <addr>]
  tapeline channels
  tapeline events [--channel <id>] [--limit <n>]
  tapeline inspect <eventId>
  tapeline key <channelId>
  tapeline send --channel <id> --url <url> [--body '<json>']

Options:
  --db <file>     SQLite database file (default ./tapeline.db)
  --port <n>      Port to listen on (default 4000)
  --host <addr>   Address to bind (default 127.0.0.1)
  --channel <id>  Channel id, e.g. ch_1a2b3c
  --url <url>     Where to send a signed event
  --body <json>   The payload to sign and send (default {"event":"ping"})
  --limit <n>     How many events to show (default 20)
  --help          Show this message
`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      args.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const name = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[name] = true;
      } else {
        args[name] = next;
        i += 1;
      }
      continue;
    }
    args._.push(token);
  }
  return args;
}

function dbPathFrom(args) {
  return path.resolve(String(args.db || process.env.TAPELINE_DB || './tapeline.db'));
}

function openStore(args) {
  const file = dbPathFrom(args);
  const masterKey = resolveMasterKey(file);
  return new Store(file, masterKey);
}

function pad(value, width) {
  const text = String(value === null || value === undefined ? '' : value);
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

function shorten(text, width) {
  const value = String(text === null || text === undefined ? '' : text);
  if (value.length <= width) return value;
  return value.slice(0, Math.max(0, width - 1)) + '…';
}

/* ------------------------------------------------------------------ *
 * commands
 * ------------------------------------------------------------------ */

async function commandServe(args, out) {
  const port = args.port === undefined ? 4000 : Number(args.port);
  const host = String(args.host || '127.0.0.1');
  const running = await startServer({ port, host, dbFile: dbPathFrom(args) });

  out('tapeline listening on ' + running.url);
  out('  database  ' + dbPathFrom(args));
  out('  channels  ' + running.store.listChannels().length);
  out('  events    ' + running.store.countAllEvents());
  out('');
  out('Create a channel:');
  out('  curl -X POST ' + running.url + '/channels \\');
  out("    -H 'content-type: application/json' \\");
  out("    -d '{\"name\":\"my-service\"}'");
  out('');
  out('Press Ctrl+C to stop.');

  const shutdown = () => {
    running.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return new Promise(() => {});
}

function commandChannels(args, out) {
  const store = openStore(args);
  const rows = store.listChannels();
  if (!rows.length) {
    out('No channels yet. Create one with: curl -X POST http://127.0.0.1:4000/channels -d \'{"name":"my-service"}\'');
    store.close();
    return 0;
  }
  out(pad('ID', 16) + pad('NAME', 22) + pad('SUBSCRIBER', 30) + pad('TOL', 6) + 'EVENTS');
  rows.forEach((row) => {
    const channel = store.publicChannel(row);
    out(
      pad(channel.id, 16) +
        pad(shorten(channel.name, 20), 22) +
        pad(shorten(channel.subscriberUrl || '-', 28), 30) +
        pad(channel.tolerance + 's', 6) +
        String(channel.eventCount)
    );
  });
  store.close();
  return 0;
}

function commandEvents(args, out) {
  const store = openStore(args);
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 500);
  const events = store.listEvents({
    channel: args.channel ? String(args.channel) : undefined,
    limit
  });
  if (!events.length) {
    out('No events yet.');
    store.close();
    return 0;
  }
  out(pad('ID', 22) + pad('CHANNEL', 16) + pad('RECEIVED', 26) + pad('REPLAYS', 8) + 'SIZE');
  events.forEach((event) => {
    out(
      pad(event.id, 22) +
        pad(event.channelId, 16) +
        pad(event.receivedAt, 26) +
        pad(String(event.replayCount), 8) +
        String(event.payload.length)
    );
  });
  store.close();
  return 0;
}

function commandInspect(args, out) {
  const store = openStore(args);
  const id = args._[1];
  if (!id) {
    out('Which event? Try: tapeline inspect ev_1234abcd');
    store.close();
    return 2;
  }
  const event = store.getEvent(id);
  if (!event) {
    out('No event with that id.');
    store.close();
    return 1;
  }
  out('id             ' + event.id);
  out('channel        ' + event.channelId);
  out('received       ' + event.receivedAt);
  out('signature      ' + event.signature);
  out('idempotency    ' + (event.idempotencyKey || '-'));
  out('replays        ' + event.replayCount);
  if (event.lastReplayAt) out('last replay     ' + event.lastReplayAt + ' -> ' + event.lastReplayStatus);
  out('');
  out('headers');
  Object.keys(event.headers).forEach((name) => {
    out('  ' + name + ': ' + event.headers[name]);
  });
  out('');
  out('payload');
  out(event.payload);
  store.close();
  return 0;
}

function commandKey(args, out) {
  const store = openStore(args);
  const id = args._[1];
  if (!id) {
    out('Which channel? Try: tapeline key ch_1a2b3c');
    store.close();
    return 2;
  }
  const channel = store.getChannel(id);
  if (!channel) {
    out('No channel with that id.');
    store.close();
    return 1;
  }
  const secret = store.rotateSecret(id);
  out('New secret for ' + id + ':');
  out('');
  out('  ' + secret);
  out('');
  out('The old secret stops working immediately. This is the only time');
  out('the new secret is shown — tapeline stores it encrypted, never in plain text.');
  store.close();
  return 0;
}

async function commandSend(args, out) {
  const channelId = args.channel ? String(args.channel) : '';
  const url = args.url ? String(args.url) : '';
  if (!channelId || !url) {
    out('Both --channel and --url are needed. Try:');
    out("  tapeline send --channel ch_1a2b3c --url https://example.com/hook --body '{\"event\":\"ping\"}'");
    return 2;
  }

  const store = openStore(args);
  const channel = store.getChannel(channelId);
  if (!channel) {
    out('No channel with that id.');
    store.close();
    return 1;
  }

  const body = typeof args.body === 'string' ? args.body : JSON.stringify({ event: 'ping' });
  const secret = store.revealSecret(channelId);
  const seconds = Math.floor(Date.now() / 1000);
  const signature = 't=' + seconds + ',v1=' + hmacHex(secret, seconds + '.' + body);
  store.close();

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tapeline-signature': signature,
        'x-tapeline-channel': channelId
      },
      body
    });
  } catch (err) {
    out('Could not reach ' + url + ': ' + String((err && err.message) || err));
    return 1;
  }

  out('POST ' + url);
  out('  status    ' + response.status);
  out('  signature ' + signature);
  return response.ok ? 0 : 1;
}

function commandHelp(out) {
  out(USAGE);
  return 0;
}

/* ------------------------------------------------------------------ *
 * entry point
 * ------------------------------------------------------------------ */

/**
 * Run the CLI.
 * @param {string[]} argv arguments after the node binary and script
 * @param {{stdout?: (text: string) => void, stderr?: (text: string) => void}} [io]
 * @returns {Promise<number>} the exit code
 */
export async function run(argv, io = {}) {
  const stdout = io.stdout || ((text) => process.stdout.write(text + '\n'));
  const stderr = io.stderr || ((text) => process.stderr.write(text + '\n'));
  const args = parseArgs(argv);
  const command = args._[0];

  if (args.help || !command) return commandHelp(stdout);
  if (command === 'serve') return commandServe(args, stdout);
  if (command === 'channels') return commandChannels(args, stdout);
  if (command === 'events') return commandEvents(args, stdout);
  if (command === 'inspect') return commandInspect(args, stdout);
  if (command === 'key') return commandKey(args, stdout);
  if (command === 'send') return commandSend(args, stdout);

  stderr('Unknown command: ' + command);
  stderr('');
  stderr(USAGE);
  return 2;
}

/* Only run when this file is the entry point. */
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(String((err && err.stack) || err) + '\n');
      process.exitCode = 1;
    });
}
