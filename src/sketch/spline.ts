// Fit-point spline math: a Catmull-Rom curve interpolating the given points,
// sampled to a polyline for rendering, region tracing, and snapping. A spline
// drawn with `asDrawn` (every one drawn since 2026-10) is built by the sidecar
// as exactly this curve, each span as its cubic Bezier (builder.py
// _catmull_rom_edge); an older one is built as the kernel's own B-spline
// through the same fit points, which is a different curve (see types.ts).

import * as THREE from "three";

type P = { x: number; y: number };
/** one fit point's tangent handle: the curve's derivative there (sketch mm per
 *  span), or null where the spline sets it itself (types.ts `tangents`) */
export type Tan = P | null;

/** sample a Catmull-Rom spline through `pts` as a polyline (segsPerSpan per leg).
 *
 *  Open, the end spans reuse their end point as the missing neighbour, so the
 *  curve leaves its first point heading for the second ((p1 - p0) / 2), which
 *  is what a spline tangency holds (types.ts splineTangent). `closed` wraps the
 *  neighbours round instead: one more span, from the last point back to the
 *  first, and no kink there. A closed polyline ends on its first point again.
 *
 *  `tangents` (splineHandles: parallel to `pts`, null where automatic) sets
 *  the curve's derivative at a fit point. A span with an override at either
 *  end is the cubic Hermite span between its two points; every other span is
 *  the Catmull-Rom span it always was, computed the same way, so a spline
 *  with no handles draws exactly what it drew. */
export function splinePolyline(
  pts: P[], segsPerSpan = 16, closed = false, tangents?: readonly Tan[] | null,
): THREE.Vector2[] {
  if (pts.length < 2) return pts.map((p) => new THREE.Vector2(p.x, p.y));
  const tans = tangents && tangents.length === pts.length && tangents.some((q) => q) ? tangents : null;
  if (pts.length === 2 && !closed && !tans) {
    const [a, b] = pts;
    if (a && b) return [new THREE.Vector2(a.x, a.y), new THREE.Vector2(b.x, b.y)];
  }
  const out: THREE.Vector2[] = [];
  const n = pts.length;
  const at = (k: number) => (closed ? pts[((k % n) + n) % n] : pts[Math.min(n - 1, Math.max(0, k))]);
  const spans = closed ? n : n - 1;
  for (let i = 0; i < spans; i++) {
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);
    if (!p0 || !p1 || !p2 || !p3) continue;
    const m = tans ? spanTangents(pts, closed, tans, i) : null;
    for (let s = 0; s < segsPerSpan; s++) {
      const t = s / segsPerSpan;
      out.push(m ? hermite(p1, p2, m[0], m[1], t) : catmull(p0, p1, p2, p3, t));
    }
  }
  const last = closed ? pts[0] : pts[n - 1];
  if (last) out.push(new THREE.Vector2(last.x, last.y));
  return out;
}

function catmull(p0: P, p1: P, p2: P, p3: P, t: number): THREE.Vector2 {
  const t2 = t * t, t3 = t2 * t;
  const c = (a: number, b: number, c: number, d: number) =>
    0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
  return new THREE.Vector2(c(p0.x, p1.x, p2.x, p3.x), c(p0.y, p1.y, p2.y, p3.y));
}

/** The cubic Hermite span from p1 to p2 leaving p1 with derivative m1 and
 *  arriving at p2 with m2: the Bezier p1, p1 + m1/3, p2 - m2/3, p2, which is
 *  what the sidecar builds (builder.py _catmull_rom_edge). */
function hermite(p1: P, p2: P, m1: P, m2: P, t: number): THREE.Vector2 {
  const t2 = t * t, t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
  return new THREE.Vector2(
    h00 * p1.x + h10 * m1.x + h01 * p2.x + h11 * m2.x,
    h00 * p1.y + h10 * m1.y + h01 * p2.y + h11 * m2.y,
  );
}

/** The derivative Catmull-Rom gives fit point `k` by itself: half the chord
 *  between its neighbours, an open end standing in for its missing one (so
 *  (p1 - p0) / 2 at the first point). */
