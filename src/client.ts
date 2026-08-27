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
import type { TezTransport } from './transport.js';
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
  /** Reliable retransmission cadence (matches the engine's). Default 200 ms. */
  retransmitIntervalMs?: number;
  /** Reliable retransmission budget per message. Default 8. */
  maxRetransmits?: number;
  /** Log connect/disconnect/error transitions. */
  debug?: boolean;
}

export interface TezClientEvents extends Record<string, unknown> {
  connected: { peerId: PeerId; tickRate: number };
  joinSucceeded: { room: RoomId; name: string };
  joinFailed: { name: string };
  leftRoom: { room: RoomId; name: string };
  disconnected: { reason: TezDisconnectReason; detail?: string };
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
};

const TIMER_INTERVAL_MS = 50;

export class TezClient extends Emitter<TezClientEvents> {
  /** Snapshot mirror of the current room's players. */
  readonly world = new TezWorldMirror();
  /** Optional local-player movement predictor. */
  readonly predictor = new TezLocalPredictor();

  private readonly cfg: Required<Omit<TezClientConfig, 'room' | 'debug'>> & {
    room?: string;
    debug: boolean;
  };
  private readonly transport: TezTransport;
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

  private connectResolve: ((v: { peerId: PeerId; tickRate: number }) => void) | null = null;
  private connectReject: ((e: Error) => void) | null = null;
  private joinResolve: ((room: RoomId) => void) | null = null;
  private joinReject: ((e: Error) => void) | null = null;

  private _peerId: PeerId = 0;
  private _tickRate = 0;
  private _rttMs = 0;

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

    this.transport.onDatagram((data, len) => this.onDatagram(data, len));
    this.transport.onClose((err) => {
      if (this.running) this.failInternal(TezDisconnectReason.TransportError, err?.message ?? 'transport closed');
    });

    try {
      await this.transport.connect();
    } catch (e) {
      this.state = TezClientState.Disconnected;
      this.running = false;
      throw e instanceof Error ? e : new Error(String(e));
    }

    this.sendHello();
    this.timer = setInterval(() => this.runTimers(), TIMER_INTERVAL_MS);

