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
