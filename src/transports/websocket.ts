/**
 * WebSocket datagram-tunnel transport — the browser path to a Tez engine.
 *
 * Browsers cannot open raw UDP sockets, so a lightweight bridge process
 * (see `TezBridge` in `@cloudfort/tez-sdk/node`) relays one datagram per binary
 * WebSocket frame between the browser and the engine. Each tunnel
 * connection maps to its own engine session (its own ephemeral UDP port).
 *
 * Framing contract with the bridge:
 * - Binary frame = exactly one raw Tez datagram, unmodified.
 * - Text frame = application control channel (JSON), surfaced through
 *   `onControl` — used for lobby/discovery glue that is outside the
 *   engine's protocol.
 *
 * Works in browsers (native WebSocket) and Node 21+ (built-in WebSocket);
 * falls back to the `ws` package elsewhere.
 */

import { MAX_PACKET } from '../wire.js';
import type { TezTransport } from '../transport.js';

type AnyWebSocket = {
  binaryType: string;
  readyState: number;
  send(data: Uint8Array | string): void;
  close(): void;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
};

export interface WebSocketTunnelOptions {
  /** ws:// or wss:// URL of the bridge endpoint. */
  url: string;
  /** Optional subprotocol. */
  protocols?: string[];
}

export class WebSocketTunnelTransport implements TezTransport {
  readonly mtu = MAX_PACKET;

  private ws: AnyWebSocket | null = null;
  private datagramCb: ((data: Uint8Array, byteLength: number) => void) | null = null;
  private controlCb: ((msg: string) => void) | null = null;
  private closeCb: ((err?: Error) => void) | null = null;
  private closed = false;

  constructor(private readonly options: WebSocketTunnelOptions) {}

  async connect(): Promise<void> {
    if (this.closed) throw new Error('WebSocketTunnelTransport is closed');
    const Ctor = await resolveWebSocket();
    const ws = (
      this.options.protocols
        ? new Ctor(this.options.url, this.options.protocols)
        : new Ctor(this.options.url)
    ) as unknown as AnyWebSocket;
    this.ws = ws;
    ws.binaryType = 'arraybuffer';

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('tez tunnel connect timeout')), 10_000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`tez tunnel connection failed: ${this.options.url}`));
      };
    });

    ws.onmessage = (ev) => {
      const data = ev.data;
      if (data instanceof ArrayBuffer) {
        this.datagramCb?.(new Uint8Array(data), data.byteLength);
      } else if (typeof data === 'string') {
        this.controlCb?.(data);
      }
      // Node 'ws' may deliver Buffer for binary frames.
      else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) {
        this.datagramCb?.(new Uint8Array(data.buffer, data.byteOffset, data.length), data.length);
      }
    };
    ws.onclose = () => {
      if (!this.closed) this.fail();
    };
    ws.onerror = () => {
      // onclose follows; avoid double-reporting.
    };
  }

  send(data: Uint8Array): void {
    const ws = this.ws;
    if (!ws || this.closed || ws.readyState !== 1 /* OPEN */) return;
    ws.send(data);
  }

  /**
   * Drop the current socket and re-dial the same tunnel URL: one fresh
   * engine session behind the bridge. Used by `TezClient` to recover
   * after a transport close; a redirect through a bridge is handled via
   * the `sendControl` repoint message instead, so `target` is ignored.
   * Implements the optional `TezReopenableTransport` capability.
   */
  async reopen(): Promise<void> {
    const ws = this.ws;
    this.ws = null;
    this.closed = false;
    if (ws) {
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }
    await this.connect();
  }

  /** Send a control-channel (text) frame to the bridge. */
  sendControl(json: string): void {
    const ws = this.ws;
    if (!ws || this.closed || ws.readyState !== 1) return;
    ws.send(json);
  }

  onDatagram(cb: (data: Uint8Array, byteLength: number) => void): void {
    this.datagramCb = cb;
  }

  /** Register the bridge control-channel receiver (text frames). */
  onControl(cb: (msg: string) => void): void {
    this.controlCb = cb;
  }

  onClose(cb: (err?: Error) => void): void {
    this.closeCb = cb;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ws?.close();
    this.ws = null;
  }

  private fail(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.ws = null;
    this.closeCb?.(err);
  }
}

async function resolveWebSocket(): Promise<new (url: string, protocols?: string[]) => unknown> {
  const g = globalThis as { WebSocket?: new (url: string, protocols?: string[]) => unknown };
  if (g.WebSocket) return g.WebSocket;
  const mod = (await import('ws')) as unknown as { default: new (url: string, protocols?: string[]) => unknown };
  return mod.default;
}
