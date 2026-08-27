/**
 * Raw UDP transport for Node.js (`dgram`). The fastest path to a Tez
 * engine: one syscall per datagram, no framing overhead.
 *
 * Node-only — import from `@tez/sdk/node`.
 */

import { createSocket, type Socket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { MAX_PACKET } from '../wire.js';
import type { TezTransport } from '../transport.js';

export interface UdpTransportOptions {
  host: string;
  port: number;
  /** Optional local bind address/port (default: ephemeral). */
  localAddress?: string;
  localPort?: number;
}

export class UdpTransport implements TezTransport {
  readonly mtu = MAX_PACKET;

  private socket: Socket | null = null;
  private datagramCb: ((data: Uint8Array, byteLength: number) => void) | null = null;
  private closeCb: ((err?: Error) => void) | null = null;
  private closed = false;
  private resolvedHost: string;
  private readonly target: UdpTransportOptions;

  constructor(options: UdpTransportOptions) {
    this.target = options;
    this.resolvedHost = options.host;
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('UdpTransport is closed');
    // Resolve hostnames once up front so send() stays synchronous.
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(this.target.host) && !this.target.host.includes(':')) {
      const res = await lookup(this.target.host, { family: 0 });
      this.resolvedHost = res.address;
    }
    const socket = createSocket(this.resolvedHost.includes(':') ? 'udp6' : 'udp4');
    this.socket = socket;

    socket.on('message', (msg) => {
      this.datagramCb?.(new Uint8Array(msg.buffer, msg.byteOffset, msg.length), msg.length);
    });
    socket.on('error', (err) => {
      this.fail(err);
    });
    socket.on('close', () => {
      if (!this.closed) this.fail();
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      socket.once('error', onError);
      socket.bind(this.target.localPort ?? 0, this.target.localAddress, () => {
        socket.removeListener('error', onError);
        resolve();
      });
    });
  }

  send(data: Uint8Array): void {
    const socket = this.socket;
    if (!socket || this.closed) return;
    // Copy: callers reuse their encode buffer and dgram sends are async.
    socket.send(Buffer.from(data), this.target.port, this.resolvedHost, (err) => {
      if (err) this.fail(err);
    });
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
    this.socket?.close();
    this.socket = null;
  }

  private fail(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.socket?.close();
    this.socket = null;
    this.closeCb?.(err);
  }
}
