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

/** 3D vector for positions, velocities, and scale in 3D space. */
export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Quaternion for 3D rotation (avoids gimbal lock). */
export interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export const VEC2_ZERO: Readonly<Vec2> = Object.freeze({ x: 0, y: 0 });
export const VEC3_ZERO: Readonly<Vec3> = Object.freeze({ x: 0, y: 0, z: 0 });
export const VEC3_ONE: Readonly<Vec3> = Object.freeze({ x: 1, y: 1, z: 1 });
export const QUAT_IDENTITY: Readonly<Quat> = Object.freeze({ x: 0, y: 0, z: 0, w: 1 });

/** Field mask: position (x, y) changed. */
export const F_POS = 0b0000_0001;
/** Field mask: velocity (x, y) changed. */
export const F_VEL = 0b0000_0010;
/** Field mask: facing angle changed. */
export const F_FACING = 0b0000_0100;
/** Field mask: 3D position (x, y, z) changed. */
export const F_POS3D = 0b0000_1000;
/** Field mask: 3D velocity (x, y, z) changed. */
export const F_VEL3D = 0b0001_0000;
/** Field mask: 3D rotation (quaternion) changed. */
export const F_ROTATION = 0b0010_0000;
/** Field mask: scale changed. */
export const F_SCALE = 0b0100_0000;
/** Every field — full snapshots (e.g. right after a join). */
export const F_ALL = F_POS | F_VEL | F_FACING | F_POS3D | F_VEL3D | F_ROTATION | F_SCALE;

/** The per-player part of a state delta: dirty mask + changed fields. */
export interface PlayerDelta {
  peer: PeerId;
  mask: number;
  pos?: Vec2;
  vel?: Vec2;
  facing?: number;
  pos3d?: Vec3;
  vel3d?: Vec3;
  rotation?: Quat;
  scale?: Vec3;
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
  | { type: 'roomRedirect'; addr: string }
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
 * (mirrors `PlayerState::spawn`). Returns 2D position (XZ plane).
 */
export function spawnPosition(peer: PeerId): Vec2 {
  return { x: (peer % 32) * 4, y: (Math.floor(peer / 32) % 32) * 4 };
}

/**
 * Deterministic 3D spawn point (mirrors `PlayerState::spawn` → pos3d).
 * Maps the 2D grid onto the XZ plane (y = 0).
 */
export function spawnPosition3d(peer: PeerId): Vec3 {
  const p2 = spawnPosition(peer);
  return { x: p2.x, y: 0, z: p2.y };
}

/** Create a quaternion from euler angles (pitch, yaw, roll) in radians. */
export function quatFromEuler(pitch: number, yaw: number, roll: number): Quat {
  const sp = Math.sin(pitch * 0.5), cp = Math.cos(pitch * 0.5);
  const sy = Math.sin(yaw * 0.5), cy = Math.cos(yaw * 0.5);
  const sr = Math.sin(roll * 0.5), cr = Math.cos(roll * 0.5);
  return {
    x: cr * sp * cy + sr * cp * sy,
    y: cr * cp * sy - sr * sp * cy,
    z: sr * cp * cy - cr * sp * sy,
    w: cr * cp * cy + sr * sp * sy,
  };
}

/**
 * Client lifecycle states, mirroring the Rust `ClientPhase` ordering:
 * the transient redirect/reconnect phases sit *below* `Connected` so all
 * `state >= Connected` send-gates keep gameplay traffic off a torn-down
 * session (parity with `tez-client::driver`). Numeric values changed in
 * 0.1.13 — always compare by name, never by number.
 */
export enum TezClientState {
  Idle = 0,
  Connecting = 1,
  /** RoomRedirect received; the transport is rebounding to the new node. */
  Redirecting = 2,
  /** Connection lost; waiting out the reconnect backoff before re-handshake. */
  Reconnecting = 3,
  Connected = 4,
  JoinedRoom = 5,
  Disconnected = 6,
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
  /** Too many redirect hops in a row (mirrors Rust `RedirectLoop`). */
  RedirectLoop = 4,
  /** The reconnect attempt budget was exhausted. */
  ReconnectFailed = 5,
  /** The transport cannot rebind to a redirect target (and no bridge repoint). */
  RedirectUnsupported = 6,
}
