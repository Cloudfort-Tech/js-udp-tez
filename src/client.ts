/**
 * The Tez realtime client.
 *
 * Handshakes with a Tez engine, joins rooms, streams unreliable movement
 * input, receives delta-compressed state snapshots, and exchanges typed
 * events and structured data — tuned to stay in lockstep with the Rust
 * server's expectations:
 *
 * - Hellos are retried every 500 ms until a Welcome or timeout.
 * - Reliable server packets are acked immediately (cumulative bitmask),
 *   stopping the server's 200 ms retransmission loop.
 * - Reliable client sends are tracked and retransmitted until the
 *   server's Ack covers them (the engine acks every reliable client
 *   message immediately) — an improvement over the reference clients.
 * - Pings flow every ~2 s; the server evicts peers silent for 10 s.
 * - JoinRoom retries on timeout (the server only rejects full rooms).
 * - `RoomRedirect` is followed transparently (parity with the Rust
 *   `ClientPhase::Redirecting`): the transport rebinds to the new node,
 *   the handshake restarts from scratch, and the remembered room is
 *   re-joined automatically. Loops are cut off after `maxRedirects` hops.
 * - Server silence / transport loss triggers reconnect with exponential
 *   backoff (`reconnectMax` attempts, `reconnectDelayMs` base) and a
 *   full re-handshake + auto rejoin; exhaustion surfaces as
 *   `disconnected { reason: ReconnectFailed }`.
 *
 * The client is transport-agnostic and game-agnostic: the authoritative
 * state model is the engine's planar pos/vel/facing, exposed raw through
 * the world mirror and the `snapshot` event for games that keep their own
 * world representation (2D, 3D, VR, board games, non-game realtime apps).
 */

import { AckTracker } from './ack.js';
import { tryDecodeEnvelope } from './data.js';
import { Emitter } from './emitter.js';
import { TezLocalPredictor } from './predictor.js';
import {
  isControlCapableTransport,
  isReopenableTransport,
  type TezTransport,
  type TezTransportTarget,
} from './transport.js';
import {
  LeaveReason,
  TezClientState,
  TezDisconnectReason,
  type PeerId,
  type PlayerDelta,
  type RoomId,
  type Vec2,
} from './types.js';
import { decode, encode, isAcked, MAX_PACKET } from './wire.js';
import { TezWorldMirror } from './world.js';

export interface TezClientConfig {
  /**
   * Handshake token. In the server's open dev mode any bytes pass; with
   * an auth key configured this must be a 48-byte HMAC-SHA256 token
   * (see `mintToken` — production setups mint tokens server-side).
   */
  token?: Uint8Array | string;
  /** Room to join automatically right after the handshake. */
  room?: string;
  /** How long to keep retrying Hellos before giving up. Default 10 s. */
  handshakeTimeoutMs?: number;
  /** Hello retry cadence. Default 500 ms. */
  helloRetryMs?: number;
  /** Heartbeat interval; the server evicts peers silent for 10 s. Default 2 s. */
  pingIntervalMs?: number;
  /** No packet from the server within this window → disconnect. Default 8 s. */
  serverSilenceTimeoutMs?: number;
  /** No RoomJoined reply after this delay → retry join. Default 5 s. */
  joinTimeoutMs?: number;
  /** Join attempts before `joinFailed`. Default 3. */
  joinAttempts?: number;
  /** Shortest reliable resend delay; slow links wait two round trips. Default 200 ms. */
  retransmitIntervalMs?: number;
  /** Reliable retransmission budget per message. Default 8. */
  maxRetransmits?: number;
  /**
   * Consecutive `RoomRedirect` hops tolerated before the client gives up
   * with `disconnected { reason: RedirectLoop }`. Parity with the Rust
   * `max_redirects`. Default 4. The counter resets on every successful
   * room join (and on a fresh `connect()`).
   */
  maxRedirects?: number;
  /**
   * Realtime protocol to the engine. `'udp'` (default) speaks raw datagrams
   * directly to `host:port`; `'ws'` tunnels the same binary frames over a
   * WebSocket `TezBridge` (TCP — survives restrictive networks and works in
   * browsers). Only meaningful for the `@cloudfort/tez-sdk/node` factory helpers.
   */
  protocol?: 'udp' | 'ws';
  /**
   * Bridge URL used when `protocol === 'ws'` (e.g.
   * `wss://tez.cloudfort.ir/tez`). Defaults to `ws://<host>:<port>/tez`.
   */
  bridgeUrl?: string;
  /**
   * Transport factory used when the client must rebind to a new node
   * (redirect hop) or re-open after a connection loss. Node apps can
   * leave it unset — `UdpTransport.reopen()` retargets in place; browser
   * tunnel apps can leave it unset too — the client asks the `TezBridge`
   * to re-point its UDP leg over the WS control channel. Provide it for
   * exotic setups (e.g. map `addr` to a per-node bridge URL).
   */
  createTransport?: (target: TezTransportTarget) => TezTransport | Promise<TezTransport>;
  /**
   * Reconnect attempts allowed per connection-loss episode before
   * `disconnected { reason: ReconnectFailed }`. 0 disables reconnect
   * (server silence then ends the session, like SDK ≤ 0.1.12). Default 3.
   */
  reconnectMax?: number;
  /** Base reconnect backoff; attempt N waits `base * 2^(N-1)` ms. Default 500. */
  reconnectDelayMs?: number;
  /** Log connect/disconnect/error transitions. */
  debug?: boolean;
}

