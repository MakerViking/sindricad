// Plane at Angle and Plane Normal to Edge: the frontend's half of the
// arithmetic (Doug: "a datum plane perpendicular to another datum plane", GH #64
// "angle ... normal to a path").
//
// The sidecar re-derives both every rebuild from what was clicked
// (builder._angle_plane, builder._normal_plane) and reports where each really
// sits in `RebuildResult.planes`. This module computes the CACHE written into
// `plane` when the plane is made, with the same conventions, so the plane is
// drawn in the right place before the first rebuild answers and an older build,
// which reads neither field, places it where it was made. It also lets the pick
// refuse a reference the line pierces the moment it is clicked, with the
// sidecar's tolerance.

import type { PlaneDef } from "../types";

export type V3 = [number, number, number];

/** How far off lying along its reference a hinge line may be: the sine of the
 *  angle between the line and the reference plane. The sidecar's
 *  _REF_PARALLEL_TOL, so the pick and the rebuild refuse the same lines. */
export const HINGE_ON_PLANE_TOL = 1e-4;

const dot = (a: readonly number[], b: readonly number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
const cross = (a: readonly number[], b: readonly number[]): V3 => [
  a[1]! * b[2]! - a[2]! * b[1]!,
  a[2]! * b[0]! - a[0]! * b[2]!,
  a[0]! * b[1]! - a[1]! * b[0]!,
];
const sub = (a: readonly number[], b: readonly number[]): V3 => [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!];
const scale = (a: readonly number[], k: number): V3 => [a[0]! * k, a[1]! * k, a[2]! * k];
const add = (a: readonly number[], b: readonly number[]): V3 => [a[0]! + b[0]!, a[1]! + b[1]!, a[2]! + b[2]!];
const len = (a: readonly number[]) => Math.hypot(a[0]!, a[1]!, a[2]!);
export const unit3 = (a: readonly number[]): V3 => {
  const l = len(a);
  return l > 1e-12 ? [a[0]! / l, a[1]! / l, a[2]! / l] : [a[0]!, a[1]!, a[2]!];
};

/** The direction an origin axis names. */
export const AXIS_DIR: Record<"X" | "Y" | "Z", V3> = { X: [1, 0, 0], Y: [0, 1, 0], Z: [0, 0, 1] };

/** How far (mm) a line may sit off the plane through the other and still lie in
 *  it, and the least distance two points or parallel lines need to be told
 *  apart. The sidecar's _THROUGH_TOL. */
export const THROUGH_TOL = 1e-3;
/** How far from lying in a line three points have to be: the triangle's height
 *  over its longest side. The sidecar's _IN_LINE_TOL. */
export const IN_LINE_TOL = 1e-4;

/** A new plane's side, where what it goes through does not say one: the way the
 *  origin planes face (XY up, XZ toward -Y, YZ toward +X), by the first of
 *  those it is not square to. Only this cache uses the rule: from then on the
 *  sidecar keeps the plane on the side the cache faces. */
function facingLikeOrigin(n: V3): V3 {
  const s = Math.abs(n[2]) > 1e-6 ? n[2] : Math.abs(n[1]) > 1e-6 ? -n[1] : n[0];
  return s < 0 ? scale(n, -1) : n;
}

/** Plane Through 3 Points: origin at the first, X toward the second. Null when
 *  they lie in one line or two are at one place. */
export function planeThroughPoints(a: V3, b: V3, c: V3): PlaneDef | null {
  const sides = [len(sub(b, a)), len(sub(c, b)), len(sub(a, c))];
  const n = cross(sub(b, a), sub(c, a));
  if (Math.min(...sides) < THROUGH_TOL || len(n) < IN_LINE_TOL * Math.max(...sides) ** 2) return null;
  return { origin: [...a], normal: facingLikeOrigin(unit3(n)), xdir: unit3(sub(b, a)) };
}

/** A straight line: a point on it (its middle) and its direction. */
export interface Line3 { p: V3; d: V3 }

/** Plane Through 2 Edges: origin at the first line's middle, X along it. Says
 *  why not when they are skew (neither parallel nor meeting, so in no one
 *  plane) or one and the same line. */
export function planeThroughLines(a: Line3, b: Line3): PlaneDef | "skew" | "sameLine" {
  const d = unit3(a.d);
  const gap = sub(b.p, a.p);
  let n = cross(d, unit3(b.d));
  if (len(n) > HINGE_ON_PLANE_TOL) {
    if (Math.abs(dot(gap, unit3(n))) > THROUGH_TOL) return "skew";
  } else {
    const w = sub(gap, scale(d, dot(gap, d)));
    if (len(w) < THROUGH_TOL) return "sameLine";
    n = cross(d, unit3(w));
  }
  return { origin: [...a.p], normal: facingLikeOrigin(unit3(n)), xdir: d };
}

/** Plane at Angle: the plane through the line at `p` running along `d`, turned
 *  `deg` degrees about the line from the reference plane with normal `n`
 *  (`flip` turns it the other way). Null when the line pierces the reference:
 *  then the angle between them has no single value.
 *
 *  The frame is the sidecar's: x along the line, origin `p` (the line's
 *  middle), normal the reference normal made square to the line and turned
 *  about it (Rodrigues), so at 90 it is `d x n`. */
export function planeAtAngle(p: V3, d: V3, n: V3, deg: number, flip = false): PlaneDef | null {
  const du = unit3(d);
  const nu = unit3(n);
  if (Math.abs(dot(nu, du)) > HINGE_ON_PLANE_TOL) return null;
  const n0 = unit3(sub(nu, scale(du, dot(nu, du))));
  const rad = ((flip ? -deg : deg) * Math.PI) / 180;
  const z = unit3(add(scale(n0, Math.cos(rad)), scale(cross(du, n0), Math.sin(rad))));
  return { origin: [...p], normal: z, xdir: du };
}

/** Put a body edge's polyline in the order the sidecar reads the edge: from
 *  the end its fingerprint direction puts first (builder._edge_end's end 0),
 *  measured from the fingerprint's middle. A closed one stays as it is. */
export function orientLikeFingerprint(points: readonly V3[], mid: V3, dir: V3): V3[] {
  const out = points.map((q) => [...q] as V3);
  const first = out[0], last = out[out.length - 1];
  if (!first || !last || len(sub(first, last)) < 1e-9) return out;
  return dot(sub(first, mid), dir) <= dot(sub(last, mid), dir) ? out : out.reverse();
}

/** The direction a polyline leaves its start in, from the parabola through its
 *  first three points (chord-length spaced): an arc's first chord alone is
 *  half a segment's turn off (0.94 degrees on a 96-gon), this is ~1e-5 rad.
 *  Only across a smooth bend: a corner at the second point is a corner, and
 *  the first chord is the honest direction there. */
function startTangent(segs: readonly { a: V3; b: V3; l: number }[]): V3 {
  const first = unit3(sub(segs[0]!.b, segs[0]!.a));
  if (segs.length < 2) return first;
  const { a: p0, b: p1, l: h1 } = segs[0]!;
  const { b: p2, l: h2 } = segs[1]!;
  if (dot(first, unit3(sub(p2, p1))) < Math.cos(Math.PI / 6)) return first;
  const d = add(
    add(scale(p0, -(2 * h1 + h2) / (h1 * (h1 + h2))), scale(p1, (h1 + h2) / (h1 * h2))),
    scale(p2, -h1 / (h2 * (h1 + h2))),
  );
  return len(d) > 1e-12 ? unit3(d) : first;
}

/** Plane Normal to Edge: the plane square to the polyline `points` at
 *  fraction `s` (0..1) of its length. Its Y is `up` made square to the curve:
 *  the path sketch's normal for a sketch curve, and for a body edge (`up`
 *  null) world Z, or world Y on an edge within 26 degrees of vertical. Null
 *  for a curve with no length.
 *
 *  For a body edge the world-axis rule only makes this cache. From then on
 *  the sidecar keeps the cache's frame: its X carried square onto the edge as
 *  it is now, and its origin naming the end the plane starts from. Re-applying
 *  the rule on every build spun the plane 90 degrees when an edge steepened
 *  past 64 degrees, and a sign-normalised direction moved it to the far end.
 *
 *  A polyline is only an approximation of an arc or a spline, which is fine
 *  for what this is: the cache, until the sidecar's exact placement arrives. */
export function planeNormalTo(points: readonly V3[], s: number, up: V3 | null): PlaneDef | null {
  const segs: { a: V3; b: V3; l: number }[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i]!, b = points[i + 1]!;
    const l = len(sub(b, a));
    if (l > 1e-12) segs.push({ a, b, l });
  }
  const total = segs.reduce((acc, g) => acc + g.l, 0);
  if (!(total > 1e-9)) return null;
  const want = Math.max(0, Math.min(1, s)) * total;
  let run = 0;
  let seg = segs[segs.length - 1]!;
  let k = 1;
  for (const g of segs) {
    if (run + g.l >= want) {
      seg = g;
      k = (want - run) / g.l;
      break;
    }
    run += g.l;
  }
  const t = want === 0 ? startTangent(segs) : unit3(sub(seg.b, seg.a));
  const origin = add(seg.a, scale(sub(seg.b, seg.a), k));
  const pref: V3 = up ?? (Math.abs(t[2]) > 0.9 ? [0, 1, 0] : [0, 0, 1]);
  const y = unit3(sub(pref, scale(t, dot(pref, t))));
  return { origin, normal: t, xdir: unit3(cross(y, t)) };
}
