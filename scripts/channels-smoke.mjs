/**
 * Live end-to-end smoke test for the channels layer against a running
 * tez-channels server.
 *
 *   node -e 'const c=require("crypto");const fs=require("fs");const s=c.randomBytes(32).toString("base64");
 *     fs.writeFileSync(process.env.TEMP+"/tez-channels-keys.json",
 *     JSON.stringify([{api_key:"e2e",secret:s,allowed_origins:[]}]));console.log(s)'
 *   target/debug/tez-server.exe --bind 127.0.0.1:9100 --channels-bind 127.0.0.1:8099 \
 *     --channels-keys %TEMP%\tez-channels-keys.json
 *   node scripts/channels-smoke.mjs --url http://127.0.0.1:8099 --key e2e --secret <base64 above>
 *
 * Exercises the paths the protocol actually allows: a local grant server
 * signing TEZ-SUBSCRIBE-V1 authorizations for private/presence channels, and
 * publishing through POST /v1/channels/events with TEZ-PUBLISH-V1. Also checks
 * that a client uplink frame is answered with an attributed refusal the SDK
 * latches, and that a presence roster stays consistent as members leave.
 */

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import WebSocket from 'ws';
import { TezChannelsClient } from '../dist/channels/index.js';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
};
const BASE = arg('url', 'http://127.0.0.1:8099');
const KEY = arg('key', 'e2e');
const SECRET = Buffer.from(arg('secret', ''), 'base64');
if (SECRET.length < 32) throw new Error('--secret must be base64 of 32+ bytes');

const results = [];
const pass = (name, detail = '') => {
  results.push({ name, ok: true });
  console.log(`✓ ${name}${detail ? ` — ${detail}` : ''}`);
};
const fail = (name, detail) => {
  results.push({ name, ok: false });
  console.error(`✗ ${name}: ${detail}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Resolve on the first callback a TezChannel API attaches, at most one. */
function once(attach, what, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}`)), timeoutMs);
    attach((...args) => { clearTimeout(timer); resolve(args); });
  });
}

/** TEZ-SUBSCRIBE-V1 grant, signed by this stand-in application server. */
function grant(channel, socketId, userId, userInfo) {
  const payload = Buffer.from(JSON.stringify({
    v: 1, api_key: KEY, socket_id: socketId, channel, exp: Math.floor(Date.now() / 1000) + 30,
    ...(userId === undefined ? {} : { user_id: userId, user_info: userInfo }),
  })).toString('base64url');
  const signature = createHmac('sha256', SECRET).update(`TEZ-SUBSCRIBE-V1\n${payload}`).digest('base64url');
  return `${payload}.${signature}`;
}