export interface TezClientEvents extends Record<string, unknown> {
  connected: { peerId: PeerId; tickRate: number };
  joinSucceeded: { room: RoomId; name: string };
  joinFailed: { name: string };
  leftRoom: { room: RoomId; name: string };
  disconnected: { reason: TezDisconnectReason; detail?: string };
  /** Room lives on another node; the transport is rebinding to `addr`. */
  redirected: { addr: string };
  /** A reconnect attempt (1-based) started after silence/transport loss. */
  reconnecting: { attempt: number };
  playerJoined: { peer: PeerId };
  playerLeft: { peer: PeerId; reason: LeaveReason };
  action: { peer: PeerId; kind: number; target: PeerId };
  chat: { peer: PeerId; text: string };
  /** Structured data received over the envelope channel. */
  data: { peer: PeerId; kind: number; payload: unknown };
  /** Binary data received over the envelope channel. */
  binaryData: { peer: PeerId; kind: number; bytes: Uint8Array };
  /** Engine-injected Custom event (host code on the server side). */
  custom: { peer: PeerId; room: RoomId; kind: number; data: Uint8Array };
  /** Fired for every applied state snapshot, after the world mirror update. */
  snapshot: { tick: number; deltas: PlayerDelta[] };
  pong: { rttMs: number };
  error: { error: Error };
}

interface PendingReliable {
  data: Uint8Array;
  sentAt: number;
  retries: number;
  /** joinRoom/leaveRoom: only the newest one may still be resent. */
  roomRequest: boolean;
}

const DEFAULTS = {
  token: 'tez-js-client',
  handshakeTimeoutMs: 10_000,
  helloRetryMs: 500,
  pingIntervalMs: 2_000,
  serverSilenceTimeoutMs: 8_000,
  joinTimeoutMs: 5_000,
  joinAttempts: 3,
  retransmitIntervalMs: 200,
  maxRetransmits: 8,
  maxRedirects: 4,
  reconnectMax: 3,
  reconnectDelayMs: 500,
};

const TIMER_INTERVAL_MS = 50;

export class TezClient extends Emitter<TezClientEvents> {
  /** Snapshot mirror of the current room's players. */
  readonly world = new TezWorldMirror();
  /** Optional local-player movement predictor. */
  readonly predictor = new TezLocalPredictor();

  private readonly cfg: Required<
    Omit<TezClientConfig, 'room' | 'debug' | 'createTransport' | 'protocol' | 'bridgeUrl'>
  > & {
    room?: string;
    debug: boolean;
    protocol: 'udp' | 'ws';
    bridgeUrl?: string;
    createTransport?: (target: TezTransportTarget) => TezTransport | Promise<TezTransport>;
  };
  private transport: TezTransport;
  private readonly t0 = nowSec();
  private readonly sendBuf = new Uint8Array(MAX_PACKET);
  private readonly ackTracker = new AckTracker();

  private state: TezClientState = TezClientState.Idle;
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  // Timing (seconds on the network clock).
  private connectStartedAt = 0;
  private helloSentAt = -1;
  private joinSentAt = -1;
  private lastServerPacketAt = 0;
  private lastPingSentAt = -1;
  private lastReconcileAt = 0;
  private joinAttemptCount = 0;

  private reliableSeq = 0;
  private pendingReliable = new Map<number, PendingReliable>();

  private pendingRoomName: string | null = null;
  private joinedRoomId: RoomId = 0;
  private joinedRoomName: string | null = null;

  // Redirect/reconnect machinery (parity with driver.rs redirects/attempt).
  private redirectHops = 0;
  private redirectStartedAt = -1;
  private reconnectAttempt = 0;
  private reconnectDueAt = -1;
  /** Last redirect target — reused for reconnect rebinds. */
  private currentTarget: TezTransportTarget | null = null;
  /** True while a transport rebind/reopen is in flight (mutes close→reconnect). */
  private rebinding = false;
  /** Bumped per rebind/reconnect so superseded async paths bail out. */
  private rebindToken = 0;

  private connectResolve: ((v: { peerId: PeerId; tickRate: number }) => void) | null = null;
  private connectReject: ((e: Error) => void) | null = null;
  private joinResolve: ((room: RoomId) => void) | null = null;
  private joinReject: ((e: Error) => void) | null = null;

  private _peerId: PeerId = 0;
  private _tickRate = 0;
  private _rttMs = 0;
  /** Round trip that resends allow for, in seconds; rises at once, falls slowly. */
  private resendRtt = 0;
  private firstHelloAt = -1;

  // Stats.
  packetsIn = 0;
  packetsOut = 0;
  bytesIn = 0;
  bytesOut = 0;
  decodeErrors = 0;
  sendErrors = 0;