    return new Promise((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
    });
  }

  /** Join (or create) a room by name. Resolves with the engine room id. */
  async joinRoom(name: string): Promise<RoomId> {
    if (this.state < TezClientState.Connected) {
      throw new Error('joinRoom() before connect() completed');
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
    if (this.state < TezClientState.Connected || this.joinedRoomId === 0) return;
    this.sendRaw({ type: 'leaveRoom' }, this.nextReliableSeq());

    const room = this.joinedRoomId;
    const name = this.joinedRoomName ?? '';
    this.joinedRoomId = 0;
    this.joinedRoomName = null;
    this.pendingRoomName = null;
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
    if (this.state < TezClientState.Connected) return;
    const vel = typeof a === 'number' ? { x: a, y: b } : a;
    const facing = typeof a === 'number' ? (c as number) : b;
    this.sendRaw({ type: 'input', vel, facing }, 0);
  }

  /** Reliable gameplay action (fire, cast, interact...). Relayed to the room except the sender. */
  sendAction(kind: number, target: PeerId): void {
    if (this.state < TezClientState.JoinedRoom) return;
    this.sendRaw({ type: 'action', actionKind: kind, target }, this.nextReliableSeq());
  }

  /** Reliable chat. The relay excludes the sender — echo locally if needed. */
  sendChat(text: string): void {
    if (this.state < TezClientState.JoinedRoom) return;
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
    if (this.state < TezClientState.JoinedRoom) return;
    this.sendRaw(
      { type: 'custom', customKind: kind, data: utf8(JSON.stringify(payload)) },
      this.nextReliableSeq(),
    );
  }

  /** Reliable binary payload for the room (native Custom message). */
  sendBinaryData(kind: number, bytes: Uint8Array): void {
    if (this.state < TezClientState.JoinedRoom) return;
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

    if (seq !== 0) {
      this.ackTracker.observe(seq);
      const ack = this.ackTracker.ack();
      if (ack) this.sendRaw({ type: 'ack', seq: ack.seq, bitmask: ack.bitmask }, 0);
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
        this.emit('pong', { rttMs: this._rttMs });
        break;
      }
      case 'ack':
        // The engine acked one of our reliable sends — clear covered ones.
        for (const pendingSeq of [...this.pendingReliable.keys()]) {
          if (isAcked(msg.seq, msg.bitmask, pendingSeq)) this.pendingReliable.delete(pendingSeq);
        }
        break;
      default:
        break; // Hello/JoinRoom/etc. are client->server only; ignore.
    }
  }

  private handleWelcome(peerId: PeerId, tickRate: number, now: number): void {
    if (this.state !== TezClientState.Connecting) return; // re-handshake echo
    this._peerId = peerId;
    this._tickRate = tickRate;
    this.lastServerPacketAt = now;
    this.state = TezClientState.Connected;
    this.log(`connected as peer ${peerId} (tick rate ${tickRate}/s)`);

    const resolve = this.connectResolve;
    this.connectResolve = null;
    this.connectReject = null;
    resolve?.({ peerId, tickRate });
    this.emit('connected', { peerId, tickRate });

    if (this.pendingRoomName !== null) this.sendJoin();
  }

  private handleRoomJoined(room: RoomId): void {
    const name = this.pendingRoomName ?? '';
    this.joinedRoomId = room;
    this.joinedRoomName = name;
    this.pendingRoomName = null;
    this.joinSentAt = -1;
    this.joinAttemptCount = 0;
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
        try {
          this.emit('data', {
            peer: ev.peer,
            kind: ev.customKind,
            payload: JSON.parse(fromUtf8(ev.data)),
          });
        } catch {
          this.emit('binaryData', { peer: ev.peer, kind: ev.customKind, bytes: ev.data });
        }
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

    if (this.state < TezClientState.Connected) return;

    if (now - this.lastServerPacketAt > this.cfg.serverSilenceTimeoutMs / 1000) {
      this.failInternal(
        TezDisconnectReason.ServerSilence,
        `no packets for ${Math.round(this.cfg.serverSilenceTimeoutMs / 1000)}s`,
      );
      return;
    }

    if (now - this.lastPingSentAt >= this.cfg.pingIntervalMs / 1000) this.sendPing(now);

    // Join watchdog: the server answers JoinRoom with RoomJoined and
    // silently rejects full rooms.
    if (
      this.pendingRoomName !== null &&
      this.joinedRoomId === 0 &&
      this.joinSentAt > 0 &&
      now - this.joinSentAt >= this.cfg.joinTimeoutMs / 1000
    ) {
      this.joinAttemptCount++;
      if (this.joinAttemptCount >= this.cfg.joinAttempts) {
        const name = this.pendingRoomName;
        this.pendingRoomName = null;
        this.joinSentAt = -1;
        this.failJoin(new Error(`join timed out after ${this.cfg.joinAttempts} attempts`));
        this.emit('joinFailed', { name });
      } else {
        this.sendJoin();
      }
    }

    // Reliable retransmission until the engine's Ack covers the message.
    if (this.pendingReliable.size > 0) {
      for (const [seq, pending] of this.pendingReliable) {
        if (now - pending.sentAt < this.cfg.retransmitIntervalMs / 1000) continue;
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
      // Keep a copy for retransmission until the engine acks it.
      this.pendingReliable.set(seq, { data: this.sendBuf.slice(0, len), sentAt: this.networkTime, retries: 0 });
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

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder('utf-8');

function utf8(s: string): Uint8Array {
  return utf8Enc.encode(s);
}

function fromUtf8(bytes: Uint8Array): string {
  return utf8Dec.decode(bytes);
}
