/**
 * Client-side mirror of the authoritative room state — the exact state
 * model the Tez engine simulates (planar position, velocity, facing,
 * plus 3D position, velocity, rotation and scale).
 * Includes receive-timestamped interpolation buffers so renderers of any
 * dimension (2D, 3D, VR) can sample smooth poses between snapshots.
 *
 * 2D games typically use the planar (x, y) pair and `facing`; 3D/VR
 * games use pos3d, vel3d, rotation (quaternion) and scale.
 */

import {
  F_ALL,
  VEC3_ONE,
  VEC3_ZERO,
  QUAT_IDENTITY,
  type PlayerDelta,
  type Quat,
  type Vec2,
  type Vec3,
  spawnPosition,
  spawnPosition3d,
} from './types.js';

interface Sample {
  time: number; // seconds on the client network clock
  x: number;
  y: number;
  facing: number;
  // 3D fields
  x3: number;
  y3: number;
  z3: number;
  // rotation as quaternion
  rx: number;
  ry: number;
  rz: number;
  rw: number;
  // scale
  sx: number;
  sy: number;
  sz: number;
}

const BUFFER_SIZE = 32;
/** Ticks further back than this mean the server's counter restarted. */
const MAX_LATE_TICKS = 300;

/** Whether `tick` is a late (reordered) one relative to `reference`; wrap-safe. */
function isOlderTick(tick: number, reference: number): boolean {
  const behind = (reference - tick) | 0;
  return behind > 0 && behind <= MAX_LATE_TICKS;
}

export class TezPlayerView {
  /**
   * Positions jumping farther than this between consecutive samples (join
   * spawns, backpressure resyncs) reset the interpolation history so we
   * never sweep across a discontinuity.
   */
  static readonly TELEPORT_DISTANCE = 25;

  readonly peerId: number;
  /** 2D position (for 2D games). */
  position: Vec2;
  /** 2D velocity (for 2D games). */
  velocity: Vec2 = { x: 0, y: 0 };
  /** 2D facing angle in radians (for 2D games). */
  facing = 0;
  /** 3D position (for 3D games). */
  position3d: Vec3 = { ...VEC3_ZERO };
  /** 3D velocity (for 3D games). */
  velocity3d: Vec3 = { ...VEC3_ZERO };
  /** 3D rotation as quaternion (for 3D games). */
  rotation: Quat = { ...QUAT_IDENTITY };
  /** Scale (uniform or per-axis). */
  scale: Vec3 = { ...VEC3_ONE };
  lastTick = 0;
  /** True once at least one full (F_ALL) snapshot has been applied. */
  hasFullSnapshot = false;

  /** Tick that last wrote each field, in mask-bit order. */
  private readonly fieldTicks = [0, 0, 0, 0, 0, 0, 0];
  private buf: Sample[] = new Array(BUFFER_SIZE);
  private start = 0;
  private count = 0;

  constructor(peerId: number, initialPosition?: Vec2) {
    this.peerId = peerId;
    const sp2 = initialPosition ?? spawnPosition(peerId);
    this.position = sp2;
    this.position3d = spawnPosition3d(peerId);
  }

  /** Apply one decoded delta; `now` is the network-clock receive time (s). */
  applyDelta(delta: PlayerDelta, tick: number, now: number): void {
    // UDP reorders: a late snapshot must not roll back newer state, but the
    // fields nothing newer has touched are still worth taking.
    const late = isOlderTick(tick, this.lastTick);
    let changed = !late;
    const take = (field: number): boolean => {
      if (late && isOlderTick(tick, this.fieldTicks[field])) return false;
      this.fieldTicks[field] = tick;
      changed = true;
      return true;
    };
    if (delta.pos && take(0)) this.position = delta.pos;
    if (delta.vel && take(1)) this.velocity = delta.vel;
    if (delta.facing !== undefined && take(2)) this.facing = delta.facing;
    if (delta.pos3d && take(3)) this.position3d = delta.pos3d;
    if (delta.vel3d && take(4)) this.velocity3d = delta.vel3d;
    if (delta.rotation && take(5)) this.rotation = delta.rotation;
    if (delta.scale && take(6)) this.scale = delta.scale;
    if (!changed) return;
    if (!late) this.lastTick = tick;
    if (delta.mask === F_ALL) this.hasFullSnapshot = true;

    // Discontinuities are detected by 2D distance: a big jump wipes history.
    if (this.count > 0) {
      const last = this.at(this.count - 1);
      const dx = this.position.x - last.x;
      const dy = this.position.y - last.y;
      const t = TezPlayerView.TELEPORT_DISTANCE;
      if (dx * dx + dy * dy > t * t) {
        this.start = 0;
        this.count = 0;
      }
    }

    const end = (this.start + this.count) % BUFFER_SIZE;
    this.buf[end] = {
      time: now,
      x: this.position.x,
      y: this.position.y,
      facing: this.facing,
      x3: this.position3d.x,
      y3: this.position3d.y,
      z3: this.position3d.z,
      rx: this.rotation.x,
      ry: this.rotation.y,
      rz: this.rotation.z,
      rw: this.rotation.w,
      sx: this.scale.x,
      sy: this.scale.y,
      sz: this.scale.z,
    };
    if (this.count === BUFFER_SIZE) {
      this.start = (this.start + 1) % BUFFER_SIZE;
    } else {
      this.count++;
    }
  }