  constructor(config: TezClientConfig, transport: TezTransport) {
    super();
    this.cfg = {
      token: config.token ?? DEFAULTS.token,
      handshakeTimeoutMs: config.handshakeTimeoutMs ?? DEFAULTS.handshakeTimeoutMs,
      helloRetryMs: config.helloRetryMs ?? DEFAULTS.helloRetryMs,
      pingIntervalMs: config.pingIntervalMs ?? DEFAULTS.pingIntervalMs,
      serverSilenceTimeoutMs: config.serverSilenceTimeoutMs ?? DEFAULTS.serverSilenceTimeoutMs,
      joinTimeoutMs: config.joinTimeoutMs ?? DEFAULTS.joinTimeoutMs,
      joinAttempts: config.joinAttempts ?? DEFAULTS.joinAttempts,
      retransmitIntervalMs: config.retransmitIntervalMs ?? DEFAULTS.retransmitIntervalMs,
      maxRetransmits: config.maxRetransmits ?? DEFAULTS.maxRetransmits,
      maxRedirects: config.maxRedirects ?? DEFAULTS.maxRedirects,
      reconnectMax: config.reconnectMax ?? DEFAULTS.reconnectMax,
      reconnectDelayMs: config.reconnectDelayMs ?? DEFAULTS.reconnectDelayMs,
      createTransport: config.createTransport,
      protocol: config.protocol ?? 'udp',
      bridgeUrl: config.bridgeUrl,
      room: config.room,
      debug: config.debug ?? false,
    };
    this.transport = transport;
    this.pendingRoomName = config.room ?? null;
  }

  // ── public surface ─────────────────────────────────────────────────────

  get currentState(): TezClientState {
    return this.state;
  }
  get peerId(): PeerId {
    return this._peerId;
  }
  get tickRate(): number {
    return this._tickRate;
  }
  get roomId(): RoomId {
    return this.joinedRoomId;
  }
  get roomName(): string | null {
    return this.joinedRoomName;
  }
  /** Handshaken and not (yet) disconnected. */
  private get online(): boolean {
    return this.state === TezClientState.Connected || this.state === TezClientState.JoinedRoom;
  }
  /** Round-trip time to the server in milliseconds (last Ping/Pong). */
  get rttMs(): number {
    return this._rttMs;
  }
  /** Monotonic seconds since client construction — the timeline snapshots use. */
  get networkTime(): number {
    return nowSec() - this.t0;
  }

  /** Open the transport, handshake and (if configured) auto-join. */
  async connect(): Promise<{ peerId: PeerId; tickRate: number }> {
    if (this.state !== TezClientState.Idle) {
      throw new Error(`connect() called while in state ${TezClientState[this.state]}`);
    }
    this.state = TezClientState.Connecting;
    this.running = true;
    this.connectStartedAt = this.networkTime;
    this.lastServerPacketAt = this.connectStartedAt;
    this.redirectHops = 0;
    this.reconnectAttempt = 0;
    this.reconnectDueAt = -1;
    this.rebinding = false;
    this.currentTarget = null;

    this.transport.onDatagram((data, len) => this.onDatagram(data, len));
    this.transport.onClose((err) => this.handleTransportClose(err));

    try {
      await this.transport.connect();
    } catch (e) {
      this.state = TezClientState.Disconnected;
      this.running = false;
      throw e instanceof Error ? e : new Error(String(e));
    }
    if (!this.running) throw new Error('client disconnected'); // disconnect() during the dial

    this.sendHello();
    this.timer = setInterval(() => this.runTimers(), TIMER_INTERVAL_MS);

    return new Promise((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
    });
  }

  /** Join (or create) a room by name. Resolves with the engine room id. */
  async joinRoom(name: string): Promise<RoomId> {
    if (!this.online) {
      throw new Error(`joinRoom() requires a live connection (state: ${TezClientState[this.state]})`);
    }
    if (this.joinResolve) {
      this.failJoin(new Error('superseded by a newer joinRoom() call'));
    }
    this.pendingRoomName = name;
    this.joinAttemptCount = 0;
    this.sendJoin();
    return new Promise((resolve, reject) => {
      this.joinResolve = resolve;
      this.joinReject = reject;
    });
  }

  /** Leave the current room. */
  leaveRoom(): void {
    if (!this.online || this.joinedRoomId === 0) return;
    this.sendRaw({ type: 'leaveRoom' }, this.nextReliableSeq());

    const room = this.joinedRoomId;
    const name = this.joinedRoomName ?? '';
    this.joinedRoomId = 0;
    this.joinedRoomName = null;
    this.pendingRoomName = null;
    this.joinSentAt = -1;
    this.failJoin(new Error('superseded by leaveRoom()'));
    this.world.clear();
    this.state = TezClientState.Connected;
    this.emit('leftRoom', { room, name });
  }

  /**
   * Send one movement input sample: desired velocity (units/s) and facing
   * (radians). Unreliable — send at a fixed cadence (the engine queues up
   * to 64 inputs and applies them at its tick boundary).
   */
  sendInput(vel: Vec2, facing: number): void;
  sendInput(vx: number, vy: number, facing: number): void;
  sendInput(a: Vec2 | number, b: number, c?: number): void {
    if (!this.online) return;
    const vel = typeof a === 'number' ? { x: a, y: b } : a;
    const facing = typeof a === 'number' ? (c as number) : b;
    this.sendRaw({ type: 'input', vel, facing }, 0);
  }

