/**
 * Tez wire codec — bit-exact port of `tez-core::protocol`.
 *
 * ```text
 * +--------+---------+----------+----------+-------------+
 * | magic  | version | msg_type |   seq    |   payload   |
 * | u16 LE | u8      | u8       | u32 LE   | variable    |
 * +--------+---------+----------+----------+-------------+
 * ```
 *
 * `seq` is 0 for unreliable messages; nonzero sequence numbers belong to
 * the reliable channel and are acknowledged with `Ack`.
 *
 * The encoder writes into a caller-provided buffer (zero allocation on the
 * hot path); the decoder validates exactly like the Rust implementation:
 * bad magic, unsupported version, truncation, trailing bytes and invalid
 * UTF-8 are all rejected.
 */

import {
  Decoded,
  F_ALL,
  F_FACING,
  F_POS,
  F_POS3D,
  F_ROTATION,
  F_SCALE,
  F_VEL,
  F_VEL3D,
  LeaveReason,
  PlayerDelta,
  TezDecodeError,
  TezGameEvent,
  TezMessage,
} from './types.js';

export const MAGIC = 0x07e2;
/// Current wire version. v2 adds RoomRedirect for clustering;
/// decoders stay backward-compatible with v1 payloads.
export const VERSION = 2;
/// Oldest wire version this codec still accepts.
export const MIN_VERSION = 1;
export const HEADER_LEN = 8;
/** Safe default datagram size; fits comfortably under typical MTUs. */
export const MAX_PACKET = 1200;
/** How far back the ack bitmask reaches. */
export const ACK_WINDOW = 32;

const T_HELLO = 0;
const T_WELCOME = 1;
const T_JOIN_ROOM = 2;
const T_ROOM_JOINED = 3;
const T_LEAVE_ROOM = 4;
const T_INPUT = 5;
const T_ACTION = 6;
const T_STATE_DELTA = 7;
const T_EVENT = 8;
const T_PING = 9;
const T_PONG = 10;
const T_ACK = 11;
const T_CHAT = 12;
const T_CUSTOM = 13;
const T_ROOM_REDIRECT = 14;

const EV_JOINED = 0;
const EV_LEFT = 1;
const EV_ACTION = 2;
const EV_CHAT = 3;
const EV_CUSTOM = 4;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

// ── writer ───────────────────────────────────────────────────────────────

class Writer {
  constructor(
    private buf: Uint8Array,
    private view: DataView,
  ) {}
  p = 0;

  private need(n: number): void {
    if (this.p + n > this.buf.length) {
      throw new RangeError(`tez encode overflow: need ${this.p + n}, have ${this.buf.length}`);
    }
  }
  u8(v: number): void {
    this.need(1);
    this.buf[this.p++] = v;
  }
  u16(v: number): void {
    this.need(2);
    this.view.setUint16(this.p, v, true);
    this.p += 2;
  }
  u32(v: number): void {
    this.need(4);
    this.view.setUint32(this.p, v >>> 0, true);
    this.p += 4;
  }
  u64(v: bigint): void {
    this.need(8);
    this.view.setBigUint64(this.p, BigInt.asUintN(64, v), true);
    this.p += 8;
  }
  f32(v: number): void {
    this.need(4);
    this.view.setFloat32(this.p, v, true);
    this.p += 4;
  }
  vec2(x: number, y: number): void {
    this.f32(x);
    this.f32(y);
  }
  vec3(x: number, y: number, z: number): void {
    this.f32(x);
    this.f32(y);
    this.f32(z);
  }
  quat(x: number, y: number, z: number, w: number): void {
    this.f32(x);
    this.f32(y);
    this.f32(z);
    this.f32(w);
  }
  bytes16(data: Uint8Array): void {
    if (data.length > 0xffff) {
      throw new RangeError(`tez bytes16 too long: ${data.length}`);
    }
    this.u16(data.length);
    this.need(data.length);
    this.buf.set(data, this.p);
    this.p += data.length;
  }
  str16(s: string): void {
    // Fast path for ASCII; falls back to an allocation for multi-byte text.
    if (s.length < 0x8000 && isAscii(s)) {
      this.u16(s.length);
      this.need(s.length);
      for (let i = 0; i < s.length; i++) this.buf[this.p + i] = s.charCodeAt(i);
      this.p += s.length;
      return;
    }
    this.bytes16(utf8Encoder.encode(s));
  }
}

