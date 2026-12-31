/**
 * Tez bridge — exposes a Tez UDP engine to WebSocket clients (browsers).
 *
 * The bridge is a *dumb, fast tunnel*: each WebSocket connection gets its
 * own ephemeral UDP socket to the engine, and binary frames are relayed
 * 1:1 as raw datagrams. The bridge never alters the protocol — clients
 * speak Tez end-to-end, so every SDK feature works through it unchanged.
 * The single exception is redirect awareness: when a `TezClient` follows
 * a `RoomRedirect`, it sends a text control frame
 * `{"type":"tez:repoint","addr":"host:port"}` on its tunnel and the
 * bridge re-binds that connection's UDP leg to the new node, so browser
 * clients hop between clustered engines transparently. Clients are not
 * trusted to pick targets: a repoint is honored only for an address the
 * engine itself announced to that connection in a `RoomRedirect`, or one
 * listed in `allowedTargets`. Anything else would turn the bridge into an
 * open UDP relay. Set
 * `redirectAware: false` to disable (the frame then reaches the
 * application control handler untouched).
 *
 * Text frames form an out-of-band control channel (JSON) for application
 * glue that lives outside the engine's protocol (room discovery, lobby
 * metadata, matchmaking registries...).
 *
 * Node-only — import from `@cloudfort/tez-sdk/node`. Requires the optional `ws`
 * peer dependency.
 */

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { parseTezAddr } from './client.js';
import type { TezTransport, TezTransportTarget } from './transport.js';
import { UdpTransport } from './transports/udp.js';
import { decode, HEADER_LEN } from './wire.js';

const T_ROOM_REDIRECT = 14;
/** WebSocket frame cap; control frames and datagrams are both far smaller. */
const MAX_WS_PAYLOAD = 64 * 1024;
/** Frames kept while a connection's UDP socket is still opening. */
const MAX_EARLY_FRAMES = 32;
/** Redirect targets remembered per connection. */
const MAX_ANNOUNCED = 16;

/** The per-connection UDP leg, with the optional retarget capability. */
export type TunnelUdp = TezTransport & {
  reopen?: (target?: TezTransportTarget) => void | Promise<void>;
};

/** Recognize the SDK's tunnel repoint control message. */
export function isRepointMessage(parsed: unknown): parsed is { type: 'tez:repoint'; addr: string } {
  return (
    !!parsed &&
    typeof parsed === 'object' &&
    (parsed as { type?: unknown }).type === 'tez:repoint' &&
    typeof (parsed as { addr?: unknown }).addr === 'string'
  );
}

/**
 * Re-bind a tunnel's UDP leg to a redirect `host:port` target and answer
 * on the control channel with `{type:'tez:repoint', addr, ok, error?}`.
 * `isAllowed` vets the parsed target; a refusal answers `forbidden`.
 * Exported for tests; used by `TezBridge.attach` per connection.
 */
