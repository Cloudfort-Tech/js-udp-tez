import { describe, expect, it } from 'vitest';

import { TezLocalPredictor } from '../src/predictor.js';
import { lerpAngle, slerpQuat, TezPlayerView, TezWorldMirror } from '../src/world.js';
import { F_ALL, F_FACING, F_POS, spawnPosition, spawnPosition3d, QUAT_IDENTITY, VEC3_ONE } from '../src/types.js';

/** Helper to build a full-snapshot delta with 3D fields. */
function fullDelta(peer: number, pos: { x: number; y: number }, vel: { x: number; y: number }, facing: number) {
  return {
    peer,
    mask: F_ALL,
    pos,
    vel,
    facing,
    pos3d: { x: pos.x, y: 0, z: pos.y },
    vel3d: { x: vel.x, y: 0, z: vel.y },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
  };
}

describe('TezPlayerView', () => {
  it('starts at the deterministic spawn point', () => {
    const view = new TezPlayerView(33);
    expect(view.position).toEqual(spawnPosition(33));
    expect(view.position).toEqual({ x: 4, y: 4 });
  });

  it('applies full snapshots and flags hasFullSnapshot', () => {
    const view = new TezPlayerView(0);
    expect(view.hasFullSnapshot).toBe(false);
    view.applyDelta(fullDelta(0, { x: 1, y: 2 }, { x: 3, y: 4 }, 0.5), 1, 0.1);
    expect(view.hasFullSnapshot).toBe(true);
    expect(view.position).toEqual({ x: 1, y: 2 });
    expect(view.velocity).toEqual({ x: 3, y: 4 });
    expect(view.facing).toBe(0.5);
    expect(view.lastTick).toBe(1);
  });

  it('applies partial deltas without clobbering other fields', () => {
    const view = new TezPlayerView(0);
    view.applyDelta(fullDelta(0, { x: 1, y: 2 }, { x: 0, y: 0 }, 0), 1, 0);
    view.applyDelta({ peer: 0, mask: 0b010, vel: { x: 5, y: 6 } }, 2, 0.033);
    expect(view.position).toEqual({ x: 1, y: 2 });
    expect(view.velocity).toEqual({ x: 5, y: 6 });
  });

  it('interpolates between buffered samples', () => {
    const view = new TezPlayerView(0);
    view.applyDelta(fullDelta(0, { x: 0, y: 0 }, { x: 1, y: 0 }, 0), 1, 1.0);
    view.applyDelta({ peer: 0, mask: F_POS, pos: { x: 2, y: 0 } }, 2, 2.0);
    const out = { pos: { x: 0, y: 0 }, facing: 0 };
    view.sampleInterpolated(1.5, 0.25, out);
    expect(out.pos.x).toBeCloseTo(1, 5);
    view.sampleInterpolated(0.5, 0.25, out); // before oldest: clamp
    expect(out.pos.x).toBe(0);
  });

  it('extrapolates along velocity, capped at maxExtrapolation', () => {
    const view = new TezPlayerView(0);
    view.applyDelta(fullDelta(0, { x: 0, y: 0 }, { x: 4, y: 0 }, 0), 1, 1.0);
    const out = { pos: { x: 0, y: 0 }, facing: 0 };
    view.sampleInterpolated(1.1, 0.25, out); // 0.1 s ahead
    expect(out.pos.x).toBeCloseTo(0.4, 5);
    view.sampleInterpolated(5.0, 0.25, out); // capped at 0.25 s
    expect(out.pos.x).toBeCloseTo(1.0, 5);
  });

  it('teleport jumps reset interpolation history', () => {
    const view = new TezPlayerView(0);
    view.applyDelta(fullDelta(0, { x: 0, y: 0 }, { x: 0, y: 0 }, 0), 1, 0.0);
    view.applyDelta({ peer: 0, mask: F_POS, pos: { x: 1, y: 0 } }, 2, 0.033);
    expect(view.sampleCount).toBe(2);
    view.applyDelta({ peer: 0, mask: F_POS, pos: { x: 100, y: 0 } }, 3, 0.066);
    expect(view.sampleCount).toBe(1); // history wiped, only the new point
  });
});

