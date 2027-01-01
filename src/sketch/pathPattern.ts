// Pattern on Path: the geometry. A path is a chain of sketch curves, walked by
// TRUE ARC LENGTH, and the copies of a pattern sit at stations along it.
//
// Mirrored 1:1 by builder.py (_path_chain, _path_point_at, _path_nearest,
// _path_stations), so the preview and the build put every copy in the same
// place; fixtures/sketchPatternParity.json holds the numbers both sides must give.
// Change one side and the other in the same commit.
//
// The chain is read from the curves' own definitions, never from what the
// kernel builds, so the two sides cannot drift through OCCT. Lines, arcs,
// circles and the parametric shapes are exact; a spline is walked on the curve
// the sketch draws (Catmull-Rom, spline.ts), sampled SPLINE_STEPS per span for
// its length, with each copy then placed ON the curve at the parameter that
// length names. A span with a tangent handle at either end is the Hermite span
// the sketch draws and the kernel builds there. A spline drawn since 2026-10 (`asDrawn`) builds as exactly that
// curve; an older one builds as the kernel's own interpolation through the same
// points, which is a different curve (test_spline_as_drawn.py), and the copies
// still follow the drawn one.

import type { ResolvedEntity } from "./snap";
import { spanTangents, splineHandles, type Tan } from "./spline";

/** samples per Catmull-Rom span for its arc length (builder.py _PATH_SPLINE_STEPS) */
export const SPLINE_STEPS = 64;
/** two curve ends this close are joined (region.ts EPS, the chain select's) */
export const PATH_JOIN_EPS = 1e-4;

// Where a choice sits on an exact tie, the preview and the build must fall the
// same way, and V8's and libm's cos, atan2 and hypot differ in the last bit. So
// no choice below is left to that bit: each tie has a band and a stated winner.
// The bands are not round numbers, so that round coordinates do not land on
// their edges. builder.py _PATH_STATION_TIE and _PATH_NEAR_TIE.
/** two places along the path this close (mm) are one: a corner, the middle */
const STATION_TIE = 2.3e-6;
/** two distances from the path this close (mm) are equal: the first wins */
const NEAR_TIE = 1.3e-9;

type Pt = { x: number; y: number };
type SplineSeg = { k: "spline"; pts: Pt[]; closed: boolean; tans: Tan[] | null; n: number; cum: number[]; len: number; rev: boolean };
type Seg =
  | { k: "line"; ax: number; ay: number; bx: number; by: number; len: number }
  | { k: "arc"; cx: number; cy: number; r: number; a0: number; sweep: number; len: number }
  | SplineSeg;

/** One curve of a path, as its segments in order, start to end. */
interface Piece {
  segs: Seg[];
  closed: boolean;
  sx: number; sy: number; ex: number; ey: number;
}

/** An ordered path: its segments end to end, `closed` when it comes back to
 *  where it starts. `ends[i]` is the arc length at the END of segment i. */
export interface PathChain {
  segs: Seg[];
  ends: number[];
  len: number;
  closed: boolean;
}

export interface PathPoint { x: number; y: number; ang: number }

const TAU = Math.PI * 2;

function lineSeg(ax: number, ay: number, bx: number, by: number): Seg {
  return { k: "line", ax, ay, bx, by, len: Math.hypot(bx - ax, by - ay) };
}

/** The arc from (x1,y1) through (mx,my) to (x2,y2): arc.ts arcPolyline's sweep
 *  rule, so it is the arc the sketch draws. Three points in a line are the
 *  straight segment between the ends. */