  /** Reliable gameplay action (fire, cast, interact...). Relayed to the room except the sender. */
  sendAction(kind: number, target: PeerId): void {
    if (this.state !== TezClientState.JoinedRoom) return;
    this.sendRaw({ type: 'action', actionKind: kind, target }, this.nextReliableSeq());
  }

  /** Reliable chat. The relay excludes the sender — echo locally if needed. */
  sendChat(text: string): void {
    if (this.state !== TezClientState.JoinedRoom) return;
    if (text.charCodeAt(0) === 0) return; // NUL prefix is reserved for envelopes
    this.sendRaw({ type: 'chat', text }, this.nextReliableSeq());
  }

  /**
   * Reliable structured payload for the room (any JSON-serializable value).
   * The generic application channel: board-game moves, VR transforms,
   * service signals — anything beyond pos/vel/facing. Carried by the
   * engine's native Custom message and relayed to the room except the
   * sender; receivers get a `data` event stamped with the sender's peer.
   */
  sendData(kind: number, payload: unknown): void {
    if (this.state !== TezClientState.JoinedRoom) return;
    this.sendRaw(
      { type: 'custom', customKind: kind, data: utf8(JSON.stringify(payload)) },
      this.nextReliableSeq(),
    );
  }

  /** Reliable binary payload for the room (native Custom message). */
  sendBinaryData(kind: number, bytes: Uint8Array): void {
    if (this.state !== TezClientState.JoinedRoom) return;
    this.sendRaw({ type: 'custom', customKind: kind, data: bytes }, this.nextReliableSeq());
  }

  /** Stop the client and close the transport. */
  disconnect(detail = 'requested'): void {
    if (!this.running && this.state === TezClientState.Disconnected) return;
    this.stopTimers();
    this.running = false;
    this.transport.close();
    this.failJoin(new Error('client disconnected'));
    this.rejectConnect(new Error('client disconnected'));
    if (this.state !== TezClientState.Disconnected) {
      this.state = TezClientState.Disconnected;
      this.world.clear();
      this.emit('disconnected', { reason: TezDisconnectReason.Requested, detail });
    }
    this.log(`disconnected (${detail})`);
  }

  // ── receive path ───────────────────────────────────────────────────────

  private onDatagram(data: Uint8Array, len: number): void {
    if (!this.running) return;
    this.packetsIn++;
    this.bytesIn += len;

    let decoded;
    try {
      decoded = decode(data, len);
    } catch {
      this.decodeErrors++;
      return;
    }
    const now = this.networkTime;
    this.lastServerPacketAt = now;
    const { seq, msg } = decoded;

    // A new session starts a fresh reliable sequence space (driver.rs); a
    // repeated Welcome for the current one does not.
    if (msg.type === 'welcome' && !(this.online && msg.peerId === this._peerId)) this.ackTracker.reset();

    if (seq !== 0) {
      const fresh = this.ackTracker.observe(seq);
      const ack = this.ackTracker.ack(seq);
      if (ack) this.sendRaw({ type: 'ack', seq: ack.seq, bitmask: ack.bitmask }, 0);
      if (!fresh) return; // retransmission of a packet already delivered
    }

    switch (msg.type) {
      case 'welcome':
        this.handleWelcome(msg.peerId, msg.tickRate, now);
        break;
      case 'roomJoined':
        this.handleRoomJoined(msg.room);
        break;
      case 'stateDelta': {
        const snap = msg.snapshot;
        this.world.applySnapshot(snap.tick, snap.deltas, now);
        // Reconcile the local predictor against our authoritative state.
        const self = this.world.get(this._peerId);
        if (self?.hasFullSnapshot) {
          const dt = this.lastReconcileAt > 0 ? Math.max(0, now - this.lastReconcileAt) : 0;
          this.predictor.reconcile(self.position, self.facing, dt);
        }
        this.lastReconcileAt = now;
        this.emit('snapshot', { tick: snap.tick, deltas: snap.deltas });
        break;
      }
      case 'event':
        this.handleEvent(msg.event);
        break;
      case 'pong': {
        const sentUs = Number(msg.token);
        this._rttMs = Math.max(0, now * 1_000_000 - sentUs) / 1000;
        this.resendRtt = Math.max(this._rttMs / 1000, this.resendRtt * 0.7);
        this.emit('pong', { rttMs: this._rttMs });
        break;
      }
      case 'ack':
        // The engine acked one of our reliable sends — clear covered ones.
        for (const pendingSeq of [...this.pendingReliable.keys()]) {
          if (isAcked(msg.seq, msg.bitmask, pendingSeq)) this.pendingReliable.delete(pendingSeq);
        }
        break;
      case 'roomRedirect': {
        // Transparent clustering hop (driver.rs RoomRedirect): budget the
        // consecutive hops, then rebind the transport and re-handshake.
        this.redirectHops++;
        if (this.redirectHops > this.cfg.maxRedirects) {
          this.failInternal(
            TezDisconnectReason.RedirectLoop,
            `exceeded ${this.cfg.maxRedirects} redirect hops`,
          );
          return;
        }
        const addr = msg.addr;
        this.log(`room redirect -> ${addr} (hop ${this.redirectHops})`);
        this.state = TezClientState.Redirecting;
        this.redirectStartedAt = this.networkTime;
        this.emit('redirected', { addr });
        void this.rebindTransport(addr);
        break;
      }
      default:
        break; // Hello/JoinRoom/etc. are client->server only; ignore.
    }
  }

