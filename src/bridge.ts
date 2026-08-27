/**
 * Tez bridge — exposes a Tez UDP engine to WebSocket clients (browsers).
 *
 * The bridge is a *dumb, fast tunnel*: each WebSocket connection gets its
 * own ephemeral UDP socket to the engine, and binary frames are relayed
 * 1:1 as raw datagrams. The bridge never decodes the protocol — clients
 * speak Tez end-to-end, so every SDK feature works through it unchanged.
 *
 * Text frames form an out-of-band control channel (JSON) for application
 * glue that lives outside the engine's protocol (room discovery, lobby
 * metadata, matchmaking registries...).
 *
 * Node-only — import from `@tez/sdk/node`. Requires the optional `ws`
 * peer dependency.
 */

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { UdpTransport } from './transports/udp.js';

export interface TezBridgeOptions {
  /** Tez engine host. */
  host: string;
  /** Tez engine UDP port. */
  port: number;
  /**
   * Attach to an existing HTTP server: the bridge intercepts upgrades for
   * this path (default `/tez`). Mutually exclusive with `standalonePort`.
   */
  server?: { on(event: string, listener: (...args: any[]) => void): unknown };
  path?: string;
  /** Or run a standalone WebSocket server on this TCP port. */
  standalonePort?: number;
  /** Bind address for the standalone server. */
  standaloneHost?: string;
  /** Maximum datagram bytes accepted per frame (protocol cap: 1400). */
  maxDatagramBytes?: number;
}

export interface BridgeClient {
  /** Send a control-channel (text/JSON) message to this client. */
  sendControl(msg: unknown): void;
  /** Close the tunnel. */
  close(): void;
  /** Opaque per-connection handle. */
  readonly raw: unknown;
}

export class TezBridge {
  private wss: any = null;
  private clients = new Set<BridgeClient>();
  private controlCb: ((client: BridgeClient, msg: unknown) => void) | null = null;
  private closeCb: ((client: BridgeClient) => void) | null = null;
  private readonly opts: TezBridgeOptions;
  private readonly maxDatagram: number;
  private ready: Promise<void> | null = null;

  constructor(options: TezBridgeOptions) {
    this.opts = options;
    this.maxDatagram = options.maxDatagramBytes ?? 1400;
    this.ready = this.init();
  }

  private async init(): Promise<void> {
    const { WebSocketServer } = (await import('ws')) as any;
    if (this.opts.server) {
      const path = this.opts.path ?? '/tez';
      this.wss = new WebSocketServer({ noServer: true });
      this.opts.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname !== path) return; // let other handlers take it
        this.wss.handleUpgrade(req, socket, head, (ws: any) => {
          this.wss.emit('connection', ws, req);
        });
      });
    } else if (this.opts.standalonePort !== undefined) {
      this.wss = new WebSocketServer({
        port: this.opts.standalonePort,
        host: this.opts.standaloneHost ?? '0.0.0.0',
      });
    } else {
      throw new Error('TezBridge requires either `server` (attach) or `standalonePort`');
    }

    this.wss.on('connection', (ws: any) => {
      void this.attach(ws);
    });
  }

  private async attach(ws: any): Promise<void> {
    const udp = new UdpTransport({ host: this.opts.host, port: this.opts.port });
    let closed = false;
    const teardown = () => {
      if (closed) return;
      closed = true;
      this.clients.delete(client);
      udp.close();
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      this.closeCb?.(client);
    };

    const client: BridgeClient = {
      raw: ws,
      sendControl: (msg: unknown) => {
        if (closed || ws.readyState !== 1) return;
        ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
      },
      close: teardown,
    };

    try {
      await udp.connect();
    } catch {
      teardown();
      return;
    }
    this.clients.add(client);

    udp.onDatagram((data, len) => {
      if (closed || ws.readyState !== 1) return;
      // ws copies during framing; the UDP buffer is reused by the socket.
      ws.send(data.subarray(0, len));
    });
    udp.onClose(() => teardown());

    ws.on('message', (payload: any, isBinary: boolean) => {
      if (closed) return;
      if (isBinary) {
        const bytes = new Uint8Array(
          payload.buffer ?? payload,
          payload.byteOffset ?? 0,
          payload.length ?? payload.byteLength,
        );
        if (bytes.length === 0 || bytes.length > this.maxDatagram) return;
        udp.send(bytes);
      } else {
        const text = payload.toString();
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return;
        }
        this.controlCb?.(client, parsed);
      }
    });
    ws.on('close', teardown);
    ws.on('error', teardown);
  }

  /** Wait until the WebSocket server is listening (standalone mode). */
  async started(): Promise<void> {
    await this.ready;
  }

  /** Register the control-channel handler (text frames from clients). */
  onControl(cb: (client: BridgeClient, msg: unknown) => void): void {
    this.controlCb = cb;
  }

  /** Register a teardown callback, fired once per tunnel close. */
  onClientClose(cb: (client: BridgeClient) => void): void {
    this.closeCb = cb;
  }

  /** Broadcast a control message to every connected client. */
  broadcastControl(msg: unknown): void {
    for (const c of this.clients) c.sendControl(msg);
  }

  /** Send a control message to every client except `except`. */
  broadcastControlExcept(msg: unknown, except: BridgeClient): void {
    for (const c of this.clients) if (c !== except) c.sendControl(msg);
  }

  get clientCount(): number {
    return this.clients.size;
  }

  async close(): Promise<void> {
    await this.ready;
    for (const c of [...this.clients]) c.close();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