function arcSeg(x1: number, y1: number, x2: number, y2: number, mx: number, my: number): Seg {
  const d = 2 * (x1 * (y2 - my) + x2 * (my - y1) + mx * (y1 - y2));
  if (Math.abs(d) < 1e-9) return lineSeg(x1, y1, x2, y2);
  const a2 = x1 * x1 + y1 * y1, b2 = x2 * x2 + y2 * y2, c2 = mx * mx + my * my;
  const cx = (a2 * (y2 - my) + b2 * (my - y1) + c2 * (y1 - y2)) / d;
  const cy = (a2 * (mx - x2) + b2 * (x1 - mx) + c2 * (x2 - x1)) / d;
  const r = Math.hypot(x1 - cx, y1 - cy);
  const norm = (x: number) => ((x % TAU) + TAU) % TAU;
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  const dThrough = norm(Math.atan2(my - cy, mx - cx) - a0);
  const dEnd = norm(Math.atan2(y2 - cy, x2 - cx) - a0);
  const sweep = dThrough <= dEnd ? dEnd : dEnd - TAU;
  return { k: "arc", cx, cy, r, a0, sweep, len: Math.abs(sweep) * r };
}

function circleSeg(cx: number, cy: number, r: number): Seg {
  return { k: "arc", cx, cy, r, a0: 0, sweep: TAU, len: TAU * r };
}

/** Point and derivative of span `i` at `t`, on the curve splinePolyline draws:
 *  Catmull-Rom (spline.ts catmull), or the cubic Hermite span (spline.ts
 *  hermite) where a tangent handle sets either end. */
function splineAt(s: Pick<SplineSeg, "pts" | "closed" | "tans">, i: number, t: number): [number, number, number, number] {
  const { pts, closed, tans } = s;
  const n = pts.length;
  const at = (k: number) => (closed ? pts[((k % n) + n) % n]! : pts[Math.min(n - 1, Math.max(0, k))]!);
  const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
  const t2 = t * t, t3 = t2 * t;
  const m = tans ? spanTangents(pts, closed, tans, i) : null;
  if (m) {
    const [m1, m2] = m;
    const h = (a: number, ma: number, b: number, mb: number) =>
      (2 * t3 - 3 * t2 + 1) * a + (t3 - 2 * t2 + t) * ma + (-2 * t3 + 3 * t2) * b + (t3 - t2) * mb;
    const dh = (a: number, ma: number, b: number, mb: number) =>
      (6 * t2 - 6 * t) * a + (3 * t2 - 4 * t + 1) * ma + (-6 * t2 + 6 * t) * b + (3 * t2 - 2 * t) * mb;
    return [h(p1.x, m1.x, p2.x, m2.x), h(p1.y, m1.y, p2.y, m2.y), dh(p1.x, m1.x, p2.x, m2.x), dh(p1.y, m1.y, p2.y, m2.y)];
  }
  const c = (a: number, b: number, cc: number, d: number) =>
    0.5 * (2 * b + (-a + cc) * t + (2 * a - 5 * b + 4 * cc - d) * t2 + (-a + 3 * b - 3 * cc + d) * t3);
  const dc = (a: number, b: number, cc: number, d: number) =>
    0.5 * ((-a + cc) + 2 * (2 * a - 5 * b + 4 * cc - d) * t + 3 * (-a + 3 * b - 3 * cc + d) * t2);
  return [c(p0.x, p1.x, p2.x, p3.x), c(p0.y, p1.y, p2.y, p3.y), dc(p0.x, p1.x, p2.x, p3.x), dc(p0.y, p1.y, p2.y, p3.y)];
}

function splineSeg(pts: Pt[], closed: boolean, tans: Tan[] | null): Seg {
  const curve = { pts, closed, tans };
  const spans = closed ? pts.length : pts.length - 1;
  const n = spans * SPLINE_STEPS;
  const cum = [0];
  let [px, py] = splineAt(curve, 0, 0);
  let len = 0;
  for (let g = 1; g <= n; g++) {
    const i = Math.min(spans - 1, Math.floor(g / SPLINE_STEPS));
    const [x, y] = splineAt(curve, i, (g - i * SPLINE_STEPS) / SPLINE_STEPS);
    len += Math.hypot(x - px, y - py);
    cum.push(len);
    px = x; py = y;
  }
  return { k: "spline", pts, closed, tans, n, cum, len, rev: false };
}

/** A curve of the sketch as a path piece, or null for what is not one (a point,
 *  text, a degenerate shape). Closed shapes run counter-clockwise from a fixed
 *  corner, which is only ever the seam of a path nobody can see. */
