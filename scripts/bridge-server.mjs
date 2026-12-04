/**
 * Production TezBridge launcher: exposes the UDP-only realtime engine to
 * TCP clients through a WebSocket tunnel (one binary frame = one raw Tez
 * datagram, path /tez).
 *
 *   TEZ_ENGINE_HOST=127.0.0.1 TEZ_ENGINE_PORT=9000 \
 *   TEZ_BRIDGE_PORT=8130 TEZ_BRIDGE_HOST=127.0.0.1 \
 *   node node_modules/@cloudfort/tez-sdk/scripts/bridge-server.mjs
 *
 * nginx then proxies `location /tez` of tez.cloudfort.ir to this port with
 * WebSocket upgrade headers.
 */

import { TezBridge } from '@cloudfort/tez-sdk/node';

const host = process.env.TEZ_ENGINE_HOST || '127.0.0.1';
const port = Number(process.env.TEZ_ENGINE_PORT || 9000);
const bridgePort = Number(process.env.TEZ_BRIDGE_PORT || 8130);
const bridgeHost = process.env.TEZ_BRIDGE_HOST || '127.0.0.1';

const bridge = new TezBridge({
  host,
  port,
  standalonePort: bridgePort,
  standaloneHost: bridgeHost,
  path: '/tez',
});

await bridge.started();
console.log(`TezBridge listening on ws://${bridgeHost}:${bridgePort}/tez -> engine ${host}:${port} (UDP)`);

process.on('SIGINT', () => {
  console.log('closing bridge...');
  bridge.close().finally(() => process.exit(0));
});
process.on('SIGTERM', () => {
  bridge.close().finally(() => process.exit(0));
});
