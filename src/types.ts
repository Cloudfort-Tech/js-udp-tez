/**
 * Shared value types of the Tez wire protocol.
 * Mirrors `tez-core::types`, `tez-core::delta` and `tez-core::event`.
 */

/** 32-bit peer identifier assigned by the engine at handshake. */
export type PeerId = number;
/** 32-bit room identifier assigned by the engine at join. */
export type RoomId = number;

/** 2D vector used for positions and velocities. */
export interface Vec2 {
  x: number;
  y: number;
}

export const VEC2_ZERO: Readonly<Vec2> = Object.freeze({ x: 0, y: 0 });

/** Field mask: position (x, y) changed. */
export const F_POS = 0b001;
/** Field mask: velocity (x, y) changed. */
export const F_VEL = 0b010;
/** Field mask: facing angle changed. */
export const F_FACING = 0b100;
/** Every field — full snapshots (e.g. right after a join). */
export const F_ALL = F_POS | F_VEL | F_FACING;

/** The per-player part of a state delta: dirty mask + changed fields. */
export interface PlayerDelta {
  peer: PeerId;
  mask: number;
  pos?: Vec2;
  vel?: Vec2;
  facing?: number;
}

/** One broadcast unit: the tick plus every per-player change of that tick. */
export interface Snapshot {
  tick: number;
  deltas: PlayerDelta[];
}

/** Why a player left a room. */
export enum LeaveReason {
  Voluntary = 0,
  Timeout = 1,
}

/** Typed game events relayed by the engine to room members. */
export type TezGameEvent =
  | { kind: 'joined'; peer: PeerId; room: RoomId }
  | { kind: 'left'; peer: PeerId; room: RoomId; reason: LeaveReason }
  | { kind: 'action'; peer: PeerId; room: RoomId; actionKind: number; target: PeerId }
  | { kind: 'chat'; peer: PeerId; room: RoomId; text: string }
  | { kind: 'custom'; peer: PeerId; room: RoomId; customKind: number; data: Uint8Array };

/** Every message that can cross the wire. */
export type TezMessage =
  | { type: 'hello'; token: Uint8Array }
  | { type: 'welcome'; peerId: PeerId; tickRate: number }
  | { type: 'joinRoom'; name: string }
  | { type: 'roomJoined'; room: RoomId }
  | { type: 'leaveRoom' }
  | { type: 'input'; vel: Vec2; facing: number }
  | { type: 'action'; actionKind: number; target: PeerId }
  | { type: 'chat'; text: string }
  | { type: 'custom'; customKind: number; data: Uint8Array }
  | { type: 'stateDelta'; snapshot: Snapshot }
  | { type: 'event'; event: TezGameEvent }
  | { type: 'ping'; token: bigint }
  | { type: 'pong'; token: bigint }
  | { type: 'ack'; seq: number; bitmask: number };

/** A successfully decoded datagram. */
export interface Decoded {
  seq: number;
  msg: TezMessage;
}

/** Decode failure reasons — one-to-one with the Rust `CodecError`. */
export type TezDecodeErrorCode =
  | 'TooShort'
  | 'BadMagic'
  | 'UnsupportedVersion'
  | 'UnknownMessageType'
  | 'UnknownEventKind'
  | 'Truncated'
  | 'TrailingBytes'
  | 'InvalidUtf8';

export class TezDecodeError extends Error {
  readonly code: TezDecodeErrorCode;
  readonly detail?: number;

  constructor(code: TezDecodeErrorCode, detail?: number) {
    super(detail !== undefined ? `${code}(${detail})` : code);
    this.name = 'TezDecodeError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Deterministic spawn point the server derives from the peer id
 * (mirrors `PlayerState::spawn`).
 */
export function spawnPosition(peer: PeerId): Vec2 {
  return { x: (peer % 32) * 4, y: (Math.floor(peer / 32) % 32) * 4 };
}

/** Client lifecycle states. */
export enum TezClientState {
  Idle = 0,
  Connecting = 1,
  Connected = 2,
  JoinedRoom = 3,
  Disconnected = 4,
}

/** Why a client disconnected. */
export enum TezDisconnectReason {
  /** Local disposal or an explicit disconnect call. */
  Requested = 0,
  /** No Welcome arrived within the handshake timeout. */
  HandshakeTimeout = 1,
  /** The server went silent past the configured window. */
  ServerSilence = 2,
  /** The transport raised a fatal error. */
  TransportError = 3,
}