function pieceOf(e: ResolvedEntity): Piece | null {
  const open = (segs: Seg[], sx: number, sy: number, ex: number, ey: number): Piece => ({ segs, closed: false, sx, sy, ex, ey });
  const loop = (segs: Seg[], x: number, y: number): Piece => ({ segs, closed: true, sx: x, sy: y, ex: x, ey: y });
  const poly = (p: [number, number][]): Seg[] => p.slice(1).map((q, i) => lineSeg(p[i]![0], p[i]![1], q[0], q[1]));
  switch (e.type) {
    case "line":
      return open([lineSeg(e.x1, e.y1, e.x2, e.y2)], e.x1, e.y1, e.x2, e.y2);
    case "arc":
      return open([arcSeg(e.x1, e.y1, e.x2, e.y2, e.mx, e.my)], e.x1, e.y1, e.x2, e.y2);
    case "circle":
      return e.radius > 0 ? loop([circleSeg(e.x, e.y, e.radius)], e.x + e.radius, e.y) : null;
    case "rectangle": {
      const hw = e.width / 2, hh = e.height / 2;
      const c: [number, number][] = [[e.x - hw, e.y - hh], [e.x + hw, e.y - hh], [e.x + hw, e.y + hh], [e.x - hw, e.y + hh], [e.x - hw, e.y - hh]];
      return loop(poly(c), c[0]![0], c[0]![1]);
    }
    case "polygon": {
      const n = Math.max(3, Math.round(e.sides));
      const a = (e.angle * Math.PI) / 180;
      const c: [number, number][] = [];
      for (let i = 0; i <= n; i++) {
        const k = i % n;
        c.push([e.x + Math.cos(a + (k / n) * TAU) * e.radius, e.y + Math.sin(a + (k / n) * TAU) * e.radius]);
      }
      return loop(poly(c), c[0]![0], c[0]![1]);
    }
    case "slot": {
      const L = Math.hypot(e.x2 - e.x1, e.y2 - e.y1), w = e.width / 2;
      if (L < 1e-9 || w <= 0) return null;
      const ux = (e.x2 - e.x1) / L, uy = (e.y2 - e.y1) / L, nx = -uy * w, ny = ux * w;
      const segs = [
        lineSeg(e.x1 - nx, e.y1 - ny, e.x2 - nx, e.y2 - ny),
        arcSeg(e.x2 - nx, e.y2 - ny, e.x2 + nx, e.y2 + ny, e.x2 + ux * w, e.y2 + uy * w),
        lineSeg(e.x2 + nx, e.y2 + ny, e.x1 + nx, e.y1 + ny),
        arcSeg(e.x1 + nx, e.y1 + ny, e.x1 - nx, e.y1 - ny, e.x1 - ux * w, e.y1 - uy * w),
      ];
      return loop(segs, e.x1 - nx, e.y1 - ny);
    }
    case "spline": {
      const pts = e.points;
      const first = pts[0], last = pts[pts.length - 1];
      if (!first || !last) return null;
      const tans = splineHandles(e);
      if (e.closed) return pts.length >= 3 ? loop([splineSeg(pts, true, tans)], first.x, first.y) : null;
      if (pts.length < 2) return null;
      // two points with no handle draw as the straight line between them (splinePolyline)
      if (pts.length === 2 && !tans) return open([lineSeg(first.x, first.y, last.x, last.y)], first.x, first.y, last.x, last.y);
      return open([splineSeg(pts, false, tans)], first.x, first.y, last.x, last.y);
    }
    case "projected": {
      const cv = e.curve;
      if (cv.kind === "line") return open([lineSeg(cv.x1, cv.y1, cv.x2, cv.y2)], cv.x1, cv.y1, cv.x2, cv.y2);
      if (cv.kind === "arc") return open([arcSeg(cv.x1, cv.y1, cv.x2, cv.y2, cv.mx, cv.my)], cv.x1, cv.y1, cv.x2, cv.y2);
      if (cv.kind === "circle") return cv.r > 0 ? loop([circleSeg(cv.x, cv.y, cv.r)], cv.x + cv.r, cv.y) : null;
      if (cv.kind === "poly" && cv.pts.length >= 2) {
        const a = cv.pts[0]!, b = cv.pts[cv.pts.length - 1]!;
        // sidecar coordinates are exact, so plain equality is the closure test (projEndSamples)
        if (a[0] === b[0] && a[1] === b[1]) return loop(poly(cv.pts), a[0], a[1]);
        return open(poly(cv.pts), a[0], a[1], b[0], b[1]);
      }
      return null;
    }
    default:
      return null;
  }
}

