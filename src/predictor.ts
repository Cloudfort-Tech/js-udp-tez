/**
 * Lightweight client-side prediction for the local player — port of the
 * reference predictor. The server stays authoritative (it integrates
 * `pos += vel * dt` at its tick rate); this predictor integrates the same
 * velocity locally and softly reconciles toward every authoritative
 * snapshot instead of waiting a full round-trip for movement to register.
 */

import type { Vec2 } from './types.js';

export class TezLocalPredictor {
  /** Hard snap threshold (world units) for reconciliation errors. */
  snapDistance = 3;
  /** Per-second rate at which smaller errors are corrected. */
  correctionRate = 10;

  predictedPosition: Vec2 = { x: 0, y: 0 };
  predictedFacing = 0;
  initialized = false;

  initialize(position: Vec2, facing = 0): void {
    this.predictedPosition = { ...position };
    this.predictedFacing = facing;
    this.initialized = true;
  }

  /** Advance the prediction by dt using the desired velocity (units/s). */
  integrate(desiredVelocity: Vec2, dt: number): void {
    if (!this.initialized) return;
    this.predictedPosition.x += desiredVelocity.x * dt;
    this.predictedPosition.y += desiredVelocity.y * dt;
  }

  /** Pull the prediction toward the authoritative state. */
  reconcile(authoritativePosition: Vec2, authoritativeFacing: number, dt: number): void {
    if (!this.initialized) {
      this.initialize(authoritativePosition, authoritativeFacing);
      return;
    }
    const ex = authoritativePosition.x - this.predictedPosition.x;
    const ey = authoritativePosition.y - this.predictedPosition.y;
    const mag = Math.hypot(ex, ey);
    if (mag > this.snapDistance || Number.isNaN(ex) || Number.isNaN(ey)) {
      this.predictedPosition = { ...authoritativePosition };
    } else {
      const t = Math.min(1, this.correctionRate * dt);
      this.predictedPosition.x += ex * t;
      this.predictedPosition.y += ey * t;
    }
    this.predictedFacing = authoritativeFacing;
  }

  reset(): void {
    this.initialized = false;
  }
}