  private handleWelcome(peerId: PeerId, tickRate: number, now: number): void {
    if (this.online) {
      if (peerId !== this._peerId) this.adoptNewSession(peerId, tickRate);
      return;
    }
    if (this.state !== TezClientState.Connecting) return;
    // Includes any lost Hello, so it can be far too long: capped until the first Pong.
    if (this.firstHelloAt >= 0) this.resendRtt = Math.min(now - this.firstHelloAt, 1);
    this.firstHelloAt = -1;
    this._peerId = peerId;
    this._tickRate = tickRate;
    this.lastServerPacketAt = now;
    this.state = TezClientState.Connected;
    // The session recovered — a future loss gets a fresh attempt budget.
    this.reconnectAttempt = 0;
    this.rebindToken++; // cancel any stale async rebind/reconnect path
    this.rebinding = false;
    this.log(this.redirectHops > 0
      ? `re-handshaked as peer ${peerId} after ${this.redirectHops} redirect hop(s)`
      : `connected as peer ${peerId} (tick rate ${tickRate}/s)`);

    const resolve = this.connectResolve;
    this.connectResolve = null;
    this.connectReject = null;
    resolve?.({ peerId, tickRate });
    this.emit('connected', { peerId, tickRate });

    // want_room parity: the remembered room survives redirects/reconnects
    // and is re-joined automatically (pendingRoomName is kept across
    // joins precisely for this path).
    if (this.pendingRoomName !== null) this.sendJoin();
  }

  /**
   * A retried Hello that reached the server late replaced our session: only
   * the newest peer id is alive, and it is in no room unless a JoinRoom is
   * still on its way.
   */
  private adoptNewSession(peerId: PeerId, tickRate: number): void {
    this.log(`session replaced: peer ${this._peerId} is now ${peerId}`);
    this._peerId = peerId;
    this._tickRate = tickRate;
    this.joinedRoomId = 0;
    this.joinedRoomName = null;
    this.world.clear();
    this.state = TezClientState.Connected;
    this.emit('connected', { peerId, tickRate });
    if (this.online && this.pendingRoomName !== null && this.joinSentAt < 0) this.sendJoin();
  }

  private handleRoomJoined(room: RoomId): void {
    // A retried JoinRoom can be confirmed twice; the echo must not wipe the world.
    if (this.joinSentAt < 0 && room === this.joinedRoomId) return;
    const name = this.pendingRoomName ?? this.joinedRoomName ?? '';
    this.joinedRoomId = room;
    this.joinedRoomName = name;
    // want_room parity: keep pendingRoomName so a later redirect/reconnect
    // re-joins this room automatically; leaveRoom() clears it.
    this.joinSentAt = -1;
    this.joinAttemptCount = 0;
    // A confirmed join ends the redirect/reconnect episode: counters reset.
    this.redirectHops = 0;
    this.reconnectAttempt = 0;
    this.world.clear();
    this.state = TezClientState.JoinedRoom;
    this.log(`joined room '${name}' (id ${room})`);

    const resolve = this.joinResolve;
    this.joinResolve = null;
    this.joinReject = null;
    resolve?.(room);
    this.emit('joinSucceeded', { room, name });
  }

  private handleEvent(ev: import('./types.js').TezGameEvent): void {
    switch (ev.kind) {
      case 'joined':
        this.world.ensure(ev.peer);
        this.emit('playerJoined', { peer: ev.peer });
        break;
      case 'left':
        this.world.remove(ev.peer);
        this.emit('playerLeft', { peer: ev.peer, reason: ev.reason });
        break;
      case 'action':
        this.emit('action', { peer: ev.peer, kind: ev.actionKind, target: ev.target });
        break;
      case 'chat': {
        // Legacy path: envelopes embedded in chat text (kept for
        // compatibility with clients predating the Custom message).
        const env = tryDecodeEnvelope(ev.text);
        if (!env) {
          this.emit('chat', { peer: ev.peer, text: ev.text });
        } else if (env.bytes) {
          this.emit('binaryData', { peer: ev.peer, kind: env.kind, bytes: env.bytes });
        } else {
          this.emit('data', { peer: ev.peer, kind: env.kind, payload: env.payload });
        }
        break;
      }
      case 'custom': {
        this.emit('custom', { peer: ev.peer, room: ev.room, kind: ev.customKind, data: ev.data });
        // JSON payloads surface as typed `data`; anything else as bytes.
        // Only the parse is guarded: a throwing listener must not make the
        // same message surface a second time as `binaryData`.
        let payload: unknown;
        let isJson = true;
        try {
          payload = JSON.parse(fromUtf8(ev.data));
        } catch {
          isJson = false;
        }
        if (isJson) this.emit('data', { peer: ev.peer, kind: ev.customKind, payload });
        else this.emit('binaryData', { peer: ev.peer, kind: ev.customKind, bytes: ev.data });
        break;
      }
    }
  }