function reversedSeg(s: Seg): Seg {
  if (s.k === "line") return { ...s, ax: s.bx, ay: s.by, bx: s.ax, by: s.ay };
  if (s.k === "arc") return { ...s, a0: s.a0 + s.sweep, sweep: -s.sweep };
  return { ...s, rev: !s.rev };
}

function reversedPiece(p: Piece): Piece {
  return { segs: p.segs.map(reversedSeg).reverse(), closed: p.closed, sx: p.ex, sy: p.ey, ex: p.sx, ey: p.sy };
}

const near = (ax: number, ay: number, bx: number, by: number) => Math.hypot(ax - bx, ay - by) <= PATH_JOIN_EPS;

/** The path named by `ids`, ordered end to end, or null when none of it is a
 *  curve. The FIRST id leads: its direction is the path's direction. When it is
 *  a closed curve (a circle, a rectangle, a closed spline) it is the whole path.
 *  Otherwise the open curves that join it end to end are walked on from its end
 *  and then back from its start, each joining curve taken the first time (in
 *  `ids` order) it fits; a curve that does not join the chain, or joins only at
 *  a branch already taken, is left out. `exclude` (the pattern's own sources)
 *  never counts as path. */
export function pathChain(ids: readonly string[], byId: Map<string, ResolvedEntity>, exclude: ReadonlySet<string>): PathChain | null {
  const pieces: Piece[] = [];
  for (const id of ids) {
    if (exclude.has(id)) continue;
    const e = byId.get(id);
    const p = e ? pieceOf(e) : null;
    if (p) pieces.push(p);
  }
  const first = pieces[0];
  if (!first) return null;
  let order: Piece[] = [first];
  let closed = first.closed;
  if (!closed) {
    const used = new Set<number>([0]);
    let { sx: hx, sy: hy, ex: tx, ey: ty } = first;
    const grow = (atTail: boolean) => {
      for (;;) {
        if (near(hx, hy, tx, ty)) return; // back where it started: a loop
        let found = -1;
        let piece: Piece | null = null;
        for (let j = 0; j < pieces.length; j++) {
          const p = pieces[j]!;
          if (used.has(j) || p.closed) continue;
          if (atTail) {
            if (near(p.sx, p.sy, tx, ty)) { found = j; piece = p; break; }
            if (near(p.ex, p.ey, tx, ty)) { found = j; piece = reversedPiece(p); break; }
          } else {
            if (near(p.ex, p.ey, hx, hy)) { found = j; piece = p; break; }
            if (near(p.sx, p.sy, hx, hy)) { found = j; piece = reversedPiece(p); break; }
          }
        }
        if (found < 0 || !piece) return;
        used.add(found);
        if (atTail) { order.push(piece); tx = piece.ex; ty = piece.ey; }
        else { order = [piece, ...order]; hx = piece.sx; hy = piece.sy; }
      }
    };
    grow(true);
    grow(false);
    closed = near(hx, hy, tx, ty);
  }
  const segs = order.flatMap((p) => p.segs).filter((s) => s.len > 1e-12);
  const ends: number[] = [];
  let len = 0;
  for (const s of segs) { len += s.len; ends.push(len); }
  if (!(len > 1e-9)) return null;
  return { segs, ends, len, closed };
}

/** Point and tangent angle (radians, in the path's direction) of segment `s`
 *  at arc length `d` along it. */