describe('lerpAngle', () => {
  it('takes the shortest arc across the ±π seam', () => {
    const mid = lerpAngle(-Math.PI + 0.1, Math.PI - 0.1, 0.5);
    expect(Math.abs(Math.abs(mid) - Math.PI)).toBeLessThan(1e-9); // ±π, not 0
    expect(lerpAngle(0, Math.PI / 2, 0.5)).toBeCloseTo(Math.PI / 4, 5);
  });
});

describe('TezWorldMirror', () => {
  it('ensure() pre-creates views at spawn, applySnapshot updates lastTick', () => {
    const world = new TezWorldMirror();
    const v = world.ensure(3);
    expect(v.position).toEqual(spawnPosition(3));
    world.applySnapshot(
      42,
      [fullDelta(3, { x: 9, y: 9 }, { x: 0, y: 0 }, 1)],
      0.5,
    );
    expect(world.lastTick).toBe(42);
    expect(world.get(3)?.position).toEqual({ x: 9, y: 9 });
    expect(world.count).toBe(1);
    world.remove(3);
    expect(world.count).toBe(0);
  });
});

describe('TezLocalPredictor', () => {
  it('integrates velocity like the engine (pos += vel * dt)', () => {
    const p = new TezLocalPredictor();
    p.initialize({ x: 0, y: 0 });
    p.integrate({ x: 2, y: -1 }, 0.5);
    expect(p.predictedPosition).toEqual({ x: 1, y: -0.5 });
  });

  it('soft-corrects small errors toward authoritative state', () => {
    const p = new TezLocalPredictor();
    p.initialize({ x: 0, y: 0 });
    p.reconcile({ x: 1, y: 0 }, 0, 0.1); // t = min(1, 10*0.1) = 1 → fully corrected
    expect(p.predictedPosition.x).toBeCloseTo(1, 5);
  });

  it('hard-snaps errors beyond snapDistance', () => {
    const p = new TezLocalPredictor();
    p.initialize({ x: 0, y: 0 });
    p.reconcile({ x: 100, y: 0 }, 2, 0.001);
    expect(p.predictedPosition).toEqual({ x: 100, y: 0 });
    expect(p.predictedFacing).toBe(2);
  });

  it('does nothing until initialized', () => {
    const p = new TezLocalPredictor();
    p.integrate({ x: 5, y: 5 }, 1);
    expect(p.predictedPosition).toEqual({ x: 0, y: 0 });
  });

  it('integrates 3D velocity (pos3d += vel3d * dt)', () => {
    const p = new TezLocalPredictor();
    p.initialize3d({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 });
    p.integrate3d({ x: 1, y: 2, z: -3 }, 0.5);
    expect(p.predictedPosition3d).toEqual({ x: 0.5, y: 1, z: -1.5 });
  });

  it('reconcile3d hard-snaps large errors', () => {
    const p = new TezLocalPredictor();
    p.initialize3d({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 });
    p.reconcile3d({ x: 100, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 }, 0.001);
    expect(p.predictedPosition3d).toEqual({ x: 100, y: 0, z: 0 });
  });
});