  // ── timers ─────────────────────────────────────────────────────────────

  private runTimers(): void {
    if (!this.running) return;
    const now = this.networkTime;

    if (this.state === TezClientState.Connecting) {
      if (now - this.helloSentAt >= this.cfg.helloRetryMs / 1000) {
        if (now - this.connectStartedAt > this.cfg.handshakeTimeoutMs / 1000) {
          if (this.reconnectAttempt > 0) {
            this.retryReconnect('no Welcome from the server');
            return;
          }
          this.failInternal(
            TezDisconnectReason.HandshakeTimeout,
            `no Welcome within ${Math.round(this.cfg.handshakeTimeoutMs / 1000)}s`,
          );
          return;
        }
        this.sendHello();
      }
      return;
    }

    if (this.state === TezClientState.Redirecting) {
      // Rebind in flight; if its async path never lands, give up politely.
      if (now - this.redirectStartedAt > this.cfg.handshakeTimeoutMs / 1000) {
        this.failInternal(
          TezDisconnectReason.RedirectUnsupported,
          `transport rebind to redirect target did not complete`,
        );
      }
      return;
    }

    if (this.state === TezClientState.Reconnecting) {
      if (this.reconnectDueAt >= 0 && now >= this.reconnectDueAt) {
        this.reconnectDueAt = -1;
        void this.attemptReconnect();
      }
      return;
    }

    if (!this.online) return;

    if (now - this.lastServerPacketAt > this.cfg.serverSilenceTimeoutMs / 1000) {
      if (this.cfg.reconnectMax > 0 && this.reconnectAttempt < this.cfg.reconnectMax) {
        // driver.rs start_reconnect: reset the session, announce the
        // loss, back off, then re-open + full re-handshake.
        this.log(`server silent for ${Math.round(this.cfg.serverSilenceTimeoutMs / 1000)}s — reconnecting`);
        this.startReconnect();
      } else {
        this.failInternal(
          TezDisconnectReason.ServerSilence,
          `no packets for ${Math.round(this.cfg.serverSilenceTimeoutMs / 1000)}s`,
        );
      }
      return;
    }

    if (now - this.lastPingSentAt >= this.cfg.pingIntervalMs / 1000) this.sendPing(now);

    // Join watchdog: the server answers JoinRoom with RoomJoined and
    // silently rejects full rooms. joinSentAt is only set while a join is
    // unanswered, so this also covers switching from one room to another.
    if (
      this.pendingRoomName !== null &&
      this.joinSentAt > 0 &&
      now - this.joinSentAt >= this.cfg.joinTimeoutMs / 1000
    ) {
      this.joinAttemptCount++;
      if (this.joinAttemptCount >= this.cfg.joinAttempts) {
        const name = this.pendingRoomName;
        // A failed switch leaves us in the previous room (if any).
        this.pendingRoomName = this.joinedRoomName;
        this.joinSentAt = -1;
        this.failJoin(new Error(`join timed out after ${this.cfg.joinAttempts} attempts`));
        this.emit('joinFailed', { name });
      } else {
        this.sendJoin();
      }
    }

    // Reliable retransmission until the engine's Ack covers the message.
    if (this.pendingReliable.size > 0) {
      // Resending before the ack can be back only sends the message twice.
      const delay = Math.max(this.cfg.retransmitIntervalMs / 1000, 2 * this.resendRtt);
      for (const [seq, pending] of this.pendingReliable) {
        if (now - pending.sentAt < delay) continue;
        if (pending.retries >= this.cfg.maxRetransmits) {
          this.pendingReliable.delete(seq);
          this.sendErrors++;
          continue;
        }
        pending.retries++;
        pending.sentAt = now;
        this.transmit(pending.data);
      }
    }
  }

  private failInternal(reason: TezDisconnectReason, detail: string): void {
    this.stopTimers();
    this.running = false;
    this.transport.close();
    this.rejectConnect(new Error(detail));
    this.failJoin(new Error(detail));
    if (this.state !== TezClientState.Disconnected) {
      this.state = TezClientState.Disconnected;
      this.world.clear();
      this.emit('disconnected', { reason, detail });
    }
    this.log(`disconnected (${TezDisconnectReason[reason]}): ${detail}`);
  }

