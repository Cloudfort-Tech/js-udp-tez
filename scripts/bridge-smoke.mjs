/**
 * Live tunnel smoke: exercises the exact browser path the game uses —
 * WebSocketTunnelTransport -> TezBridge (WS) -> engine (UDP).
 *
 *   node scripts/bridge-smoke.mjs [engineHost] [enginePort] [bridgePort]
 */

import http from 'node:http';
import { TezBridge, WebSocketTunnelTransport } from '../dist/node.js';
import { TezClient } from '../dist/index.js';

const ENGINE_HOST = process.argv[2] || '127.0.0.1';
const ENGINE_PORT = Number(process.argv[3] || 9100);
const BRIDGE_PORT = Number(process.argv[4] || 8811);
const ROOM = `tunnel-${Date.now().toString(36)}`;

const pass = (n, d = '') => console.log(`✓ ${n}${d ? ` — ${d}` : ''}`);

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
  console.log(`tunnel smoke → bridge :${BRIDGE_PORT} → engine ${ENGINE_HOST}:${ENGINE_PORT}\n`);

  // Bridge attached to a bare HTTP server (as in the game's server.js).
  const httpServer = http.createServer((_req, res) => res.end('ok'));
  await new Promise((r) => httpServer.listen(BRIDGE_PORT, '127.0.0.1', r));
  const bridge = new TezBridge({
    host: ENGINE_HOST,
    port: ENGINE_PORT,
    server: httpServer,
    path: '/tez',
  });
  await bridge.started();

  // Control-channel round trip (lobby glue path).
  let controlSeen = null;
  bridge.onControl((client, msg) => {
    controlSeen = msg;
    client.sendControl({ t: 'echo', got: msg });
  });

  const url = `ws://127.0.0.1:${BRIDGE_PORT}/tez`;
  const mkClient = () => new TezClient({}, new WebSocketTunnelTransport({ url }));
  const alice = mkClient();
  const bob = mkClient();

  try {
    const [a, b] = await Promise.all([alice.connect(), bob.connect()]);
    pass('tunnel handshake', `peers ${a.peerId},${b.peerId} via WS tunnel`);
    if (bridge.clientCount !== 2) throw new Error(`bridge clients ${bridge.clientCount}`);

    // Control channel.
    const echoPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('control echo timeout')), 3000);
      alice['transport'].onControl((text) => {
        clearTimeout(timer);
        resolve(JSON.parse(text));
      });
    });
    alice['transport'].sendControl(JSON.stringify({ t: 'ping-control' }));
    const echo = await echoPromise;
    if (echo.t !== 'echo' || controlSeen?.t !== 'ping-control') throw new Error('control channel broken');
    pass('control channel', 'JSON text frames round-trip');

    // Join + relay through the tunnel.
    await Promise.all([alice.joinRoom(ROOM), bob.joinRoom(ROOM)]);
    pass('tunnel joinRoom', `room "${ROOM}"`);

    const dataPromise = waitFor(alice, 'data', 3000, 'data over tunnel', (e) => e.peer === b.peerId);
    bob.sendData(9, { via: 'tunnel', ok: true });
    const data = await dataPromise;
    if (data.payload?.via !== 'tunnel') throw new Error('payload mismatch');
    pass('custom relay over tunnel', `kind ${data.kind} from peer ${data.peer}`);

    const chatPromise = waitFor(alice, 'chat', 3000, 'chat over tunnel', (e) => e.peer === b.peerId);
    bob.sendChat('tunnel chat');
    const chat = await chatPromise;
    if (chat.text !== 'tunnel chat') throw new Error('chat mismatch');
    pass('chat over tunnel');

    // Snapshots flow through the tunnel too.
    alice.sendInput({ x: 2, y: 0 }, 0);
    await sleep(500);
    alice.sendInput({ x: 0, y: 0 }, 0);
    const view = alice.world.get(a.peerId);
    if (!view?.hasFullSnapshot) throw new Error('no snapshots over tunnel');
    pass('snapshots over tunnel', `tick ${alice.world.lastTick}, x=${view.position.x.toFixed(2)}`);

    alice.leaveRoom();
    bob.leaveRoom();
    console.log('\nALL TUNNEL CHECKS PASSED');
  } catch (err) {
    console.error(`\nTUNNEL SMOKE FAILED: ${err.message}`);
    process.exitCode = 1;
  } finally {
    alice.disconnect();
    bob.disconnect();
    await sleep(100);
    await bridge.close();
    httpServer.close();
  }
}

main();