  private at(i: number): Sample {
    return this.buf[(this.start + i) % BUFFER_SIZE];
  }

  /** Number of buffered samples (debug/testing). */
  get sampleCount(): number {
    return this.count;
  }

  /**
   * Interpolated 2D pose at `renderTime` (seconds, same clock as the receive
   * timestamps). Before/after the buffered range the pose clamps to the
   * oldest/newest sample, extrapolating at most `maxExtrapolation` seconds
   * along the last known velocity.
   */
  sampleInterpolated(
    renderTime: number,
    maxExtrapolation: number,
    out: { pos: Vec2; facing: number },
  ): void {
    if (this.count === 0) {
      out.pos = this.position;
      out.facing = this.facing;
      return;
    }

    const newest = this.at(this.count - 1);
    if (renderTime >= newest.time) {
      const ahead = Math.min(renderTime - newest.time, maxExtrapolation);
      out.pos = { x: newest.x + this.velocity.x * ahead, y: newest.y + this.velocity.y * ahead };
      out.facing = newest.facing;
      return;
    }

    const oldest = this.at(0);
    if (renderTime <= oldest.time) {
      out.pos = { x: oldest.x, y: oldest.y };
      out.facing = oldest.facing;
      return;
    }

    // Walk from newest back to find the bracketing pair.
    for (let i = this.count - 1; i > 0; i--) {
      const s1 = this.at(i);
      const s0 = this.at(i - 1);
      if (renderTime >= s0.time && renderTime <= s1.time) {
        const span = s1.time - s0.time;
        const t = span > 0 ? (renderTime - s0.time) / span : 1;
        out.pos = { x: s0.x + (s1.x - s0.x) * t, y: s0.y + (s1.y - s0.y) * t };
        out.facing = lerpAngle(s0.facing, s1.facing, t);
        return;
      }
    }

    out.pos = { x: newest.x, y: newest.y };
    out.facing = newest.facing;
  }

  /**
   * Interpolated 3D pose at `renderTime`. Clamps to the oldest/newest
   * sample outside the buffered range; extrapolates position along
   * velocity3d up to `maxExtrapolation` seconds. Rotation is slerped.
   */
  sampleInterpolated3d(
    renderTime: number,
    maxExtrapolation: number,
    out: { pos: Vec3; rotation: Quat; scale: Vec3 },
  ): void {
    if (this.count === 0) {
      out.pos = { ...this.position3d };
      out.rotation = { ...this.rotation };
      out.scale = { ...this.scale };
      return;
    }

    const newest = this.at(this.count - 1);
    if (renderTime >= newest.time) {
      const ahead = Math.min(renderTime - newest.time, maxExtrapolation);
      out.pos = {
        x: newest.x3 + this.velocity3d.x * ahead,
        y: newest.y3 + this.velocity3d.y * ahead,
        z: newest.z3 + this.velocity3d.z * ahead,
      };
      out.rotation = { x: newest.rx, y: newest.ry, z: newest.rz, w: newest.rw };
      out.scale = { x: newest.sx, y: newest.sy, z: newest.sz };
      return;
    }

    const oldest = this.at(0);
    if (renderTime <= oldest.time) {
      out.pos = { x: oldest.x3, y: oldest.y3, z: oldest.z3 };
      out.rotation = { x: oldest.rx, y: oldest.ry, z: oldest.rz, w: oldest.rw };
      out.scale = { x: oldest.sx, y: oldest.sy, z: oldest.sz };
      return;
    }

    for (let i = this.count - 1; i > 0; i--) {
      const s1 = this.at(i);
      const s0 = this.at(i - 1);
      if (renderTime >= s0.time && renderTime <= s1.time) {
        const span = s1.time - s0.time;
        const t = span > 0 ? (renderTime - s0.time) / span : 1;
        out.pos = {
          x: s0.x3 + (s1.x3 - s0.x3) * t,
          y: s0.y3 + (s1.y3 - s0.y3) * t,
          z: s0.z3 + (s1.z3 - s0.z3) * t,
        };
        out.rotation = slerpQuat(
          { x: s0.rx, y: s0.ry, z: s0.rz, w: s0.rw },
          { x: s1.rx, y: s1.ry, z: s1.rz, w: s1.rw },
          t,
        );
        out.scale = {
          x: s0.sx + (s1.sx - s0.sx) * t,
          y: s0.sy + (s1.sy - s0.sy) * t,
          z: s0.sz + (s1.sz - s0.sz) * t,
        };
        return;
      }
    }

    out.pos = { x: newest.x3, y: newest.y3, z: newest.z3 };
    out.rotation = { x: newest.rx, y: newest.ry, z: newest.rz, w: newest.rw };
    out.scale = { x: newest.sx, y: newest.sy, z: newest.sz };
  }
}