/** POST /v1/channels/events, signing the exact bytes that go on the wire. */
async function publish(channels, event, data, excludeSocketId) {
  const body = JSON.stringify({
    channels, event, data, ...(excludeSocketId ? { exclude_socket_id: excludeSocketId } : {}),
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString('hex');
  const digest = createHash('sha256').update(body).digest('hex');
  const signature = createHmac('sha256', SECRET)
    .update(`TEZ-PUBLISH-V1\nPOST\n/v1/channels/events\n${KEY}\n${timestamp}\n${nonce}\n${digest}`).digest('hex');
  const response = await fetch(`${BASE}/v1/channels/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', 'x-tez-key': KEY,
      'x-tez-timestamp': timestamp, 'x-tez-nonce': nonce, 'x-tez-signature': signature,
    },
    body,
  });
  return { status: response.status, json: await response.json().catch(() => null) };
}

async function main() {
  console.log(`tez channels smoke → ${BASE} key="${KEY}"\n`);

  const authServer = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/broadcasting/auth') { res.writeHead(404).end(); return; }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const { channel_name: channel, socket_id: socketId } = JSON.parse(raw);
      const presence = channel.startsWith('presence-');
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        auth: grant(channel, socketId, presence ? socketId : undefined, presence ? { name: socketId } : undefined),
      }));
    });
  });
  await new Promise((resolve) => authServer.listen(0, '127.0.0.1', resolve));
  const authEndpoint = `http://127.0.0.1:${authServer.address().port}/broadcasting/auth`;

  const errorsSeen = new Map();
  const options = (id) => ({
    url: BASE, apiKey: KEY, WebSocket, authEndpoint,
    onError: (error) => errorsSeen.set(id, [...(errorsSeen.get(id) ?? []), error]),
  });
  const a = new TezChannelsClient(options('A'));
  const b = new TezChannelsClient(options('B'));

  try {
    // ── 1. Public channel, server-side publish ──────────────────────────
    const lobbyA = a.subscribe('chat.lobby');
    const lobbyB = b.subscribe('chat.lobby');
    await Promise.all([once(cb => lobbyA.subscribed(cb), 'A lobby'), once(cb => lobbyB.subscribed(cb), 'B lobby')]);
    pass('public subscribe', `sockets ${a.socketId().slice(0, 8)},${b.socketId().slice(0, 8)}`);

    const gotA = once(cb => lobbyA.listen('chat-message', cb), 'A delivery');
    const gotB = once(cb => lobbyB.listen('chat-message', cb), 'B delivery');
    const published = await publish(['chat.lobby'], 'chat-message', { text: 'Hello!' });
    if (published.status !== 202 || published.json?.accepted !== true) throw new Error(`publish refused: ${JSON.stringify(published)}`);
    const [[dataA, idA], [dataB]] = await Promise.all([gotA, gotB]);
    if (dataA.text !== 'Hello!' || dataB.text !== 'Hello!' || idA !== published.json.event_id) {
      throw new Error(`delivery mismatch ${JSON.stringify({ dataA, dataB, idA })}`);
    }
    pass('signed publish', `chat-message reached both clients, event_id ${idA.slice(0, 8)}`);

    // ── 2. exclude_socket_id spares the sender ──────────────────────────
    const gotB2 = once(cb => lobbyB.listen('chat-message', cb), 'B delivery of to-others');
    let aHits = 0;
    lobbyA.listen('chat-message', () => aHits++);
    await publish(['chat.lobby'], 'chat-message', { text: 'to-others' }, a.socketId());
    await gotB2;
    await sleep(300);
    if (aHits !== 0) throw new Error('sender received its own excluded event');
    pass('exclude_socket_id', 'delivered to B only');

    // ── 3. Client uplink is refused by the server and latched by the SDK ─
    const c = new TezChannelsClient(options('C'));
    const chat = c.subscribe('chat.lobby');
    await once(cb => chat.subscribed(cb), 'C lobby');
    const reported = once(cb => chat.error(cb), 'unsupported report');
    const first = chat.sendEvent('chat-message', { text: 'Hello!' });
    const error = (await reported)[0];
    if (first !== true) throw new Error(`first sendEvent returned ${first}, expected the frame to be written`);
    if (error?.code !== 'unsupported') throw new Error(`expected unsupported, got ${error?.code}`);
    if (error?.channel !== 'chat.lobby') throw new Error(`refusal not attributed to the channel: ${error?.channel}`);
    const repeated = chat.sendEvent('chat-message', { text: 'again' });
    if (repeated !== false) throw new Error(`latched sendEvent returned ${repeated}`);
    pass('client uplink refused', 'invalid_request attributed as unsupported; later calls return false unwritten');
    c.disconnect();

    // ── 4. Presence roster over a signed grant ──────────────────────────
    const roomA = a.presenceChannel('room.1');
    await once(cb => roomA.subscribed(cb), 'A presence');
    let announced = null;
    roomA.joining((member) => { announced ??= member; });
    const roomB = b.presenceChannel('room.1');
    await once(cb => roomB.subscribed(cb), 'B presence');
    const rosterB = (await once(cb => roomB.here(cb), 'B roster'))[0];
    if (rosterB.length !== 2) throw new Error(`expected 2 members in B snapshot, got ${rosterB.length}`);
    pass('presence grant', 'B authorized through the signed endpoint and got a 2-member snapshot');

    // A join is only visible to existing subscribers if the server fans out member_added.
    if (announced === null && roomA.members.size === 1) {
      fail('presence join', `no member_added for B; A roster stale at ${roomA.members.size} of 2`);
    } else pass('presence join', `A was told about ${announced.user_id.slice(0, 8)}`);

    const removed = new Promise((resolve) => roomA.leaving((member) => resolve(['left', member])));
    const broken = new Promise((resolve) => roomA.error((error) => resolve(['error', error])));
    b.leaveChannel('presence-room.1');
    const [kind, detail] = await Promise.race([removed, broken]);
    if (kind === 'error') {
      const recovery = await once(cb => roomA.subscribed(cb), 'A resubscribe', 8000)
        .then(() => `resubscribed at revision ${roomA.revision}, roster ${roomA.members.size}`)
        .catch(() => 'no resubscribe within 8s');
      fail('presence leave', `revision jump reported ${detail.code}; SDK recovery: ${recovery}`);
    }
    else if (roomA.members.size !== 1) fail('presence leave', `roster not pruned: ${roomA.members.size}`);
    else pass('presence leave', `A dropped ${detail.user_id.slice(0, 8)} at revision ${roomA.revision}`);

    // ── 5. A grant bound to another socket is rejected ──────────────────
    const d = new TezChannelsClient({
      ...options('D'),
      authEndpoint: undefined,
      authorizer: ({ channel_name: channel }) => ({ auth: grant(channel, 'some-other-socket') }),
    });
    const denied = await once(cb => d.privateChannel('orders').error(cb), 'D denial');
    if (denied[0]?.code !== 'forbidden') throw new Error(`expected forbidden, got ${JSON.stringify(denied[0])}`);
    pass('grant replay', `rejected with ${denied[0].code}`);
    d.disconnect();
  } catch (err) {
    fail('aborted', err.message);
  } finally {
    a.disconnect(); b.disconnect();
    authServer.close();
    await sleep(50);
  }

  const failed = results.filter(result => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
}

main();
