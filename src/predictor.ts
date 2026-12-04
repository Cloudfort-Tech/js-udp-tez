/**
 * Lightweight client-side prediction for the local player — port of the
 * reference predictor. The server stays authoritative (it integrates
 * `pos += vel * dt` at its tick rate); this predictor integrates the same
 * velocity locally and softly reconciles toward every authoritative
 * snapshot instead of waiting a full round-trip for movement to register.
 *
 * Supports both 2D and 3D prediction modes.
 */

import type { Quat, Vec2, Vec3 } from './types.js';

export class TezLocalPredictor {
  /** Hard snap threshold (world units) for reconciliation errors. */
  snapDistance = 3;
  /** Per-second rate at which smaller errors are corrected. */
  correctionRate = 10;

  /** 2D predicted position. */
  predictedPosition: Vec2 = { x: 0, y: 0 };
  /** 2D predicted facing. */
  predictedFacing = 0;

  /** 3D predicted position. */
  predictedPosition3d: Vec3 = { x: 0, y: 0, z: 0 };
  /** 3D predicted rotation (quaternion). */
  predictedRotation: Quat = { x: 0, y: 0, z: 0, w: 1 };

  initialized = false;

  /** Initialize the predictor with a 2D position. */
  initialize(position: Vec2, facing = 0): void {
    this.predictedPosition = { ...position };
    this.predictedFacing = facing;
    // Map 2D to 3D (XZ plane, y = 0).
    this.predictedPosition3d = { x: position.x, y: 0, z: position.y };
    this.predictedRotation = { x: 0, y: 0, z: 0, w: 1 };
    this.initialized = true;
  }

  /** Initialize the predictor with full 3D state. */
  initialize3d(position: Vec3, rotation: Quat): void {
    this.predictedPosition3d = { ...position };
    this.predictedRotation = { ...rotation };
    // Map 3D to 2D (XZ plane).
    this.predictedPosition = { x: position.x, y: position.z };
    this.predictedFacing = rotation.y; // yaw
    this.initialized = true;
  }

  /** Advance the 2D prediction by dt using the desired velocity (units/s). */
  integrate(desiredVelocity: Vec2, dt: number): void {
    if (!this.initialized) return;
    this.predictedPosition.x += desiredVelocity.x * dt;
    this.predictedPosition.y += desiredVelocity.y * dt;
  }

  /** Advance the 3D prediction by dt using the desired 3D velocity (units/s). */
  integrate3d(desiredVelocity: Vec3, dt: number): void {
    if (!this.initialized) return;
    this.predictedPosition3d.x += desiredVelocity.x * dt;
    this.predictedPosition3d.y += desiredVelocity.y * dt;
    this.predictedPosition3d.z += desiredVelocity.z * dt;
  }

  /** Pull the 2D prediction toward the authoritative state. */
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

  /** Pull the 3D prediction toward the authoritative state. */
  reconcile3d(authoritativePosition: Vec3, authoritativeRotation: Quat, dt: number): void {
    if (!this.initialized) {
      this.initialize3d(authoritativePosition, authoritativeRotation);
      return;
    }
    const ex = authoritativePosition.x - this.predictedPosition3d.x;
    const ey = authoritativePosition.y - this.predictedPosition3d.y;
    const ez = authoritativePosition.z - this.predictedPosition3d.z;
    const mag = Math.sqrt(ex * ex + ey * ey + ez * ez);
    if (mag > this.snapDistance || Number.isNaN(ex) || Number.isNaN(ey) || Number.isNaN(ez)) {
      this.predictedPosition3d = { ...authoritativePosition };
    } else {
      const t = Math.min(1, this.correctionRate * dt);
      this.predictedPosition3d.x += ex * t;
      this.predictedPosition3d.y += ey * t;
      this.predictedPosition3d.z += ez * t;
    }
    // Soft correction toward the authoritative rotation (nlerp).
    this.predictedRotation = nlerpQuat(this.predictedRotation, authoritativeRotation, Math.min(1, this.correctionRate * dt));
  }

  reset(): void {
    this.initialized = false;
  }
}

/** Normalized linear interpolation for quaternions. */
function nlerpQuat(a: Quat, b: Quat, t: number): Quat {
  let bx = b.x, by = b.y, bz = b.z, bw = b.w;
  // Take the shortest arc.
  if (a.x * bx + a.y * by + a.z * bz + a.w * bw < 0) {
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }
  const q = {
    x: a.x + (bx - a.x) * t,
    y: a.y + (by - a.y) * t,
    z: a.z + (bz - a.z) * t,
    w: a.w + (bw - a.w) * t,
  };
  const len = Math.sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
  if (len < 1e-10) return { x: 0, y: 0, z: 0, w: 1 };
  return { x: q.x / len, y: q.y / len, z: q.z / len, w: q.w / len };
}
