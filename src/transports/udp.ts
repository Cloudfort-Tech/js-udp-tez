/**
 * Raw UDP transport for Node.js (`dgram`). The fastest path to a Tez
 * engine: one syscall per datagram, no framing overhead.
 *
 * Node-only — import from `@cloudfort/tez-sdk/node`.
 */

import { createSocket, type Socket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { MAX_PACKET } from '../wire.js';
import type { TezTransport, TezTransportTarget } from '../transport.js';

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
  private target: UdpTransportOptions;

  constructor(options: UdpTransportOptions) {
    this.target = { ...options };
    this.resolvedHost = options.host;
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('UdpTransport is closed');
    // Resolve hostnames once up front so send() stays synchronous.
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(this.target.host) && !this.target.host.includes(':')) {
      const res = await lookup(this.target.host, { family: 0 });
      this.resolvedHost = res.address;
    } else {
      this.resolvedHost = this.target.host;
    }
    if (this.closed) throw new Error('UdpTransport was closed while connecting');
    const socket = createSocket(this.resolvedHost.includes(':') ? 'udp6' : 'udp4');
    this.socket = socket;

    // All handlers guard on socket identity: after a reopen() (redirect
    // rebind) the stale socket's late close/error events must not tear
    // down the fresh one.
    socket.on('message', (msg) => {
      if (this.socket !== socket) return;
      this.datagramCb?.(new Uint8Array(msg.buffer, msg.byteOffset, msg.length), msg.length);
    });
    socket.on('error', (err) => {
      if (this.socket === socket && !isTransient(err)) this.fail(err);
    });
    socket.on('close', () => {
      if (this.socket === socket && !this.closed) this.fail();
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      socket.once('error', onError);
      socket.bind(this.target.localPort ?? 0, this.target.localAddress, () => {
        // A connected socket makes the kernel drop datagrams from any other
        // source, so a third party cannot inject packets into the session.
        socket.connect(this.target.port, this.resolvedHost, (err?: Error) => {
          socket.removeListener('error', onError);
          if (err) reject(err);
          else resolve();
        });
      });
    }).catch((err) => {
      if (this.socket === socket) this.socket = null;
      closeQuietly(socket);
      throw err;
    });
    if (this.closed || this.socket !== socket) {
      // close()/reopen() ran while we were binding: do not leak the socket.
      closeQuietly(socket);
      throw new Error('UdpTransport was closed while connecting');
    }
  }

  /**
   * Rebind the socket to (by default) the same target: one fresh UDP
   * session, new ephemeral port. Used by `TezClient` for redirect hops
   * and reconnects; implements the optional `TezReopenableTransport`
   * capability.
   */
  async reopen(target?: TezTransportTarget): Promise<void> {
    if (target) this.target = { ...this.target, host: target.host, port: target.port };
    const stale = this.socket;
    this.socket = null;
    this.closed = false;
    if (stale) {
      try {
        stale.close();
      } catch {
        /* already gone */
      }
    }
    await this.connect();
  }

  send(data: Uint8Array): void {
    const socket = this.socket;
    if (!socket || this.closed) return;
    // Copy: callers reuse their encode buffer and dgram sends are async.
    socket.send(Buffer.from(data), (err) => {
      if (err && this.socket === socket && !isTransient(err)) this.fail(err);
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

/**
 * ICMP port-unreachable reports surface on connected sockets while the
 * engine restarts. They are not fatal: the client's silence watchdog decides.
 */
function isTransient(err: Error): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET';
}

function closeQuietly(socket: Socket): void {
  try {
    socket.close();
  } catch {
    /* already closed */
  }
}