function autoTangent(pts: readonly P[], closed: boolean, k: number): P {
  const n = pts.length;
  const at = (j: number) => (closed ? pts[((j % n) + n) % n]! : pts[Math.min(n - 1, Math.max(0, j))]!);
  const a = at(k - 1), b = at(k + 1);
  return { x: (b.x - a.x) / 2, y: (b.y - a.y) / 2 };
}

/** The two end derivatives of span `i` when either end has a handle; null
 *  when neither does (the span stays plain Catmull-Rom). Pattern on Path walks
 *  its path through this too (pathPattern.ts). */
export function spanTangents(pts: readonly P[], closed: boolean, tans: readonly Tan[], i: number): [P, P] | null {
  const n = pts.length;
  const k1 = i, k2 = closed ? (i + 1) % n : i + 1;
  const a = tans[k1], b = tans[k2];
  if (!a && !b) return null;
  return [a ?? autoTangent(pts, closed, k1), b ?? autoTangent(pts, closed, k2)];
}

type TanSpline = { points: readonly P[]; tangents?: readonly Tan[]; asDrawn?: true; closed?: true };

/** A spline's tangent handles as the curve honours them, or null when it has
 *  none to honour: only a spline that builds as drawn (`asDrawn` or `closed`)
 *  has handles, and only an array as long as its points with a finite vector
 *  in some slot (a malformed one is ignored here, and refused by the build). */
export function splineHandles(e: TanSpline): Tan[] | null {
  const t = e.tangents;
  if (!(e.asDrawn || e.closed) || !Array.isArray(t) || t.length !== e.points.length) return null;
  const out = t.map((q) => (q && Number.isFinite(q.x) && Number.isFinite(q.y) ? { x: q.x, y: q.y } : null));
  return out.some((q) => q) ? out : null;
}

/** Fit point `k`'s handle override, or null where the spline sets it itself. */
export function splineHandleOf(e: TanSpline, k: number): P | null {
  return splineHandles(e)?.[k] ?? null;
}

/** The derivative the drawn curve has at fit point `k`: its handle, or the
 *  one Catmull-Rom gives it. */
export function splineTangentAt(e: TanSpline, k: number): P {
  return splineHandleOf(e, k) ?? autoTangent(e.points, e.closed === true, k);
}

/** A spline's `tangents`, to spread into a copy of it (resolve, pattern,
 *  mirror, offset): a plain-number copy with each vector passed through `map`
 *  (a rotation, a reflection, a scale), or nothing at all when every entry is
 *  null or there is no field, so a spline without handles copies byte-for-byte
 *  as it did. Copied whatever the flags: a legacy spline carrying the field
 *  keeps carrying it, and nothing reads it there. */
export function splineTangents(
  e: { tangents?: readonly Tan[] },
  map?: (v: P) => P,
): { tangents?: Tan[] } {
  const t = e.tangents;
  if (!Array.isArray(t) || !t.some((q) => q)) return {};
  return { tangents: t.map((q) => (q ? (map ? map({ x: q.x, y: q.y }) : { x: q.x, y: q.y }) : null)) };
}

/** Where a spline goes when fit points are put in or taken out: `tangents`
 *  spliced the way the points are, null for an inserted point, and dropped
 *  when nothing is left set. */
export function spliceTangents(
  e: { tangents?: readonly Tan[] }, index: number, remove: number, insert: number,
): { tangents?: Tan[] } {
  const t = e.tangents;
  if (!Array.isArray(t)) return {};
  const next: Tan[] = t.map((q) => (q ? { x: q.x, y: q.y } : null));
  next.splice(index, remove, ...Array.from({ length: insert }, () => null));
  return next.some((q) => q) ? { tangents: next } : {};
}

type SplineFlags = { asDrawn?: true; closed?: true };

/** A spline's build flags, to spread into a copy of it: a mirrored, patterned
 *  or offset copy has to build the way its source does. Omitted when false,
 *  like every persisted flag. */
export function splineFlags(e: SplineFlags): SplineFlags {
  return { ...(e.asDrawn ? { asDrawn: true } : {}), ...(e.closed ? { closed: true } : {}) };
}