function segPoint(s: Seg, d: number): PathPoint {
  if (s.k === "line") {
    const f = s.len > 0 ? d / s.len : 0;
    return { x: s.ax + (s.bx - s.ax) * f, y: s.ay + (s.by - s.ay) * f, ang: Math.atan2(s.by - s.ay, s.bx - s.ax) };
  }
  if (s.k === "arc") {
    const a = s.a0 + (s.len > 0 ? (d / s.len) * s.sweep : 0);
    const sg = s.sweep >= 0 ? 1 : -1;
    return { x: s.cx + Math.cos(a) * s.r, y: s.cy + Math.sin(a) * s.r, ang: Math.atan2(sg * Math.cos(a), -sg * Math.sin(a)) };
  }
  const dd = s.rev ? s.len - d : d;
  // the sample interval holding dd: cum[g] <= dd <= cum[g + 1]
  let lo = 0, hi = s.n;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (s.cum[mid]! <= dd) lo = mid;
    else hi = mid;
  }
  const span = s.cum[lo + 1]! - s.cum[lo]!;
  const f = span > 0 ? Math.min(1, Math.max(0, (dd - s.cum[lo]!) / span)) : 0;
  const i = Math.min(Math.floor(lo / SPLINE_STEPS), (s.closed ? s.pts.length : s.pts.length - 1) - 1);
  const t = (lo - i * SPLINE_STEPS + f) / SPLINE_STEPS;
  const [x, y, dx, dy] = splineAt(s, i, t);
  return { x, y, ang: s.rev ? Math.atan2(-dy, -dx) : Math.atan2(dy, dx) };
}

/** The point at arc length `s` from the path's start (wrapped round a closed
 *  path), with the tangent angle there. At a joint (within STATION_TIE) the
 *  segment ending there answers, and that holds at a closed path's seam too:
 *  the last segment ends there. So copies on successive corners each turn by
 *  the corner they passed. */
export function pathPointAt(c: PathChain, s: number): PathPoint {
  let d = s;
  if (c.closed) d = ((d % c.len) + c.len) % c.len;
  d = Math.min(c.len, Math.max(0, d));
  if (c.closed && d <= STATION_TIE) d = c.len;
  let i = 0;
  while (i < c.segs.length - 1 && d > c.ends[i]! + STATION_TIE) i++;
  const start = i > 0 ? c.ends[i - 1]! : 0;
  return segPoint(c.segs[i]!, d - start);
}

/** How far Follow path turns a copy: from the path's direction at the source to
 *  its direction at the copy, in (-180, 180] degrees. Half a turn is +180,
 *  whichever side of atan2's cut the two directions fell. */
export function pathTurn(from: number, to: number): number {
  let d = to - from;
  while (d > Math.PI + 1e-9) d -= TAU;
  while (d <= -Math.PI + 1e-9) d += TAU;
  return d;
}

/** The first of [distance, place] candidates that is as near as any (NEAR_TIE). */
function firstNearest(cands: readonly [number, number][]): [number, number] {
  let min = Infinity;
  for (const [dist] of cands) if (dist < min) min = dist;
  return cands.find(([dist]) => dist <= min + NEAR_TIE) ?? [Infinity, 0];
}

/** Nearest place on segment `s` to (x,y): [distance, arc length along it]. */
function segNearest(s: Seg, x: number, y: number): [number, number] {
  if (s.k === "line") {
    const vx = s.bx - s.ax, vy = s.by - s.ay, l2 = vx * vx + vy * vy;
    const f = l2 > 0 ? Math.min(1, Math.max(0, ((x - s.ax) * vx + (y - s.ay) * vy) / l2)) : 0;
    return [Math.hypot(s.ax + vx * f - x, s.ay + vy * f - y), f * s.len];
  }
  if (s.k === "arc") {
    // at the centre every place is as near: the start of the arc
    if (Math.hypot(x - s.cx, y - s.cy) <= NEAR_TIE) return [s.r, 0];
    const sg = s.sweep >= 0 ? 1 : -1;
    const u = ((((Math.atan2(y - s.cy, x - s.cx) - s.a0) * sg) % TAU) + TAU) % TAU;
    if (u <= Math.abs(s.sweep)) return [Math.abs(Math.hypot(x - s.cx, y - s.cy) - s.r), u * s.r];
    const e = segPoint(s, s.len), b = segPoint(s, 0);
    const de = Math.hypot(e.x - x, e.y - y), db = Math.hypot(b.x - x, b.y - y);
    return firstNearest([[db, 0], [de, s.len]]);
  }
  const cands: [number, number][] = [];
  const steps = s.closed ? s.pts.length : s.pts.length - 1;
  let [px, py] = splineAt(s, 0, 0);
  for (let g = 1; g <= s.n; g++) {
    const i = Math.min(steps - 1, Math.floor(g / SPLINE_STEPS));
    const [qx, qy] = splineAt(s, i, (g - i * SPLINE_STEPS) / SPLINE_STEPS);
    const vx = qx - px, vy = qy - py, l2 = vx * vx + vy * vy;
    const f = l2 > 0 ? Math.min(1, Math.max(0, ((x - px) * vx + (y - py) * vy) / l2)) : 0;
    cands.push([Math.hypot(px + vx * f - x, py + vy * f - y), s.cum[g - 1]! + f * (s.cum[g]! - s.cum[g - 1]!)]);
    px = qx; py = qy;
  }
  const [best, at] = firstNearest(cands);
  return [best, s.rev ? s.len - at : at];
}

