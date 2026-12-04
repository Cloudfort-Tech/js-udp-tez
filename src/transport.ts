/**
 * Transport abstraction — the SDK is transport-agnostic by design, so any
 * game engine, platform or service can plug in whatever carries datagrams:
 * raw UDP (Node), a WebSocket tunnel to a bridge (browser), WebTransport
 * datagrams, in-memory fakes for tests, custom relays for consoles/VR
 * runtimes, etc.
 *
 * Contract:
 * - One frame/datagram per `send()` call, never fragmented or merged.
 * - `onDatagram` delivers complete datagrams only.
 * - `send()` must be synchronous (fire-and-forget) to keep the hot path
 *   allocation- and await-free.
 */

export interface TezTransport {
  /** Open the underlying channel. Rejects when the endpoint is unreachable. */
  connect(): Promise<void>;
  /** Send one datagram. Buffers are not retained by the caller after this. */
  send(data: Uint8Array): void;
  /** Register the datagram receiver (single consumer). */
  onDatagram(cb: (data: Uint8Array, byteLength: number) => void): void;
  /** Register the fatal-close callback (optional error). */
  onClose(cb: (err?: Error) => void): void;
  /** Close the channel; afterwards no callbacks may fire. */
  close(): void;
  /** Largest datagram this transport will carry (protocol cap: 1200). */
  readonly mtu: number;
}

/**
 * Parsed redirect/reconnect target, from a wire `RoomRedirect` addr
 * (`host:port`, IPv6 bracketed form supported).
 */
export interface TezTransportTarget {
  host: string;
  port: number;
  /** The raw `host:port` string as received on the wire. */
  addr: string;
}

/**
 * Optional transport capability: tear the underlying channel down and
 * bring a fresh one up, optionally pointed at a new target. Transports
 * that implement this let `TezClient` follow `RoomRedirect` hops and
 * reconnect without an app-supplied `createTransport` factory
 * (`UdpTransport` retargets, `WebSocketTunnelTransport` re-dials).
 */
export interface TezReopenableTransport extends TezTransport {
  reopen(target?: TezTransportTarget): void | Promise<void>;
}

/** Structural check for the optional `reopen()` capability. */
export function isReopenableTransport(t: TezTransport): t is TezReopenableTransport {
  return typeof (t as Partial<TezReopenableTransport>).reopen === 'function';
}

/** Structural check for the WS-tunnel control channel (`sendControl`). */
export function isControlCapableTransport(t: TezTransport): t is TezTransport & {
  sendControl(json: string): void;
} {
  return typeof (t as { sendControl?: unknown }).sendControl === 'function';
}