function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

// ── reader ───────────────────────────────────────────────────────────────

class Reader {
  p = 0;
  constructor(
    private buf: Uint8Array,
    private view: DataView,
    private len: number,
  ) {}

  private need(n: number): void {
    if (this.p + n > this.len) throw new TezDecodeError('Truncated');
  }
  u8(): number {
    this.need(1);
    return this.buf[this.p++];
  }
  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.p, true);
    this.p += 2;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.p, true);
    this.p += 4;
    return v;
  }
  u64(): bigint {
    this.need(8);
    const v = this.view.getBigUint64(this.p, true);
    this.p += 8;
    return v;
  }
  f32(): number {
    this.need(4);
    const v = this.view.getFloat32(this.p, true);
    this.p += 4;
    return v;
  }
  vec2(): { x: number; y: number } {
    const x = this.f32();
    const y = this.f32();
    return { x, y };
  }
  vec3(): { x: number; y: number; z: number } {
    const x = this.f32();
    const y = this.f32();
    const z = this.f32();
    return { x, y, z };
  }
  quat(): { x: number; y: number; z: number; w: number } {
    const x = this.f32();
    const y = this.f32();
    const z = this.f32();
    const w = this.f32();
    return { x, y, z, w };
  }
  bytes16(): Uint8Array {
    const len = this.u16();
    this.need(len);
    // Copy out: the inbound buffer is reused by transports.
    const v = this.buf.slice(this.p, this.p + len);
    this.p += len;
    return v;
  }
  str16(): string {
    const len = this.u16();
    this.need(len);
    let s: string;
    try {
      s = utf8Decoder.decode(this.buf.subarray(this.p, this.p + len));
    } catch {
      throw new TezDecodeError('InvalidUtf8');
    }
    this.p += len;
    return s;
  }
}

// ── public codec ─────────────────────────────────────────────────────────

/**
 * Encode `msg` with the given sequence number into `out` and return the
 * number of bytes written. `out` should normally be `MAX_PACKET` bytes.
 */
export function encode(msg: TezMessage, seq: number, out: Uint8Array): number {
  const w = new Writer(out, new DataView(out.buffer, out.byteOffset, out.byteLength));
  w.u16(MAGIC);
  w.u8(VERSION);
  w.u8(msgTypeOf(msg));
  w.u32(seq);

  switch (msg.type) {
    case 'hello':
      w.bytes16(msg.token);
      break;
    case 'welcome':
      w.u32(msg.peerId);
      w.u8(msg.tickRate);
      break;
    case 'joinRoom':
      w.str16(msg.name);
      break;
    case 'roomJoined':
      w.u32(msg.room);
      break;
    case 'roomRedirect':
      w.str16(msg.addr);
      break;
    case 'leaveRoom':
      break;
    case 'input':
      w.vec2(msg.vel.x, msg.vel.y);
      w.f32(msg.facing);
      break;
    case 'action':
      w.u16(msg.actionKind);
      w.u32(msg.target);
      break;
    case 'chat':
      w.str16(msg.text);
      break;
    case 'custom':
      w.u16(msg.customKind);
      w.bytes16(msg.data);
      break;
    case 'stateDelta': {
      const snap = msg.snapshot;
      w.u32(snap.tick);
      w.u16(snap.deltas.length);
      for (const d of snap.deltas) {
        w.u32(d.peer);
        w.u8(d.mask);
        if (d.pos) w.vec2(d.pos.x, d.pos.y);
        if (d.vel) w.vec2(d.vel.x, d.vel.y);
        if (d.facing !== undefined) w.f32(d.facing);
        if (d.pos3d) w.vec3(d.pos3d.x, d.pos3d.y, d.pos3d.z);
        if (d.vel3d) w.vec3(d.vel3d.x, d.vel3d.y, d.vel3d.z);
        if (d.rotation) w.quat(d.rotation.x, d.rotation.y, d.rotation.z, d.rotation.w);
        if (d.scale) w.vec3(d.scale.x, d.scale.y, d.scale.z);
      }
      break;
    }
    case 'event':
      encodeEvent(w, msg.event);
      break;
    case 'ping':
      w.u64(msg.token);
      break;
    case 'pong':
      w.u64(msg.token);
      break;
    case 'ack':
      w.u32(msg.seq);
      w.u32(msg.bitmask);
      break;
  }
  return w.p;
}