  private stopTimers(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // ── redirect / reconnect machinery ──────────────────────────────────────

  private handleTransportClose(err?: Error): void {
    if (!this.running || this.rebinding) return;
    if (this.state === TezClientState.Redirecting || this.state === TezClientState.Reconnecting) {
      return; // the rebind/reconnect path owns the transport lifecycle now
    }
    if (this.state === TezClientState.Connecting && this.reconnectAttempt > 0) {
      this.retryReconnect(err?.message ?? 'transport closed');
      return;
    }
    const wasConnected =
      this.state === TezClientState.Connected || this.state === TezClientState.JoinedRoom;
    if (wasConnected && this.cfg.reconnectMax > 0 && this.reconnectAttempt < this.cfg.reconnectMax) {
      this.log(`transport closed (${err?.message ?? 'no error'}) — reconnecting`);
      this.startReconnect();
    } else {
      this.failInternal(TezDisconnectReason.TransportError, err?.message ?? 'transport closed');
    }
  }

  /**
   * Follow a `RoomRedirect` hop (driver.rs Redirecting → transport
   * re-handshake). Order of mechanisms:
   * 1. app `createTransport` factory (Node/browser custom bridges),
   * 2. tunnel control-channel repoint (`sendControl` → TezBridge re-binds
   *    its UDP leg; the WS leg stays up),
   * 3. in-place `reopen(target?)` capability (`UdpTransport`),
   * 4. last resort: `close()` + `connect()` on the same instance.
   * If none works → `disconnected { reason: RedirectUnsupported }`.
   */
  private async rebindTransport(addr: string): Promise<void> {
    const token = ++this.rebindToken;
    const target = parseTezAddr(addr);
    if (!target) {
      this.failInternal(
        TezDisconnectReason.RedirectUnsupported,
        `cannot parse redirect addr '${addr}'`,
      );
      return;
    }
    this.currentTarget = target;
    this.rebinding = true;
    try {
      if (this.cfg.createTransport) {
        const next = await this.cfg.createTransport(target);
        if (!this.isLive(token)) return;
        await this.attachTransport(next, token);
      } else if (isControlCapableTransport(this.transport)) {
        // Browser WS tunnel through TezBridge: ask the bridge to re-point
        // its UDP leg. Frames are ordered per connection, so the Hello
        // sent right after arrives behind the repoint control frame.
        this.transport.sendControl(JSON.stringify({ type: 'tez:repoint', addr: target.addr }));
      } else if (isReopenableTransport(this.transport)) {
        await this.transport.reopen(target);
      } else {
        this.transport.close();
        await this.transport.connect();
      }
    } catch (e) {
      if (!this.isLive(token)) return;
      this.rebinding = false;
      this.failInternal(
        TezDisconnectReason.RedirectUnsupported,
        `transport rebind to '${addr}' failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return;
    }
    if (!this.isLive(token)) return;
    this.startHandshakeAfterRebind();
  }

  /** Connection loss: enter Reconnecting and schedule attempt #1. */
  private startReconnect(): void {
    this.resetSession();
    this.state = TezClientState.Reconnecting;
    this.reconnectAttempt = 0;
    this.rebindToken++; // supersede any in-flight redirect rebind
    this.rebinding = true; // mute the close callback of the socket we drop
    this.transport.close();
    this.rebinding = false;
    this.scheduleReconnectAttempt();
  }

  /** An attempt failed: back off for the next one, or give up on budget. */
  private retryReconnect(failure: string): void {
    this.log(`reconnect attempt ${this.reconnectAttempt} failed: ${failure}`);
    if (this.reconnectAttempt >= this.cfg.reconnectMax) {
      this.failInternal(
        TezDisconnectReason.ReconnectFailed,
        `reconnect failed after ${this.reconnectAttempt} attempts: ${failure}`,
      );
      return;
    }
    this.state = TezClientState.Reconnecting;
    this.scheduleReconnectAttempt();
  }

  /** Bump the attempt, emit `reconnecting`, arm the exponential backoff. */
  private scheduleReconnectAttempt(): void {
    this.reconnectAttempt++;
    const baseMs = Math.max(0, this.cfg.reconnectDelayMs);
    const delayMs = Math.min(baseMs * 2 ** (this.reconnectAttempt - 1), 2 ** 31 - 1);
    this.reconnectDueAt = this.networkTime + delayMs / 1000;
    this.log(`reconnect attempt ${this.reconnectAttempt} in ${delayMs}ms`);
    this.emit('reconnecting', { attempt: this.reconnectAttempt });
  }

  /** Backoff elapsed: re-open the transport and restart the handshake. */
  private async attemptReconnect(): Promise<void> {
    if (!this.running || this.state !== TezClientState.Reconnecting) return;
    const token = ++this.rebindToken;
    this.rebinding = true;
    let failure: string | null = null;
    try {
      if (this.cfg.createTransport && this.currentTarget) {
        const next = await this.cfg.createTransport(this.currentTarget);
        if (!this.isLive(token)) return;
        await this.attachTransport(next, token);
      } else if (isReopenableTransport(this.transport)) {
        await this.transport.reopen(this.currentTarget ?? undefined);
      } else {
        this.transport.close();
        await this.transport.connect();
      }
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    }
    if (!this.isLive(token)) return;
    this.rebinding = false;
    if (failure !== null) {
      this.retryReconnect(failure);
      return;
    }
    this.startHandshakeAfterRebind();
  }

  /** Close the old transport, wire callbacks onto the new one, open it. */
  private async attachTransport(next: TezTransport, token: number): Promise<void> {
    const prev = this.transport;
    this.transport = next;
    next.onDatagram((data, len) => this.onDatagram(data, len));
    next.onClose((err) => this.handleTransportClose(err));
    try {
      prev.close();
    } catch {
      /* best effort */
    }
    if (!this.isLive(token)) return;
    await next.connect();
  }

  /**
   * driver.rs transport_ready: session state is reset, the remembered
   * room (pendingRoomName) is kept, and the Hello → Welcome → auto-JoinRoom
   * handshake restarts against the new transport.
   */
  private startHandshakeAfterRebind(): void {
    this.resetSession();
    this.rebinding = false;
    this.state = TezClientState.Connecting;
    this.connectStartedAt = this.networkTime;
    this.lastServerPacketAt = this.connectStartedAt;
    this.sendHello();
  }

  /** Clear per-session state; kept across redirects/reconnects: the
   *  wanted room and the running flags (driver.rs reset_session). */
  private resetSession(): void {
    this._peerId = 0;
    this._tickRate = 0;
    this.ackTracker.reset();
    this.pendingReliable.clear();
    this.world.clear();
    this.joinedRoomId = 0;
    this.joinedRoomName = null;
    this.joinSentAt = -1;
    this.joinAttemptCount = 0;
    this.lastPingSentAt = -1;
    this.firstHelloAt = -1;
  }

  /** A rebind/reconnect async path is still authoritative only while its
   *  token matches and the client keeps running. */
  private isLive(token: number): boolean {
    return this.running && token === this.rebindToken;
  }

  private rejectConnect(err: Error): void {
    const reject = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;
    reject?.(err);
  }

  private failJoin(err: Error): void {
    const reject = this.joinReject;
    this.joinResolve = null;
    this.joinReject = null;
    reject?.(err);
  }

  // ── send helpers ───────────────────────────────────────────────────────

  private sendHello(): void {
    const token = typeof this.cfg.token === 'string' ? new TextEncoder().encode(this.cfg.token) : this.cfg.token;
    this.sendRaw({ type: 'hello', token }, 0);
    this.helloSentAt = this.networkTime;
    if (this.firstHelloAt < 0) this.firstHelloAt = this.helloSentAt;
  }

  private sendPing(now: number): void {
    this.sendRaw({ type: 'ping', token: BigInt(Math.round(now * 1_000_000)) }, 0);
    this.lastPingSentAt = now;
  }

  private sendJoin(): void {
    if (this.pendingRoomName === null) return;
    this.sendRaw({ type: 'joinRoom', name: this.pendingRoomName }, this.nextReliableSeq());
    this.joinSentAt = this.networkTime;
  }

  private nextReliableSeq(): number {
    this.reliableSeq = (this.reliableSeq + 1) >>> 0;
    if (this.reliableSeq === 0) this.reliableSeq = 1; // 0 is reserved for unreliable
    return this.reliableSeq;
  }

  /** Encode into the reused scratch buffer and transmit. */
  private sendRaw(msg: import('./types.js').TezMessage, seq: number): void {
    let len: number;
    try {
      len = encode(msg, seq, this.sendBuf);
    } catch (e) {
      this.emit('error', { error: e instanceof Error ? e : new Error(String(e)) });
      return;
    }
    if (seq !== 0) {
      if (msg.type === 'joinRoom' || msg.type === 'leaveRoom') {
        // A lost older room request resent after this one would undo it.
        for (const [old, pending] of this.pendingReliable) {
          if (pending.roomRequest) this.pendingReliable.delete(old);
        }
      }
      // Keep a copy for retransmission until the engine acks it.
      this.pendingReliable.set(seq, {
        data: this.sendBuf.slice(0, len),
        sentAt: this.networkTime,
        retries: 0,
        roomRequest: msg.type === 'joinRoom' || msg.type === 'leaveRoom',
      });
    }
    this.transmit(this.sendBuf.subarray(0, len));
  }

  private transmit(bytes: Uint8Array): void {
    try {
      this.transport.send(bytes);
      this.packetsOut++;
      this.bytesOut += bytes.length;
    } catch {
      this.sendErrors++;
    }
  }

  private log(message: string): void {
    if (this.cfg.debug) console.log(`[Tez] ${message}`);
  }
}

function nowSec(): number {
  return typeof performance !== 'undefined' ? performance.now() / 1000 : Date.now() / 1000;
}

/**
 * Parse a wire redirect addr `host:port` (IPv6 in brackets supported).
 * Returns null when it is not a usable host/port pair.
 */
export function parseTezAddr(addr: string): TezTransportTarget | null {
  if (!addr) return null;
  let host: string;
  let portStr: string;
  const v6 = /^\[(.+)\]:(\d+)$/.exec(addr);
  if (v6) {
    host = v6[1];
    portStr = v6[2];
  } else {
    const i = addr.lastIndexOf(':');
    if (i <= 0 || i === addr.length - 1) return null;
    host = addr.slice(0, i);
    portStr = addr.slice(i + 1);
  }
  if (!host || !/^\d+$/.test(portStr)) return null;
  const port = Number(portStr);
  if (port < 1 || port > 65535) return null;
  return { host, port, addr };
}

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder('utf-8');

function utf8(s: string): Uint8Array {
  return utf8Enc.encode(s);
}

function fromUtf8(bytes: Uint8Array): string {
  return utf8Dec.decode(bytes);
}
