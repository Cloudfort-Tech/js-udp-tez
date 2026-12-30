/**
 * @cloudfort/tez-sdk/node — Node.js entry point.
 *
 * Re-exports the full browser-safe surface plus Node-only extras:
 * - `UdpTransport`: raw dgram transport, the fastest path to the engine.
 * - `TezBridge`: WebSocket↔UDP tunnel server exposing the engine to
 *   browsers.
 * - `createTezClient`: one-call convenience over UDP or a WS tunnel
 *   (`config.protocol`).
 */

export * from './index.js';
export { UdpTransport, type UdpTransportOptions } from './transports/udp.js';
export {
  TezBridge,
  applyRepoint,
  isRepointMessage,
  type TezBridgeOptions,
  type BridgeClient,
  type TunnelUdp,
} from './bridge.js';

import { TezClient, type TezClientConfig } from './client.js';
import { UdpTransport, type UdpTransportOptions } from './transports/udp.js';
import { WebSocketTunnelTransport } from './transports/websocket.js';

/**
 * Convenience factory: a TezClient over the protocol picked in
 * `config.protocol` — raw UDP (default, fastest) or a WebSocket tunnel
 * through a `TezBridge` (`'ws'`, TCP; use `config.bridgeUrl` to point at
 * e.g. `wss://tez.cloudfort.ir/tez`).
 *
 * ```ts
 * import { createTezClient } from '@cloudfort/tez-sdk/node';
 *
 * const udp = createTezClient({ host: 'tez.cloudfort.ir', port: 9000 }, { room: 'arena' });
 * const tcp = createTezClient(
 *   { host: 'tez.cloudfort.ir', port: 9000 },
 *   { room: 'arena', protocol: 'ws', bridgeUrl: 'wss://tez.cloudfort.ir/tez' },
 * );
 * const { peerId } = await tcp.connect();
 * ```
 */
export function createTezClient(
  target: UdpTransportOptions,
  config: TezClientConfig = {},
): TezClient {
  if (config.protocol === 'ws') {
    const url = config.bridgeUrl ?? `ws://${target.host}:${target.port}/tez`;
    return new TezClient(config, new WebSocketTunnelTransport({ url }));
  }
  return new TezClient(config, new UdpTransport(target));
}
