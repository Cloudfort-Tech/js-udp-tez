/**
 * Live end-to-end smoke test against a running tez engine.
 *
 *   node scripts/live-smoke.mjs [host] [port]   (default 127.0.0.1:9100)
 *
 * Exercises, with two real clients in one engine room:
 *   handshake, room join, join/leave events, reliable chat relay,
 *   native Custom data relay (sender excluded, sender peer stamped),
 *   movement input + snapshot reception, ping/pong RTT, leave.
 */

import { createTezClient } from '../dist/node.js';

const HOST = process.argv[2] || '127.0.0.1';
const PORT = Number(process.argv[3] || 9100);
const ROOM = `smoke-${Date.now().toString(36)}`;

const results = [];
const fail = (name, detail) => {
  results.push({ name, ok: false, detail });
  console.error(`✗ ${name}: ${detail}`);
};
const pass = (name, detail = '') => {
  results.push({ name, ok: true, detail });
  console.log(`✓ ${name}${detail ? ` — ${detail}` : ''}`);
};

function waitFor(emitter, event, timeoutMs, what, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}`)), timeoutMs);
    const off = emitter.on(event, (data) => {
      if (!predicate(data)) return;
      clearTimeout(timer);
      off();
      resolve(data);
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log(`tez live smoke → ${HOST}:${PORT} room="${ROOM}"\n`);

  const alice = createTezClient({ host: HOST, port: PORT }, { debug: false });
  const bob = createTezClient({ host: HOST, port: PORT }, { debug: false });

  try {
    // ── 1. Handshake ────────────────────────────────────────────────────
    const [a, b] = await Promise.all([alice.connect(), bob.connect()]);
    if (a.tickRate !== 30) throw new Error(`unexpected tick rate ${a.tickRate}`);
    pass('handshake', `peers ${a.peerId},${b.peerId} @ ${a.tickRate}Hz`);

    // ── 2. Room join + Joined event ─────────────────────────────────────
    const bobJoinedAlice = waitFor(alice, 'playerJoined', 3000, "alice to see bob's Joined event", (e) => e.peer === b.peerId);
    await Promise.all([alice.joinRoom(ROOM), bob.joinRoom(ROOM)]);
    pass('joinRoom', `both in engine room`);
    const joined = await bobJoinedAlice;
    if (joined.peer !== b.peerId) throw new Error(`expected peer ${b.peerId}, got ${joined.peer}`);
    pass('joined event', `alice saw peer ${joined.peer} join`);

    // ── 3. Reliable chat relay (sender excluded) ────────────────────────
    const chatPromise = waitFor(alice, 'chat', 3000, 'chat relay');
    let bobGotOwnChat = false;
    bob.on('chat', (e) => {
      if (e.peer === b.peerId) bobGotOwnChat = true;
    });
    bob.sendChat('hello from bob');
    const chat = await chatPromise;
    if (chat.peer !== b.peerId || chat.text !== 'hello from bob') {
      throw new Error(`unexpected chat ${JSON.stringify(chat)}`);
    }
    await sleep(300);
    if (bobGotOwnChat) throw new Error('sender received its own relayed chat');
    pass('chat relay', 'delivered to peer, sender excluded');

    // ── 4. Native Custom data channel (JSON) ────────────────────────────
    const dataPromise = waitFor(alice, 'data', 3000, 'custom data relay');
    bob.sendData(77, { move: [3, 4], note: 'héllo ünïcode ✓' });
    const data = await dataPromise;
    if (data.peer !== b.peerId || data.kind !== 77) {
      throw new Error(`unexpected data header ${JSON.stringify({ peer: data.peer, kind: data.kind })}`);
    }
    if (data.payload?.note !== 'héllo ünïcode ✓' || data.payload?.move?.[1] !== 4) {
      throw new Error(`payload mismatch: ${JSON.stringify(data.payload)}`);
    }
    pass('custom data relay', 'JSON payload intact, sender peer stamped');

    // ── 5. Binary Custom payload ────────────────────────────────────────
    const binPromise = waitFor(alice, 'binaryData', 3000, 'binary relay');
    bob.sendBinaryData(7, Uint8Array.of(0xde, 0xad, 0xbe, 0xef));
    const bin = await binPromise;
    if (Array.from(bin.bytes).join(',') !== '222,173,190,239') {
      throw new Error(`binary mismatch: ${Array.from(bin.bytes)}`);
    }
    pass('binary data relay', `4 bytes intact (kind ${bin.kind})`);

    // ── 6. Movement input + snapshots ───────────────────────────────────
    const spawn = alice.world.get(a.peerId);
    const startPos = spawn ? { ...spawn.position } : null;
    alice.sendInput({ x: 4, y: 0 }, 0);
    await sleep(600); // ~18 ticks
    alice.sendInput({ x: 0, y: 0 }, 0);
    const view = alice.world.get(a.peerId);
    if (!view || !view.hasFullSnapshot) throw new Error('no full snapshot received');
    if (startPos && Math.abs(view.position.x - startPos.x) < 0.5) {
      throw new Error(`position did not integrate (x=${view.position.x}, start=${startPos.x})`);
    }
    // Bob mirrors alice through the same broadcast.
    const bobViewOfAlice = bob.world.get(a.peerId);
    if (!bobViewOfAlice?.hasFullSnapshot) throw new Error('bob never received alice in snapshots');
    pass('snapshots', `alice x: ${startPos?.x?.toFixed(1)} → ${view.position.x.toFixed(2)} (tick ${alice.world.lastTick})`);

    // ── 7. Ping/Pong RTT ────────────────────────────────────────────────
    const pong = waitFor(alice, 'pong', 3000, 'pong');
    alice.sendInput({ x: 0, y: 0 }, 0); // any traffic; ping runs on its timer
    await waitForPing(alice);
    const rtt = alice.rttMs;
    if (!(rtt >= 0)) throw new Error(`bad rtt ${rtt}`);
    pass('ping/pong', `rtt ${rtt.toFixed(2)}ms`);

    // ── 8. Leave + Left event ───────────────────────────────────────────
    const leftPromise = waitFor(bob, 'playerLeft', 3000, 'left event');
    alice.leaveRoom();
    const left = await leftPromise;
    if (left.peer !== a.peerId) throw new Error(`expected ${a.peerId}, got ${left.peer}`);
    pass('leave', `bob saw peer ${left.peer} leave (reason ${left.reason})`);

    console.log('\nALL SMOKE CHECKS PASSED');
  } catch (err) {
    console.error(`\nSMOKE FAILED: ${err.message}`);
    process.exitCode = 1;
  } finally {
    alice.disconnect();
    bob.disconnect();
    await sleep(50);
  }
}

// The client pings every 2s by default; nudge a ping by waiting on pong.
async function waitForPing(client) {
  if (client.rttMs > 0) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no pong within 4s')), 4000);
    client.once('pong', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

main();