/**
 * Decode a datagram. Rejects bad magic, unknown versions, truncated
 * payloads, and trailing bytes — exactly like the Rust engine.
 */
export function decode(buf: Uint8Array, len: number = buf.length): Decoded {
  if (len < HEADER_LEN) throw new TezDecodeError('TooShort');
  const view = new DataView(buf.buffer, buf.byteOffset, len);
  const r = new Reader(buf, view, len);

  if (r.u16() !== MAGIC) throw new TezDecodeError('BadMagic');
  const version = r.u8();
  if (version < MIN_VERSION || version > VERSION) throw new TezDecodeError('UnsupportedVersion', version);
  const msgType = r.u8();
  const seq = r.u32();

  let msg: TezMessage;
  switch (msgType) {
    case T_HELLO:
      msg = { type: 'hello', token: r.bytes16() };
      break;
    case T_WELCOME:
      msg = { type: 'welcome', peerId: r.u32(), tickRate: r.u8() };
      break;
    case T_JOIN_ROOM:
      msg = { type: 'joinRoom', name: r.str16() };
      break;
    case T_ROOM_JOINED:
      msg = { type: 'roomJoined', room: r.u32() };
      break;
    case T_ROOM_REDIRECT:
      msg = { type: 'roomRedirect', addr: r.str16() };
      break;
    case T_LEAVE_ROOM:
      msg = { type: 'leaveRoom' };
      break;
    case T_INPUT:
      msg = { type: 'input', vel: r.vec2(), facing: r.f32() };
      break;
    case T_ACTION:
      msg = { type: 'action', actionKind: r.u16(), target: r.u32() };
      break;
    case T_CHAT:
      msg = { type: 'chat', text: r.str16() };
      break;
    case T_CUSTOM:
      msg = { type: 'custom', customKind: r.u16(), data: r.bytes16() };
      break;
    case T_STATE_DELTA: {
      const tick = r.u32();
      const count = r.u16();
      const deltas: PlayerDelta[] = new Array(count);
      for (let i = 0; i < count; i++) {
        const peer = r.u32();
        const mask = r.u8();
        const pos = mask & F_POS ? r.vec2() : undefined;
        const vel = mask & F_VEL ? r.vec2() : undefined;
        const facing = mask & F_FACING ? r.f32() : undefined;
        const pos3d = mask & F_POS3D ? r.vec3() : undefined;
        const vel3d = mask & F_VEL3D ? r.vec3() : undefined;
        const rotation = mask & F_ROTATION ? r.quat() : undefined;
        const scale = mask & F_SCALE ? r.vec3() : undefined;
        if (mask & ~F_ALL) throw new TezDecodeError('UnknownMessageType', msgType);
        deltas[i] = { peer, mask, pos, vel, facing, pos3d, vel3d, rotation, scale };
      }
      msg = { type: 'stateDelta', snapshot: { tick, deltas } };
      break;
    }
    case T_EVENT:
      msg = { type: 'event', event: decodeEvent(r) };
      break;
    case T_PING:
      msg = { type: 'ping', token: r.u64() };
      break;
    case T_PONG:
      msg = { type: 'pong', token: r.u64() };
      break;
    case T_ACK:
      msg = { type: 'ack', seq: r.u32(), bitmask: r.u32() };
      break;
    default:
      throw new TezDecodeError('UnknownMessageType', msgType);
  }

  if (r.p !== len) throw new TezDecodeError('TrailingBytes');
  return { seq, msg };
}