/** The fit points that are a spline's ENDS, by index: its first and its last,
 *  or only its first when it is closed (it has no ends, and the first is the
 *  one point it exposes, as dimRefPoints numbers it 0). */
export function splineEndIndices(e: { points: readonly P[]; closed?: true }): number[] {
  const n = e.points.length;
  if (n === 0) return [];
  return e.closed || n === 1 ? [0] : [0, n - 1];
}

/** The fit-point array of a spline, open or closed, as splinePolyline reads it. */
type SplineLike = { points: readonly P[]; closed?: true; asDrawn?: true; tangents?: readonly Tan[] };

/** The point of span `i` (from fit point i to fit point i+1, or for a closed
 *  spline's last span, back to the first) at parameter `t` in [0, 1], as
 *  splinePolyline draws it, handles included. */
function spanPoint(e: SplineLike, i: number, t: number): P {
  const pts = e.points, n = pts.length;
  const at = (k: number) => (e.closed ? pts[((k % n) + n) % n]! : pts[Math.min(n - 1, Math.max(0, k))]!);
  const tans = splineHandles(e);
  const m = tans ? spanTangents(pts, e.closed === true, tans, i) : null;
  const q = m ? hermite(at(i), at(i + 1), m[0], m[1], t)
    : n === 2 && !e.closed
      // two points draw as a straight line (splinePolyline)
      ? new THREE.Vector2(pts[0]!.x + (pts[1]!.x - pts[0]!.x) * t, pts[0]!.y + (pts[1]!.y - pts[0]!.y) * t)
      : catmull(at(i - 1), at(i), at(i + 1), at(i + 2), t);
  return { x: q.x, y: q.y };
}

/** Where a fit point goes to put one on the drawn curve at the place nearest
 *  `p`: the point itself, on the curve, and the index it is inserted at (in
 *  the span it falls in, between that span's two fit points, so neither end
 *  of an open spline and not a closed one's first point ever changes index:
 *  the constraints and references that name a spline's points name those).
 *
 *  Null where there is nothing to insert: under two points, or where the
 *  nearest place is a fit point already. */
export function splineInsertion(e: SplineLike, p: P): { index: number; point: P } | null {
  const n = e.points.length;
  if (n < 2) return null;
  const spans = e.closed ? n : n - 1;
  const STEPS = 32;
  const d2 = (q: P) => (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
  let best = { i: 0, t: 0, d: Infinity };
  for (let i = 0; i < spans; i++) {
    for (let s = 0; s <= STEPS; s++) {
      const t = s / STEPS, d = d2(spanPoint(e, i, t));
      if (d < best.d) best = { i, t, d };
    }
  }
  // refine within the samples either side (golden-section on the distance)
  let lo = Math.max(0, best.t - 1 / STEPS), hi = Math.min(1, best.t + 1 / STEPS);
  const g = (Math.sqrt(5) - 1) / 2;
  for (let k = 0; k < 40; k++) {
    const a = hi - g * (hi - lo), b = lo + g * (hi - lo);
    if (d2(spanPoint(e, best.i, a)) < d2(spanPoint(e, best.i, b))) hi = b;
    else lo = a;
  }
  const t = (lo + hi) / 2;
  const point = spanPoint(e, best.i, t);
  // the span's own fit points: a point placed on one would add nothing
  const a = spanPoint(e, best.i, 0), b = spanPoint(e, best.i, 1);
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const near = (q: P) => Math.hypot(q.x - point.x, q.y - point.y) <= Math.max(1e-6, len * 1e-3);
  if (near(a) || near(b)) return null;
  return { index: best.i + 1, point };
}

/** Whether fit point `k` of a spline can be removed: an INNER point only, so
 *  an open spline keeps its ends (the points its constraints name, 0 and 1 by
 *  splineEndIndices) and a closed one its first, and only while the spline
 *  keeps the points it needs: two open, three closed (the fewest a closed
 *  spline is drawn with). */
export function splinePointRemovable(e: SplineLike, k: number): boolean {
  const n = e.points.length;
  if (!Number.isInteger(k) || k <= 0 || k >= n) return false;
  return e.closed ? n > 3 : k < n - 1 && n > 2;
}
