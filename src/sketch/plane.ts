// A sketch plane as origin + orthonormal basis (u, v, n). u = sketch +X, v =
// sketch +Y, n = normal. This lets us convert a 3D hit into stable 2D sketch
// coordinates and back, uniformly for any plane (base planes now, faces later).

import * as THREE from "three";
import type { Plane3, PlaneDef, PlaneSpec, Vec3 } from "../types";

export class SketchPlane {
  origin = new THREE.Vector3();
  u = new THREE.Vector3(1, 0, 0);
  v = new THREE.Vector3(0, 1, 0);
  n = new THREE.Vector3(0, 0, 1);
  readonly spec: PlaneSpec; // base-plane id or a PlaneDef, for serialization + cache key
  private math = new THREE.Plane();

  constructor(spec: PlaneSpec) {
    this.spec = spec;
    if (typeof spec === "string") {
      switch (spec) {
        case "XY":
          this.u.set(1, 0, 0);
          this.v.set(0, 1, 0);
          break;
        case "XZ":
          this.u.set(1, 0, 0);
          this.v.set(0, 0, 1);
          break;
        case "YZ":
          this.u.set(0, 1, 0);
          this.v.set(0, 0, 1);
          break;
      }
      this.n.copy(this.u).cross(this.v).normalize();
    } else {
      this.origin.set(...spec.origin);
      this.n.set(...spec.normal).normalize();
      this.u.set(...spec.xdir).normalize();
      this.v.copy(this.n).cross(this.u).normalize();
    }
    this.math.setFromNormalAndCoplanarPoint(this.n, this.origin);
  }

  /** the document value for this plane (base-plane id or PlaneDef) */
  serialize(): PlaneSpec {
    return this.spec;
  }

  /** stable cache key */
  get key(): string {
    return typeof this.spec === "string" ? this.spec : JSON.stringify(this.spec);
  }

  /** is this a base origin plane (vs a derived face/offset plane)? */
  get base(): Plane3 | null {
    return typeof this.spec === "string" ? this.spec : null;
  }

  get plane(): THREE.Plane {
    return this.math;
  }

  /** world point -> 2D sketch coords */
  to2D(p: THREE.Vector3, out = new THREE.Vector2()): THREE.Vector2 {
    const d = p.clone().sub(this.origin);
    return out.set(d.dot(this.u), d.dot(this.v));
  }

  /** 2D sketch coords -> world point */
  to3D(x: number, y: number, out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.origin).addScaledVector(this.u, x).addScaledVector(this.v, y);
  }

  /** quaternion that orients local XY onto this plane (local +Z -> n) */
  orientation(): THREE.Quaternion {
    return new THREE.Quaternion().setFromRotationMatrix(this.basisMatrix());
  }

  /**
   * Matrix that maps local sketch space (XY plane, +Z out) into world: local
   * X->u, Y->v, Z->normal, positioned at the origin. Pass a `normalSign` of -1
   * to flip the out-of-plane axis (e.g. extruding to the other side).
   */
  basisMatrix(normalSign = 1): THREE.Matrix4 {
    const n = normalSign === 1 ? this.n : this.n.clone().multiplyScalar(normalSign);
    const m = new THREE.Matrix4().makeBasis(this.u, this.v, n);
    m.setPosition(this.origin);
    return m;
  }
}

/**
 * The sketch frame of a planar face with unit-ish `normal` through `pointOnFace`:
 * the one a click on that face gives (Viewport.pickFacePlane, and the selected
 * face, selectedFaceSketchPlane), so a sketch placed on a face without a click
 * lands on the same grid with the same U and V.
 *
 * The origin is the WORLD origin projected onto the face's plane, not the face's
 * own centroid: grid snapping rounds in plane-local coordinates, so a face-local
 * origin gave every sketch-on-face its own lattice (pickFacePlane says why).
 * U is world Z made perpendicular to the normal (Gram-Schmidt), or world X on a
 * face that already faces up or down; V follows as normal x U (SketchPlane).
 */
