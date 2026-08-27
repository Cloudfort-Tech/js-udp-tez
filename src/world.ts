/**
 * Client-side mirror of the authoritative room state — the exact state
 * model the Tez engine simulates (planar position, velocity, facing).
 * Includes receive-timestamped interpolation buffers so renderers of any
 * dimension (2D, 3D, VR) can sample smooth poses between snapshots.
 *
 * 3D/VR games typically map the planar (x, y) pair onto their ground
 * plane and `facing` onto yaw; game-specific state beyond this model
 * travels over actions/enveloped data.
 */

import { F_ALL, type PlayerDelta, spawnPosition, type Vec2 } from './types.js';

interface Sample {
  time: number; // seconds on the client network clock
  x: number;
  y: number;
  facing: number;
}

const BUFFER_SIZE = 32;

export class TezPlayerView {
  /**
   * Positions jumping farther than this between consecutive samples (join
   * spawns, backpressure resyncs) reset the interpolation history so we
   * never sweep across a discontinuity.
   */
  static readonly TELEPORT_DISTANCE = 25;

  readonly peerId: number;
  position: Vec2;
  velocity: Vec2 = { x: 0, y: 0 };
  facing = 0;
  lastTick = 0;
  /** True once at least one full (F_ALL) snapshot has been applied. */
  hasFullSnapshot = false;

  private buf: Sample[] = new Array(BUFFER_SIZE);
  private start = 0;
  private count = 0;

  constructor(peerId: number, initialPosition?: Vec2) {
    this.peerId = peerId;
    this.position = initialPosition ?? spawnPosition(peerId);
  }

  /** Apply one decoded delta; `now` is the network-clock receive time (s). */
  applyDelta(delta: PlayerDelta, tick: number, now: number): void {
    if (delta.pos) this.position = delta.pos;
    if (delta.vel) this.velocity = delta.vel;
    if (delta.facing !== undefined) this.facing = delta.facing;
    this.lastTick = tick;
    if (delta.mask === F_ALL) this.hasFullSnapshot = true;

    // Discontinuities are detected by distance: a big jump wipes history.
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
    this.buf[end] = { time: now, x: this.position.x, y: this.position.y, facing: this.facing };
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
   * Interpolated pose at `renderTime` (seconds, same clock as the receive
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
}

/** Shortest-arc angle interpolation (radians). */
export function lerpAngle(a: number, b: number, t: number): number {
  let delta = (b - a) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return a + delta * t;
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
    if (deltas.length > 0) this.lastTick = tick;
  }
}
