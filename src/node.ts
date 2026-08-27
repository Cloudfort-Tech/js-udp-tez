/**
 * @tez/sdk/node — Node.js entry point.
 *
 * Re-exports the full browser-safe surface plus Node-only extras:
 * - `UdpTransport`: raw dgram transport, the fastest path to the engine.
 * - `TezBridge`: WebSocket↔UDP tunnel server exposing the engine to
 *   browsers.
 * - `createTezClient`: one-call convenience over UDP.
 */

export * from './index.js';
export { UdpTransport, type UdpTransportOptions } from './transports/udp.js';
export { TezBridge, type TezBridgeOptions, type BridgeClient } from './bridge.js';

import { TezClient, type TezClientConfig } from './client.js';
import { UdpTransport, type UdpTransportOptions } from './transports/udp.js';

/**
 * Convenience factory: a TezClient over raw UDP.
 *
 * ```ts
 * import { createTezClient } from '@tez/sdk/node';
 *
 * const client = createTezClient({ host: '127.0.0.1', port: 9210 }, { room: 'arena' });
 * const { peerId } = await client.connect();
 * ```
 */
export function createTezClient(
  target: UdpTransportOptions,
  config: TezClientConfig = {},
): TezClient {
  return new TezClient(config, new UdpTransport(target));
}