/** Arc length, from the path's start, of the place on it nearest (x,y); of two
 *  places as near, the first along the path's segments. */
export function pathNearest(c: PathChain, x: number, y: number): number {
  return firstNearest(c.segs.map((s, i) => {
    const [dist, d] = segNearest(s, x, y);
    return [dist, (i > 0 ? c.ends[i - 1]! : 0) + d];
  }))[1];
}

/** Where the copies go, as arc lengths, given the source's own place `s0`.
 *  `count` counts the source, as a circular pattern's does.
 *
 *  fit: closed, the count is spread evenly round the whole loop from the
 *  source (no copy doubles it at the seam); open, from the source to the far
 *  end of the path, both ends included, so a source at one end spreads the
 *  count over the whole length. From the very middle they run forward.
 *  spacing: one copy every `spacing` from the source toward the far end (round
 *  a closed path), and none past the end or round onto the source again. */
export function pathStations(c: PathChain, s0: number, count: number, mode: "fit" | "spacing", spacing: number): number[] {
  const out: number[] = [];
  if (c.closed) {
    if (mode === "fit") {
      const step = c.len / count;
      for (let k = 1; k < count; k++) out.push(s0 + k * step);
    } else if (spacing > 0) {
      for (let k = 1; k < count; k++) {
        if (k * spacing >= c.len - 1e-9) break;
        out.push(s0 + k * spacing);
      }
    }
    return out;
  }
  const dir = s0 <= c.len / 2 + STATION_TIE ? 1 : -1;
  const room = dir > 0 ? c.len - s0 : s0;
  if (mode === "fit") {
    if (count < 2) return out;
    const step = room / (count - 1);
    for (let k = 1; k < count; k++) out.push(s0 + dir * k * step);
  } else if (spacing > 0) {
    for (let k = 1; k < count; k++) {
      if (k * spacing > room + 1e-9) break;
      out.push(s0 + dir * k * spacing);
    }
  }
  return out;
}

/** The point of the sources the path is measured from: the mean of each one's
 *  own reference point (a circle's centre, a line's or a slot's midpoint, an
 *  arc's through-point, a spline's mean fit point). */
export function sourceAnchor(srcs: readonly ResolvedEntity[]): [number, number] {
  let sx = 0, sy = 0, n = 0;
  for (const e of srcs) {
    let p: [number, number] | null = null;
    switch (e.type) {
      case "circle": case "point": case "rectangle": case "polygon": case "text":
        p = [e.x, e.y]; break;
      case "line": case "slot":
        p = [(e.x1 + e.x2) / 2, (e.y1 + e.y2) / 2]; break;
      case "arc":
        p = [e.mx, e.my]; break;
      case "spline":
        if (e.points.length) {
          p = [e.points.reduce((a, q) => a + q.x, 0) / e.points.length, e.points.reduce((a, q) => a + q.y, 0) / e.points.length];
        }
        break;
      default:
        break;
    }
    if (p) { sx += p[0]; sy += p[1]; n++; }
  }
  return n ? [sx / n, sy / n] : [0, 0];
}
