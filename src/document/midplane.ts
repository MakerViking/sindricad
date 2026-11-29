// Midplane: the construction plane halfway between two parallel references
// (Doug, field report 81d6a239: "a datum plane between sketch 17 and sketch 18").
//
// The document stores what was CLICKED, not where the plane landed, so the plane
// follows both references when they move (sidecar builder._midplane re-derives it
// every rebuild). `plane` on the feature is the cache of where it last sat, which
// is also what an older build, which reads no `between`, places it at.
//
// This module is the frontend's half of the arithmetic, kept pure so the pick
// can refuse two planes that are not parallel the moment the second is clicked,
// and so the cache it writes is the same plane the sidecar computes.

import type { PlaneDef } from "../types";

/** How far off parallel two references may be and still count as parallel: the
 *  sine of the angle between their normals. The sidecar's _REF_PARALLEL_TOL
 *  (0.006 degrees, 0.01 mm of rise over 100 mm), so the pick and the rebuild
 *  agree on what they refuse. */
export const MIDPLANE_PARALLEL_TOL = 1e-4;

type V3 = [number, number, number];

const dot = (a: readonly number[], b: readonly number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
const unit = (v: readonly number[]): V3 => {
  const l = Math.hypot(v[0]!, v[1]!, v[2]!) || 1;
  return [v[0]! / l, v[1]! / l, v[2]! / l];
};

/** The plane halfway between `a` and `b`, or null when they are not parallel.
 *
 *  It keeps `a`'s normal and x direction, so a sketch on it is oriented like a
 *  sketch on the first pick, and its origin is `a`'s moved half the gap along
 *  that normal. `b`'s normal may point either way: the two facing walls of a
 *  slot have opposite normals and are still parallel. */
export function midplaneBetween(a: PlaneDef, b: PlaneDef): PlaneDef | null {
  const na = unit(a.normal);
  const nb = unit(b.normal);
  const cross = Math.hypot(na[1] * nb[2] - na[2] * nb[1], na[2] * nb[0] - na[0] * nb[2], na[0] * nb[1] - na[1] * nb[0]);
  if (cross > MIDPLANE_PARALLEL_TOL) return null;
  const gap = dot(na, [b.origin[0] - a.origin[0], b.origin[1] - a.origin[1], b.origin[2] - a.origin[2]]);
  const h = gap / 2;
  return {
    origin: [a.origin[0] + na[0] * h, a.origin[1] + na[1] * h, a.origin[2] + na[2] * h],
    normal: na,
    xdir: [...a.xdir],
  };
}
