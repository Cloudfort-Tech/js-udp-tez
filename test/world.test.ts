import { describe, expect, it } from 'vitest';

import { TezLocalPredictor } from '../src/predictor.js';
import { lerpAngle, TezPlayerView, TezWorldMirror } from '../src/world.js';
import { F_ALL, spawnPosition } from '../src/types.js';

describe('TezPlayerView', () => {
  it('starts at the deterministic spawn point', () => {
    const view = new TezPlayerView(33);
    expect(view.position).toEqual(spawnPosition(33));
    expect(view.position).toEqual({ x: 4, y: 4 });
  });

  it('applies full snapshots and flags hasFullSnapshot', () => {
    const view = new TezPlayerView(0);
    expect(view.hasFullSnapshot).toBe(false);
    view.applyDelta({ peer: 0, mask: F_ALL, pos: { x: 1, y: 2 }, vel: { x: 3, y: 4 }, facing: 0.5 }, 1, 0.1);
    expect(view.hasFullSnapshot).toBe(true);
    expect(view.position).toEqual({ x: 1, y: 2 });
    expect(view.velocity).toEqual({ x: 3, y: 4 });
    expect(view.facing).toBe(0.5);
    expect(view.lastTick).toBe(1);
  });

  it('applies partial deltas without clobbering other fields', () => {
    const view = new TezPlayerView(0);
    view.applyDelta({ peer: 0, mask: F_ALL, pos: { x: 1, y: 2 }, vel: { x: 0, y: 0 }, facing: 0 }, 1, 0);
    view.applyDelta({ peer: 0, mask: 0b010, vel: { x: 5, y: 6 } }, 2, 0.033);
    expect(view.position).toEqual({ x: 1, y: 2 });
    expect(view.velocity).toEqual({ x: 5, y: 6 });
  });

  it('interpolates between buffered samples', () => {
    const view = new TezPlayerView(0);
    view.applyDelta({ peer: 0, mask: F_ALL, pos: { x: 0, y: 0 }, vel: { x: 1, y: 0 }, facing: 0 }, 1, 1.0);
    view.applyDelta({ peer: 0, mask: 0b001, pos: { x: 2, y: 0 } }, 2, 2.0);
    const out = { pos: { x: 0, y: 0 }, facing: 0 };
    view.sampleInterpolated(1.5, 0.25, out);
    expect(out.pos.x).toBeCloseTo(1, 5);
    view.sampleInterpolated(0.5, 0.25, out); // before oldest: clamp
    expect(out.pos.x).toBe(0);
  });

  it('extrapolates along velocity, capped at maxExtrapolation', () => {
    const view = new TezPlayerView(0);
    view.applyDelta({ peer: 0, mask: F_ALL, pos: { x: 0, y: 0 }, vel: { x: 4, y: 0 }, facing: 0 }, 1, 1.0);
    const out = { pos: { x: 0, y: 0 }, facing: 0 };
    view.sampleInterpolated(1.1, 0.25, out); // 0.1 s ahead
    expect(out.pos.x).toBeCloseTo(0.4, 5);
    view.sampleInterpolated(5.0, 0.25, out); // capped at 0.25 s
    expect(out.pos.x).toBeCloseTo(1.0, 5);
  });

  it('teleport jumps reset interpolation history', () => {
    const view = new TezPlayerView(0);
    view.applyDelta({ peer: 0, mask: F_ALL, pos: { x: 0, y: 0 }, vel: { x: 0, y: 0 }, facing: 0 }, 1, 0.0);
    view.applyDelta({ peer: 0, mask: 0b001, pos: { x: 1, y: 0 } }, 2, 0.033);
    expect(view.sampleCount).toBe(2);
    view.applyDelta({ peer: 0, mask: 0b001, pos: { x: 100, y: 0 } }, 3, 0.066);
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
      [{ peer: 3, mask: F_ALL, pos: { x: 9, y: 9 }, vel: { x: 0, y: 0 }, facing: 1 }],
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
});