/** Shortest-arc angle interpolation (radians). */
export function lerpAngle(a: number, b: number, t: number): number {
  let delta = (b - a) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return a + delta * t;
}

/** Spherical linear interpolation for quaternions (shortest arc). */
export function slerpQuat(a: Quat, b: Quat, t: number): Quat {
  let dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  // If the dot product is negative, negate one quaternion to take the
  // shortest arc.
  let bx = b.x, by = b.y, bz = b.z, bw = b.w;
  if (dot < 0) {
    bx = -bx; by = -by; bz = -bz; bw = -bw;
    dot = -dot;
  }
  // If quaternions are very close, use linear interpolation to avoid
  // division by zero in slerp.
  if (dot > 0.9995) {
    return normalizeQuat({
      x: a.x + (bx - a.x) * t,
      y: a.y + (by - a.y) * t,
      z: a.z + (bz - a.z) * t,
      w: a.w + (bw - a.w) * t,
    });
  }
  const theta0 = Math.acos(dot);
  const theta = theta0 * t;
  const sinTheta = Math.sin(theta);
  const sinTheta0 = Math.sin(theta0);
  const s0 = Math.cos(theta) - dot * sinTheta / sinTheta0;
  const s1 = sinTheta / sinTheta0;
  return {
    x: a.x * s0 + bx * s1,
    y: a.y * s0 + by * s1,
    z: a.z * s0 + bz * s1,
    w: a.w * s0 + bw * s1,
  };
}

function normalizeQuat(q: Quat): Quat {
  const len = Math.sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
  if (len < 1e-10) return { ...QUAT_IDENTITY };
  return { x: q.x / len, y: q.y / len, z: q.z / len, w: q.w / len };
}

export class TezWorldMirror {
  private players = new Map<number, TezPlayerView>();
  /** Server tick of the most recently applied snapshot. */
  lastTick = 0;

  get count(): number {
    return this.players.size;
  }

  /** All players in the current room, including the local one. */
  all(): IterableIterator<TezPlayerView> {
    return this.players.values();
  }

  get(peerId: number): TezPlayerView | undefined {
    return this.players.get(peerId);
  }

  /**
   * Get or create the view for a peer (new views start at the
   * deterministic spawn point). Useful to pre-create a view when the
   * Joined event arrives, before the first snapshot.
   */
  ensure(peerId: number): TezPlayerView {
    let view = this.players.get(peerId);
    if (!view) {
      view = new TezPlayerView(peerId);
      this.players.set(peerId, view);
    }
    return view;
  }

  remove(peerId: number): boolean {
    return this.players.delete(peerId);
  }

  clear(): void {
    this.players.clear();
    this.lastTick = 0;
  }

  /**
   * Apply a decoded snapshot (deltas applied onto per-player views,
   * timestamped with the given clock reading). Public so hosts with custom
   * transports or replay tooling can drive the mirror directly.
   */
  applySnapshot(tick: number, deltas: PlayerDelta[], now: number): void {
    for (const d of deltas) {
      this.ensure(d.peer).applyDelta(d, tick, now);
    }
    if (deltas.length > 0 && !isOlderTick(tick, this.lastTick)) this.lastTick = tick;
  }
}