export function planeFromFace(normal: Readonly<Vec3>, pointOnFace: Readonly<Vec3>): PlaneDef {
  const n = new THREE.Vector3(...normal).normalize();
  const origin = n.clone().multiplyScalar(n.dot(new THREE.Vector3(...pointOnFace)));
  const ref = Math.abs(n.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const xdir = ref.sub(n.clone().multiplyScalar(ref.dot(n))).normalize();
  return {
    origin: [origin.x, origin.y, origin.z],
    normal: [n.x, n.y, n.z],
    xdir: [xdir.x, xdir.y, xdir.z],
  };
}

/** The smallest share of a face's boundary length that must agree on one
 *  direction (mod 90 degrees) before the sketch axes turn to follow it. A
 *  circle, hexagon or equilateral triangle scores ~0 and keeps the world-based
 *  axes; a rectangle scores 1, a rectangle with a round hole somewhat less. */
const EDGE_ALIGN_MIN_AGREEMENT = 0.15;
/** Turns smaller than this stay at the world-based axes, so a face already
 *  square to the world keeps the exact U it always had (and its grid). */
const EDGE_ALIGN_MIN_TURN = 1e-6;

/**
 * Turn a face plane's U axis onto the face's own straight edges.
 *
 * planeFromFace takes U from world Z or X. On a body turned 45 degrees that put
 * the grid and the rectangle tool 45 degrees off the part (reported 2026-12-19:
 * "it's hard to make a square on something when the part is 45 degrees off
 * from the sketch"). This finds the direction the face's boundary runs in:
 * each boundary segment votes with its length for its angle mod 90 degrees
 * (summed as angle x 4, so edges at 0 and 90 agree, and 45 and -45 agree), and
 * U turns by the winning angle, never more than 45 degrees. The origin and
 * normal are untouched, so the plane is the same plane.
 *
 * `tris` are the face's world-space triangles. A face square to the world, a
 * round face, or one whose edges don't agree gets `def` back unchanged.
 */
export function alignPlaneToFaceEdges(
  def: PlaneDef,
  tris: ReadonlyArray<{ a: THREE.Vector3; b: THREE.Vector3; c: THREE.Vector3 }>,
): PlaneDef {
  const n = new THREE.Vector3(...def.normal).normalize();
  const u = new THREE.Vector3(...def.xdir).normalize();
  const v = new THREE.Vector3().crossVectors(n, u);
  // boundary = triangle edges used once. Keyed on position, not vertex index,
  // so a face whose triangles don't share vertices still finds its boundary.
  const key = (p: THREE.Vector3) => `${p.x.toFixed(5)},${p.y.toFixed(5)},${p.z.toFixed(5)}`;
  const edges = new Map<string, { p: THREE.Vector3; q: THREE.Vector3; uses: number }>();
  for (const t of tris) {
    for (const [p, q] of [[t.a, t.b], [t.b, t.c], [t.c, t.a]] as const) {
      const kp = key(p), kq = key(q);
      if (kp === kq) continue;
      const k = kp < kq ? `${kp}|${kq}` : `${kq}|${kp}`;
      const e = edges.get(k);
      if (e) e.uses++;
      else edges.set(k, { p, q, uses: 1 });
    }
  }
  let c4 = 0, s4 = 0, total = 0;
  const d = new THREE.Vector3();
  for (const e of edges.values()) {
    if (e.uses !== 1) continue;
    d.subVectors(e.q, e.p);
    const du = d.dot(u), dv = d.dot(v);
    const len = Math.hypot(du, dv);
    if (len === 0) continue;
    const a4 = 4 * Math.atan2(dv, du);
    c4 += len * Math.cos(a4);
    s4 += len * Math.sin(a4);
    total += len;
  }
  if (total === 0 || Math.hypot(c4, s4) < EDGE_ALIGN_MIN_AGREEMENT * total) return def;
  const turn = Math.atan2(s4, c4) / 4;
  if (Math.abs(turn) < EDGE_ALIGN_MIN_TURN) return def;
  const x = u.multiplyScalar(Math.cos(turn)).addScaledVector(v, Math.sin(turn)).normalize();
  return { ...def, xdir: [x.x, x.y, x.z] };
}