function msgTypeOf(msg: TezMessage): number {
  switch (msg.type) {
    case 'hello':
      return T_HELLO;
    case 'welcome':
      return T_WELCOME;
    case 'joinRoom':
      return T_JOIN_ROOM;
    case 'roomJoined':
      return T_ROOM_JOINED;
    case 'roomRedirect':
      return T_ROOM_REDIRECT;
    case 'leaveRoom':
      return T_LEAVE_ROOM;
    case 'input':
      return T_INPUT;
    case 'action':
      return T_ACTION;
    case 'chat':
      return T_CHAT;
    case 'custom':
      return T_CUSTOM;
    case 'stateDelta':
      return T_STATE_DELTA;
    case 'event':
      return T_EVENT;
    case 'ping':
      return T_PING;
    case 'pong':
      return T_PONG;
    case 'ack':
      return T_ACK;
  }
}

function encodeEvent(w: Writer, ev: TezGameEvent): void {
  switch (ev.kind) {
    case 'joined':
      w.u8(EV_JOINED);
      w.u32(ev.peer);
      w.u32(ev.room);
      break;
    case 'left':
      w.u8(EV_LEFT);
      w.u32(ev.peer);
      w.u32(ev.room);
      w.u8(ev.reason);
      break;
    case 'action':
      w.u8(EV_ACTION);
      w.u32(ev.peer);
      w.u32(ev.room);
      w.u16(ev.actionKind);
      w.u32(ev.target);
      break;
    case 'chat':
      w.u8(EV_CHAT);
      w.u32(ev.peer);
      w.u32(ev.room);
      w.str16(ev.text);
      break;
    case 'custom':
      w.u8(EV_CUSTOM);
      w.u32(ev.peer);
      w.u32(ev.room);
      w.u16(ev.customKind);
      w.bytes16(ev.data);
      break;
  }
}

function decodeEvent(r: Reader): TezGameEvent {
  const kind = r.u8();
  switch (kind) {
    case EV_JOINED:
      return { kind: 'joined', peer: r.u32(), room: r.u32() };
    case EV_LEFT: {
      const peer = r.u32();
      const room = r.u32();
      const reason = r.u8() === 0 ? LeaveReason.Voluntary : LeaveReason.Timeout;
      return { kind: 'left', peer, room, reason };
    }
    case EV_ACTION: {
      const peer = r.u32();
      const room = r.u32();
      const actionKind = r.u16();
      const target = r.u32();
      return { kind: 'action', peer, room, actionKind, target };
    }
    case EV_CHAT: {
      const peer = r.u32();
      const room = r.u32();
      const text = r.str16();
      return { kind: 'chat', peer, room, text };
    }
    case EV_CUSTOM: {
      const peer = r.u32();
      const room = r.u32();
      const customKind = r.u16();
      const data = r.bytes16();
      return { kind: 'custom', peer, room, customKind, data };
    }
    default:
      throw new TezDecodeError('UnknownEventKind', kind);
  }
}

/** Whether `seq` is covered by an ack of `(ackSeq, bitmask)`. */
export function isAcked(ackSeq: number, bitmask: number, seq: number): boolean {
  if (bitmask === 0) return false;
  const bit = (ackSeq - seq) >>> 0;
  return bit < ACK_WINDOW && (bitmask & (1 << bit)) !== 0;
}