export async function applyRepoint(
  udp: TunnelUdp,
  addr: string,
  reply: (msg: unknown) => void,
  isAllowed: (target: TezTransportTarget) => boolean = () => true,
): Promise<boolean> {
  const target = parseTezAddr(addr);
  if (!target) {
    reply({ type: 'tez:repoint', addr, ok: false, error: 'bad_addr' });
    return false;
  }
  if (!isAllowed(target)) {
    reply({ type: 'tez:repoint', addr, ok: false, error: 'forbidden' });
    return false;
  }
  if (typeof udp.reopen !== 'function') {
    reply({ type: 'tez:repoint', addr, ok: false, error: 'unsupported' });
    return false;
  }
  try {
    await udp.reopen(target);
    reply({ type: 'tez:repoint', addr: target.addr, ok: true });
    return true;
  } catch (e) {
    reply({
      type: 'tez:repoint',
      addr,
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}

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
  /**
   * Handle `{"type":"tez:repoint","addr":…}` control frames by re-binding
   * the connection's UDP leg to the redirect target (default true).
   */
  redirectAware?: boolean;
  /**
   * Extra repoint targets, as `host:port` strings or a predicate. Usually
   * unnecessary: addresses the engine announces in a `RoomRedirect` are
   * accepted automatically for the connection that received them.
   */
  allowedTargets?: Iterable<string> | ((target: TezTransportTarget) => boolean);
  /**
   * Test seam: override the per-connection UDP transport factory.
   */
  createUdp?: (target: { host: string; port: number }) => TunnelUdp;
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
  private readonly redirectAware: boolean;
  private readonly isListedTarget: (target: TezTransportTarget) => boolean;
  private ready: Promise<void> | null = null;

  constructor(options: TezBridgeOptions) {
    this.opts = options;
    this.maxDatagram = options.maxDatagramBytes ?? 1400;
    this.redirectAware = options.redirectAware ?? true;
    const allowed = options.allowedTargets;
    if (typeof allowed === 'function') {
      this.isListedTarget = allowed;
    } else {
      const listed = new Set([`${options.host}:${options.port}`, ...(allowed ?? [])]);
      this.isListedTarget = (target) => listed.has(target.addr);
    }
    this.ready = this.init();
  }

  private async init(): Promise<void> {
    const { WebSocketServer } = (await import('ws')) as any;
    if (this.opts.server) {
      const path = this.opts.path ?? '/tez';
      this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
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
        maxPayload: MAX_WS_PAYLOAD,
      });
    } else {
      throw new Error('TezBridge requires either `server` (attach) or `standalonePort`');
    }

    this.wss.on('connection', (ws: any) => {
      void this.attach(ws);
    });
    if (!this.opts.server) {
      await new Promise<void>((resolve, reject) => {
        this.wss.once('listening', resolve);
        this.wss.on('error', reject);
      });
    }
  }

  private async attach(ws: any): Promise<void> {
    const udp = this.opts.createUdp
      ? this.opts.createUdp({ host: this.opts.host, port: this.opts.port })
      : new UdpTransport({ host: this.opts.host, port: this.opts.port });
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

    // Addresses the engine itself told this connection to move to.
    const announced = new Set<string>();
    const mayRepoint = (target: TezTransportTarget) =>
      announced.has(target.addr) || this.isListedTarget(target);
    // Datagrams that arrive while the UDP socket is still opening.
    let early: Uint8Array[] | null = [];

    // Listen before the async dial: a tunnel that closes meanwhile must
    // still tear down, and the first Hello must not be lost.
    ws.on('close', teardown);
    ws.on('error', teardown);
    ws.on('message', (payload: any, isBinary: boolean) => {
      if (closed) return;
      if (isBinary) {
        const bytes = new Uint8Array(
          payload.buffer ?? payload,
          payload.byteOffset ?? 0,
          payload.length ?? payload.byteLength,
        );
        if (bytes.length === 0 || bytes.length > this.maxDatagram) return;
        if (early === null) udp.send(bytes);
        else if (early.length < MAX_EARLY_FRAMES) early.push(bytes.slice());
      } else {
        const text = payload.toString();
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return;
        }
        if (this.redirectAware && isRepointMessage(parsed)) {
          void applyRepoint(udp, parsed.addr, (msg) => client.sendControl(msg), mayRepoint);
          return;
        }
        this.controlCb?.(client, parsed);
      }
    });

    udp.onDatagram((data, len) => {
      if (closed || ws.readyState !== 1) return;
      const addr = redirectAddr(data, len);
      if (addr !== null && !announced.has(addr)) {
        if (announced.size >= MAX_ANNOUNCED) announced.delete(announced.values().next().value!);
        announced.add(addr);
      }
      // ws copies during framing; the UDP buffer is reused by the socket.
      ws.send(data.subarray(0, len));
    });
    udp.onClose(() => teardown());

    try {
      await udp.connect();
    } catch {
      teardown();
      return;
    }
    if (closed) {
      udp.close();
      return;
    }
    this.clients.add(client);
    const queued = early;
    early = null;
    for (const bytes of queued) udp.send(bytes);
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

/** The target of an engine `RoomRedirect` datagram, or null for anything else. */
function redirectAddr(data: Uint8Array, len: number): string | null {
  if (len < HEADER_LEN || data[3] !== T_ROOM_REDIRECT) return null;
  try {
    const { msg } = decode(data, len);
    return msg.type === 'roomRedirect' ? msg.addr : null;
  } catch {
    return null;
  }
}
