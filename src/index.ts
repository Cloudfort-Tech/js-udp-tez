/**
 * @cloudfort/tez-sdk — realtime client SDK for the Tez UDP engine.
 *
 * Browser-safe entry point: everything here runs in browsers and in Node.
 * Node-only extras (raw UDP transport, WS↔UDP bridge server) live in
 * `@cloudfort/tez-sdk/node`.
 *
 * The SDK is transport-agnostic and game-agnostic: the engine's
 * authoritative state model is planar pos/vel/facing snapshots, exposed
 * raw through the world mirror and the `snapshot` event, so any game
 * (2D, 3D, VR) or realtime application can layer its own world model
 * on top.
 */

// Protocol constants & bit-exact wire codec.
export {
  MAGIC,
  VERSION,
  HEADER_LEN,
  MAX_PACKET,
  ACK_WINDOW,
  encode,
  decode,
  isAcked,
} from './wire.js';

// Shared types.
export * from './types.js';

// Building blocks (exported for tests, tools and custom transports).
export { AckTracker } from './ack.js';
export { Emitter } from './emitter.js';
export type { TezTransport, TezTransportTarget, TezReopenableTransport } from './transport.js';
export { isReopenableTransport, isControlCapableTransport } from './transport.js';

// The client itself.
export { TezClient, parseTezAddr, type TezClientConfig, type TezClientEvents } from './client.js';

// World state helpers.
export { TezWorldMirror, TezPlayerView, lerpAngle, slerpQuat } from './world.js';
export { TezLocalPredictor } from './predictor.js';

// Structured data channel (envelopes over the reliable chat wire message).
export {
  encodeEnvelope,
  encodeBinaryEnvelope,
  tryDecodeEnvelope,
  bytesToBase64,
  base64ToBytes,
  ENVELOPE_PREFIX,
  type Envelope,
} from './data.js';

// Auth token helpers (HMAC-SHA256, WebCrypto + node:crypto).
export { mintToken, verifyToken, TOKEN_LEN } from './token.js';

// Browser-capable transports.
export {
  WebSocketTunnelTransport,
  type WebSocketTunnelOptions,
} from './transports/websocket.js';
export {
  WebTransportDatagramTransport,
  type WebTransportOptions,
} from './transports/webtransport.js';
