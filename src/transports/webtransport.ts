/**
 * WebTransport datagram transport — for servers that expose the Tez wire
 * protocol over WebTransport (QUIC). The current Tez engine speaks plain
 * UDP/DTLS; use this transport against WebTransport-capable gateways and
 * future engine endpoints. Same datagram-per-message semantics as UDP.
 */

import { MAX_PACKET } from '../wire.js';
import type { TezTransport } from '../transport.js';

export interface WebTransportOptions {
  /** https:// URL of the WebTransport endpoint. */
  url: string;
}

export class WebTransportDatagramTransport implements TezTransport {
  readonly mtu = MAX_PACKET;

  private session: any | null = null;
  private readerLoop: Promise<void> | null = null;
  private datagramCb: ((data: Uint8Array, byteLength: number) => void) | null = null;
  private closeCb: ((err?: Error) => void) | null = null;
  private closed = false;

  constructor(private readonly options: WebTransportOptions) {}

  static supported(): boolean {
    return typeof (globalThis as any).WebTransport === 'function';
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('WebTransportDatagramTransport is closed');
    const WT = (globalThis as any).WebTransport;
    if (typeof WT !== 'function') {
      throw new Error('WebTransport is not supported in this environment');
    }
    const session = new WT(this.options.url);
    this.session = session;
    try {
      await session.ready;
    } catch (e) {
      this.session = null;
      throw new Error(`tez WebTransport handshake failed: ${(e as Error).message}`);
    }
    const datagrams = session.datagrams;
    this.readerLoop = this.readLoop(datagrams);
    // Guard on session identity: after reopen() the stale session's close
    // event must not tear down the fresh one.
    session.closed
      .then(() => {
        if (this.session === session && !this.closed) this.fail();
      })
      .catch(() => {
        if (this.session === session && !this.closed) this.fail(new Error('WebTransport closed with error'));
      });
  }

  private async readLoop(datagrams: any): Promise<void> {
    const reader = datagrams.incoming.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) this.datagramCb?.(value, value.byteLength);
      }
    } catch (e) {
      if (!this.closed) this.fail(e as Error);
    } finally {
      reader.releaseLock?.();
    }
  }

  send(data: Uint8Array): void {
    const session = this.session;
    if (!session || this.closed) return;
    try {
      const writer = session.datagrams.outgoing.getWriter();
      writer.write(data).catch(() => this.fail());
      writer.releaseLock();
    } catch {
      this.fail();
    }
  }

  onDatagram(cb: (data: Uint8Array, byteLength: number) => void): void {
    this.datagramCb = cb;
  }

  onClose(cb: (err?: Error) => void): void {
    this.closeCb = cb;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.session?.close?.();
    this.session = null;
  }

  /**
   * Tear down the session and open a fresh one against the same URL
   * (optional `TezReopenableTransport` capability; `target` is ignored —
   * the endpoint is fixed by the URL).
   */
  async reopen(): Promise<void> {
    const session = this.session;
    this.session = null;
    this.closed = false;
    if (session) {
      try {
        await session.close?.();
      } catch {
        /* already closed */
      }
    }
    await this.connect();
  }

  private fail(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.session?.close?.();
    this.session = null;
    this.closeCb?.(err);
  }
}