describe('3D TezPlayerView', () => {
  it('tracks 3D position, rotation, and scale from full snapshots', () => {
    const view = new TezPlayerView(0);
    view.applyDelta({
      peer: 0,
      mask: F_ALL,
      pos: { x: 1, y: 2 },
      vel: { x: 0, y: 0 },
      facing: 0,
      pos3d: { x: 1, y: 5, z: 2 },
      vel3d: { x: 0, y: 1, z: 0 },
      rotation: { x: 0, y: 0.707, z: 0, w: 0.707 },
      scale: { x: 2, y: 2, z: 2 },
    }, 1, 0.1);
    expect(view.position3d).toEqual({ x: 1, y: 5, z: 2 });
    expect(view.velocity3d).toEqual({ x: 0, y: 1, z: 0 });
    expect(view.rotation.y).toBeCloseTo(0.707, 3);
    expect(view.scale).toEqual({ x: 2, y: 2, z: 2 });
  });

  it('sampleInterpolated3d interpolates position', () => {
    const view = new TezPlayerView(0);
    view.applyDelta({
      peer: 0, mask: F_ALL,
      pos: { x: 0, y: 0 }, vel: { x: 0, y: 0 }, facing: 0,
      pos3d: { x: 0, y: 0, z: 0 }, vel3d: { x: 2, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 },
    }, 1, 1.0);
    view.applyDelta({
      peer: 0, mask: 0b0000_1000, // F_POS3D only
      pos3d: { x: 4, y: 0, z: 0 },
    }, 2, 2.0);
    const out = { pos: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } };
    view.sampleInterpolated3d(1.5, 0.25, out);
    expect(out.pos.x).toBeCloseTo(2, 5);
    expect(out.pos.z).toBeCloseTo(0, 5);
  });

  it('spawnPosition3d maps 2D to XZ plane', () => {
    const p3 = spawnPosition3d(33);
    const p2 = spawnPosition(33);
    expect(p3.x).toBe(p2.x);
    expect(p3.y).toBe(0);
    expect(p3.z).toBe(p2.y);
  });
});

describe('slerpQuat', () => {
  it('interpolates identity to 90° yaw at t=0.5', () => {
    const a = { x: 0, y: 0, z: 0, w: 1 };
    const b = { x: 0, y: 0.7071068, z: 0, w: 0.7071068 }; // ~90° yaw
    const mid = slerpQuat(a, b, 0.5);
    // At t=0.5, should be ~45° yaw
    expect(mid.y).toBeGreaterThan(0.3);
    expect(mid.w).toBeGreaterThan(0.8);
    // Should be normalized
    const len = Math.sqrt(mid.x ** 2 + mid.y ** 2 + mid.z ** 2 + mid.w ** 2);
    expect(len).toBeCloseTo(1, 5);
  });

  it('returns start at t=0 and end at t=1', () => {
    const a = { x: 0, y: 0, z: 0, w: 1 };
    const b = { x: 0, y: 1, z: 0, w: 0 };
    const start = slerpQuat(a, b, 0);
    const end = slerpQuat(a, b, 1);
    expect(start.w).toBeCloseTo(1, 5);
    expect(end.y).toBeCloseTo(1, 5);
  });
});

describe('reordered snapshots', () => {
  const at = (x: number) => ({ peer: 1, mask: F_POS, pos: { x, y: 0 } });

  it('a late snapshot does not roll back newer state', () => {
    const world = new TezWorldMirror();
    world.applySnapshot(10, [at(10)], 1);
    world.applySnapshot(9, [at(9)], 1.01);
    expect(world.get(1)!.position.x).toBe(10);
    expect(world.lastTick).toBe(10);
  });

  it('a late snapshot still fills fields nothing newer has written', () => {
    const world = new TezWorldMirror();
    world.applySnapshot(10, [at(10)], 1);
    world.applySnapshot(9, [{ peer: 1, mask: F_FACING, facing: 2 }], 1.01);
    expect(world.get(1)!.facing).toBe(2);
    expect(world.get(1)!.position.x).toBe(10);
  });

  it('accepts a restarted tick counter', () => {
    const world = new TezWorldMirror();
    world.applySnapshot(5000, [at(10)], 1);
    world.applySnapshot(1, [at(3)], 2);
    expect(world.get(1)!.position.x).toBe(3);
    expect(world.lastTick).toBe(1);
  });
});
