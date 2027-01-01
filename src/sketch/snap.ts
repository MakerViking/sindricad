// Snapping in 2D sketch space. Candidates (endpoints/midpoints/centers from
// existing geometry) are compared to the cursor in SCREEN PIXELS so the snap
// radius is zoom-independent, like mainstream MCAD. Grid snapping is the low-priority
// fallback.

import * as THREE from "three";
import type { DimPlace, ProjectedCurve, ProjectedSource, SketchConstraint } from "../types";
import { POLYGON_CENTRE, RECT_CENTRE, asRound, dimRefPoints, lineOperand, lineOperandAt, refPoint } from "./entityDims";
import { polygonPoints, rectCorners } from "./region";

export type SnapKind =
  | "free"
  | "grid"
  | "endpoint"
  | "midpoint"
  | "center"
  // where two curves a Tangent names touch (modify's tangencyPoints): on both
  // of them, and no solver point, so it snaps the coordinate only
  | "tangent"
  // where two independent curves genuinely CROSS (not a drawn endpoint, not a
  // Tangent's touch) — a snap target only, never a selectable sketch point
  // (bfe23a4b): nothing owns that coordinate the way an endpoint owns its own
  | "crossing"
  | "on-x"
  | "on-y"
  // a vertex of an imported scan, projected onto the sketch plane. Never an
  // entity, so it carries no constraint: the point is placed, not joined.
  | "scan";

/** WHICH solver point a snap candidate IS, when the solver can address it.
 *
 *  Snapping has always copied the coordinate and stopped there, so two points
 *  that coincided the moment you drew them could be driven apart by any later
 *  solve — the deeper half of field report ecc3e0d6 ("the lines should
 *  automatically be constrained"). Carrying the identity is what lets the commit
 *  emit a real `coincident` constraint instead.
 *
 *  `idx` is the `p` that entityDims' `dimRefPoints` gives the point, and
 *  nothing else: that one list is what the dimension picker, the label renderer
 *  and sketchSolve's `endpointPoint` all agree on (line ends 0/1, arc ends 0/1
 *  and centre 2, a circle's or point's single point 0, rectangle corners 0..3 in
 *  `rectCorners` order and its centre 4, polygon corners 0..n-1 and its centre
 *  -1, a slot's centres 0/1, spline and projected-poly ends 0/1). A wrong index still
 *  SOLVES, it just joins the wrong point, so candidatesFromEntities looks every
 *  index up there instead of writing the convention out a second time.
 *
 *  Use the entity's OWN id with a corner index, NEVER the `R~k` edge spelling:
 *  `endpointPoint` consults `rectMap` first, `dimPoint` agrees, and every
 *  dimension and `fix` already record it that way. `R~k` also solves and prunes
 *  identically, but nothing emits it deliberately and it historically rendered
 *  no glyph. */
export interface PointRef {
  id: string;
  idx: number;
}

export interface SnapCandidate {
  p: THREE.Vector2;
  kind: SnapKind;
  priority: number; // higher wins
  /** absent when the solver cannot address this point by INDEX. A line's
   *  MIDPOINT, an arc's through-point and a rectangle side's middle are real
   *  snap targets but not points `dimRefPoints` lists, so there is no `p` to
   *  name — they snap the coordinate and, via `curve` below, the curve as a
   *  whole rather than one of its points. */
  ref?: PointRef;
  /** set instead of `ref` for an ON-CURVE candidate (presently: a midpoint) —
   *  the curve id `snapPointOns` constrains a placed point to with `pointOn`,
   *  the same id a line/circle/arc/rect-or-poly-or-slot-edge constraint takes
   *  as `curve` (sketchSolve's `kindOf`). Mutually exclusive with `ref`: a
   *  candidate is either one of a curve's own named points or a spot on it. */
  curve?: string;
  /** a vertex of a projected curve's tessellation: a spot on the model's edge
   *  that nobody drew, there only because the curve was sampled. `snap` lets
   *  it win only when no real point is in reach (see SAMPLES_YIELD). */
  sample?: true;
}

export interface SnapResult {
  point: THREE.Vector2;
  kind: SnapKind;
  ref?: PointRef;
  curve?: string;
}

/** How far a drawn end may sit from the point it snapped to and still count as
 *  ON it. A snap copies the coordinate exactly; what is left is the float noise
 *  of rebuilding the end from a length and an angle (computeGeometry), around
 *  1e-13 mm. Anything the user could see is far above this, and so is the
 *  solver's own 0.001 mm merge bucket (sketchSolve's coincKey). */
export const JOIN_TOL = 1e-6;

/** The `coincident` constraints a freshly drawn entity owes to the snaps that
 *  PLACED it — `startRef`/`endRef` being whatever its first and second clicks
 *  landed on, or null where they landed on nothing. A chained line's start is
 *  the previous segment's end, so commitFromCursor hands that end in as its
 *  `startRef` whether or not anything was snapped there.
 *
 *  Emitted only for the solver points a click actually PUTS somewhere:
 *   - a LINE or ARC: its start (idx 0) and end (idx 1);
 *   - an ARC's centre (idx 2) too, from `centerRef`, which only the centre-point
 *     arc passes: its first click places the centre. (The end click of that
 *     tool only picks an angle, so its ref joins only where the end really
 *     landed on the point, like a typed length below.)
 *   - a RECTANGLE's corners. Corner to corner, both clicks are corners; drawn
 *     from the centre, only the second is, and the first, passed as
 *     `centerRef`, is its centre (point 4). WHICH corner a click is depends on
 *     the way the drag went, so it is the one of `dimRefPoints` that sits on
 *     the snapped point, never an assumed 0: the two corner orders in this
 *     codebase agree on corner 0 and nowhere else.
 *   - a POINT's one point (idx 0), from `startRef`: the Point tool's click.
 *  - a SPLINE's ends (0 and 1; a closed spline only 0). Its interior fit
 *    points have no index, so a snap under one of those is only a coordinate.
 *  - a POLYGON's centre, from `centerRef`, and the corner its second click
 *    placed (corner 0, whose direction the polygon's angle is), from `endRef`.
 *  - a SLOT's two arc centres (0 and 1). Its third click is a width, no point.
 *  - a CIRCLE's centre (idx 0), from `startRef`: the Circle tool's first
 *    click places the centre. Its second click lands on the rim, which is no
 *    solver point, so `endRef` is never joined. Without this a circle drawn
 *    centred on the origin, a point or an arc's centre only LOOKED attached:
 *    the next solve was free to slide it off, and a circle meant to share an
 *    arc's centre ended up beside it (GitHub #85).
 *
 *  Refuses the three ways a coincident can be nonsense, matching what the manual
 *  Coincident tool already refuses: the same entity on both sides (it would
 *  collapse the shape), a reference to an entity that no longer exists, and a
 *  duplicate of a constraint already present.
 *
 *  And refuses a ref the end did not actually land on. The refs are what the
 *  CURSOR snapped to, which is the entity's end only when nothing else placed
 *  it: a typed length or angle puts the end somewhere along the cursor's ray,
 *  and the hovered point's ref then names a point the line never reached. A
 *  coincident there makes the next solve drag the end onto it (a typed 10 mm
 *  line solved to 20 mm). So the join is emitted only where the end sits on
 *  the ref's point, within JOIN_TOL.
 *
 *  Pure, and separate from SketchMode, because constructing a real SketchMode
 *  boots the viewport and solver — which is how arcs came to have an emission
 *  branch that nothing could reach and no test could see. */
export function snapCoincidences(
  entity: ResolvedEntity,
  startRef: PointRef | null,
  endRef: PointRef | null,
  entities: ResolvedEntity[],
  constraints: SketchConstraint[],
  centerRef: PointRef | null = null,
): SketchConstraint[] {
  const corners = [0, 1, 2, 3];
  /** each click's ref, and the solver points of `entity` that click can have placed */
  const placed: [PointRef | null, number[]][] =
    entity.type === "line" ? [[startRef, [0]], [endRef, [1]]]
    : entity.type === "arc" ? [[startRef, [0]], [endRef, [1]], [centerRef, [2]]]
    : entity.type === "rectangle" ? [[startRef, corners], [endRef, corners], [centerRef, [RECT_CENTRE]]]
    : entity.type === "point" || entity.type === "circle" ? [[startRef, [0]]]
    : entity.type === "spline" ? (entity.closed ? [[startRef, [0]]] : [[startRef, [0]], [endRef, [1]]])
    : entity.type === "polygon" ? [[centerRef, [POLYGON_CENTRE]], [endRef, [0]]]
    : entity.type === "slot" ? [[startRef, [0]], [endRef, [1]]]
    : [];
  const out: SketchConstraint[] = [];
  for (const [ref, candidates] of placed) {
    if (!ref) continue;
    if (ref.id === entity.id) continue; // cannot join a thing to itself
    const target = entities.find((e) => e.id === ref.id);
    if (!target) continue; // target is gone
    const there = refPoint(target, ref.idx);
    if (!there) continue;
    const idx = candidates.find((k) => {
      const here = refPoint(entity, k);
      return !!here && there.distanceTo(here) <= JOIN_TOL;
    });
    if (idx === undefined) continue; // the point landed elsewhere
    const joins = (c: SketchConstraint) =>
      c.type === "coincident"
      && ((c.e1 === ref.id && c.p1 === ref.idx && c.e2 === entity.id && c.p2 === idx)
        || (c.e2 === ref.id && c.p2 === ref.idx && c.e1 === entity.id && c.p1 === idx));
    if (constraints.some(joins)) continue;
    out.push({ type: "coincident", e1: ref.id, p1: ref.idx, e2: entity.id, p2: idx });
  }
  return out;
}

/** A curve a click actually landed ON (a midpoint, not one of the curve's own
 *  named points) and where: `snapCoincidences`'s `PointRef` has an index to
 *  re-look the target point up by; a curve has no such index, so this carries
 *  the landed position instead. */
export interface CurveRef {
  id: string;
  at: THREE.Vector2;
  /** The click took this LINE's midpoint snap (a line, a shape's side, a
   *  projected line): the join is a midpoint, not just a point on the line
   *  (report a0dc70e5). See curveRefOf. */
  midpoint?: boolean;
}

/** The CurveRef a snap hit names, or null when it landed on no curve. A
 *  midpoint snap is marked only on a line operand: an arc's "midpoint"
 *  candidate is its through-point, which need not be its middle, and the
 *  midpoint constraint only solves against a line (sketchSolve). */
export function curveRefOf(
  hit: { kind: SnapKind; curve?: string | undefined },
  at: THREE.Vector2,
  entities: readonly ResolvedEntity[],
): CurveRef | null {
  if (!hit.curve) return null;
  const ref: CurveRef = { id: hit.curve, at: at.clone() };
  if (hit.kind !== "midpoint") return ref;
  const cut = hit.curve.indexOf("~");
  const owner = entities.find((e) => e.id === (cut < 0 ? hit.curve : hit.curve!.slice(0, cut)));
  return owner && lineOperand(new Map([[owner.id, owner]]), hit.curve) ? { ...ref, midpoint: true } : ref;
}

/** The `pointOn` constraints a freshly drawn entity owes to snaps that placed
 *  one of its points on the MIDDLE of an existing line, arc or
 *  rectangle/polygon/slot edge — or the `midpoint` one, where the snap was a
 *  line's midpoint (CurveRef.midpoint), the way a snap onto an endpoint is a
 *  coincident and not merely a point on the line. An on-curve snap, never the curve's own
 *  endpoints/corners/centre (that join is `snapCoincidences`'s: a candidate's
 *  `ref` and `curve` are mutually exclusive, so one commit never emits both
 *  for the same click).
 *
 *  Mirrors `snapCoincidences`'s shape exactly, including WHICH of the entity's
 *  points a click could have placed (`placed`) and the same "landed
 *  elsewhere" refusal — except matched by POSITION against `ref.at` rather
 *  than by looking up a target point's index, because a curve names no point
 *  of its own to look up. */
export function snapPointOns(
  entity: ResolvedEntity,
  startRef: CurveRef | null,
  endRef: CurveRef | null,
  constraints: SketchConstraint[],
  centerRef: CurveRef | null = null,
): SketchConstraint[] {
  const corners = [0, 1, 2, 3];
  const placed: [CurveRef | null, number[]][] =
    entity.type === "line" ? [[startRef, [0]], [endRef, [1]]]
    : entity.type === "arc" ? [[startRef, [0]], [endRef, [1]], [centerRef, [2]]]
    : entity.type === "rectangle" ? [[startRef, corners], [endRef, corners], [centerRef, [RECT_CENTRE]]]
    : entity.type === "point" || entity.type === "circle" ? [[startRef, [0]]]
    : entity.type === "spline" ? (entity.closed ? [[startRef, [0]]] : [[startRef, [0]], [endRef, [1]]])
    : entity.type === "polygon" ? [[centerRef, [POLYGON_CENTRE]], [endRef, [0]]]
    : entity.type === "slot" ? [[startRef, [0]], [endRef, [1]]]
    : [];
  const out: SketchConstraint[] = [];
  for (const [ref, candidates] of placed) {
    if (!ref) continue;
    if (ref.id === entity.id || ref.id.startsWith(`${entity.id}~`)) continue; // cannot join a thing to itself
    const idx = candidates.find((k) => {
      const here = refPoint(entity, k);
      return !!here && ref.at.distanceTo(here) <= JOIN_TOL;
    });
    if (idx === undefined) continue; // the point landed elsewhere
    const already = (c: SketchConstraint) =>
      (c.type === "pointOn" && c.e === entity.id && c.p === idx && c.curve === ref.id)
      || (c.type === "midpoint" && c.e === entity.id && c.p === idx && c.line === ref.id)
      || (c.type === "coincident" && ((c.e1 === entity.id && c.p1 === idx) || (c.e2 === entity.id && c.p2 === idx)));
    if (constraints.some(already)) continue;
    out.push(ref.midpoint
      ? { type: "midpoint", e: entity.id, p: idx, line: ref.id }
      : { type: "pointOn", e: entity.id, p: idx, curve: ref.id });
  }
  return out;
}

/** How many screen pixels of "about equally close" two in-tolerance candidates
 *  get before priority stops being allowed to override which one is nearer.
 *
 *  The old rule picked the highest-priority candidate anywhere in tolerance,
 *  distance only breaking a tie between two candidates of THE SAME priority.
 *  That let a circle's centre (priority 90), sitting exactly under the
 *  cursor, lose to that same circle's own endpoint-priority (100) candidate
 *  a few mm away, as long as both were within `pixelTol` — a construction
 *  line meant for the centre landed on the rim instead (9bb9e91c, Doug).
 *
 *  2px: small enough that two targets a user can tell apart by eye never
 *  pick the farther one on priority alone, large enough that a cursor a
 *  fraction of a pixel off the exact tie point still reads as a tie (the
 *  existing "higher priority wins when about equally close" case below). */
const PRIORITY_TIE_PX = 2;

/* SAMPLES_YIELD: a projected curve's interior tessellation vertices (`sample`)
 * take part in a snap only when no real point is in reach. Under the nearest-
 * wins rule above they beat the curve's own END whenever the cursor was nearer
 * the last sample, and nothing on screen tells the two apart: both show the
 * endpoint marker, and the projected curve itself is drawn across the gap
 * between them. Report 42cb159c (Doug): an arc meant to start where a
 * projected corner ends started on its last sample, 0.40 mm short, the line
 * drawn next started on the real end, and the sweep along the two followed
 * only the line. */

/** How far, in screen pixels, a snap reaches. */
export const SNAP_PX = 10;

export function snap(
  raw: THREE.Vector2,
  candidates: SnapCandidate[],
  toScreen: (p: THREE.Vector2) => { x: number; y: number },
  gridStep: number,
  pixelTol = SNAP_PX,
): SnapResult {
  const rawScreen = toScreen(raw);
  const inRange: { c: SnapCandidate; d: number }[] = [];
  for (const c of candidates) {
    const s = toScreen(c.p);
    const d = Math.hypot(s.x - rawScreen.x, s.y - rawScreen.y);
    if (d <= pixelTol) inRange.push({ c, d });
  }

  let best: SnapCandidate | null = null;
  const real = inRange.filter((x) => !x.c.sample);
  const pool = real.length ? real : inRange; // SAMPLES_YIELD
  if (pool.length) {
    const d0 = Math.min(...pool.map((x) => x.d));
    let bestD = Infinity;
    for (const { c, d } of pool) {
      // only a candidate about as close as the single nearest one may win on
      // priority — one that is genuinely farther away is a DIFFERENT point,
      // however strong its kind, and distance alone decides which one the
      // cursor meant.
      if (d > d0 + PRIORITY_TIE_PX) continue;
      if (!best || c.priority > best.priority || (c.priority === best.priority && d < bestD)) {
        best = c;
        bestD = d;
      }
    }
  }

  if (best) {
    return {
      point: best.p.clone(),
      kind: best.kind,
      ...(best.ref ? { ref: best.ref } : {}),
      ...(best.curve ? { curve: best.curve } : {}),
    };
  }

  if (gridStep <= 0) return { point: raw.clone(), kind: "free" }; // grid snap off

  // grid fallback (always available, lowest priority)
  const gx = Math.round(raw.x / gridStep) * gridStep;
  const gy = Math.round(raw.y / gridStep) * gridStep;
  const gridP = new THREE.Vector2(gx, gy);
  const gs = toScreen(gridP);
  if (Math.hypot(gs.x - rawScreen.x, gs.y - rawScreen.y) <= pixelTol) {
    return { point: gridP, kind: "grid" };
  }

  return { point: raw.clone(), kind: "free" };
}

/** snap candidates from resolved sketch entities (numbers, not params) */
export function candidatesFromEntities(
  entities: ResolvedEntity[],
): SnapCandidate[] {
  const out: SnapCandidate[] = [];

  for (const e of entities) {
    // A candidate's solver index is looked up, never written out here: it is
    // the `p` of whichever of the entity's dimRefPoints sits on it, and a
    // candidate none of them sits on (a midpoint) gets no ref. Hand-written indices covered lines, arcs, points and rectangle
    // corners and silently left circle centres and projected endpoints out,
    // though the solver resolves both.
    const refs = dimRefPoints(e);
    const add = (x: number, y: number, kind: SnapKind, priority: number, curve?: string, sample = false) => {
      const r = refs.find((q) => Math.abs(q.pos.x - x) <= JOIN_TOL && Math.abs(q.pos.y - y) <= JOIN_TOL);
      out.push({
        p: new THREE.Vector2(x, y), kind, priority,
        ...(r ? { ref: { id: e.id, idx: r.p } } : curve ? { curve } : {}),
        ...(sample ? { sample: true as const } : {}),
      });
    };
    if (e.type === "line") {
      add(e.x1, e.y1, "endpoint", 100);
      add(e.x2, e.y2, "endpoint", 100);
      add((e.x1 + e.x2) / 2, (e.y1 + e.y2) / 2, "midpoint", 80, e.id);
    } else if (e.type === "rectangle") {
      const hw = e.width / 2;
      const hh = e.height / 2;
      // rectCorners, NOT a nested sx/sy loop. The loop this replaces walked
      // bl, tl, br, tr while the solver indexes corners bl, br, tr, tl. The
      // index now comes from dimRefPoints whatever order these are added in,
      // but one corner order in the file is still the one to keep.
      for (const c of rectCorners(e.x, e.y, e.width, e.height)) add(c.x, c.y, "endpoint", 100);
      add(e.x, e.y, "center", 90);
      // edge midpoints
      add(e.x, e.y + hh, "midpoint", 80, lineOperandAt(e, { x: e.x, y: e.y + hh }) ?? undefined);
      add(e.x, e.y - hh, "midpoint", 80, lineOperandAt(e, { x: e.x, y: e.y - hh }) ?? undefined);
      add(e.x + hw, e.y, "midpoint", 80, lineOperandAt(e, { x: e.x + hw, y: e.y }) ?? undefined);
      add(e.x - hw, e.y, "midpoint", 80, lineOperandAt(e, { x: e.x - hw, y: e.y }) ?? undefined);
    } else if (e.type === "circle") {
      add(e.x, e.y, "center", 90);
    } else if (e.type === "polygon") {
      // A polygon's centre and corners, and a slot's two arc centres, are where
      // a Rotate or Move wants its pivot, and none of them was offered: rotating
      // a polygon in place meant guessing its centre (reports a237de6b,
      // ffae1a6e). They are solver points too now (dimRefPoints), so a line
      // drawn from one records the join, as from a rectangle's corner.
      add(e.x, e.y, "center", 90);
      const pts = polygonPoints(e.x, e.y, e.radius, e.sides, (e.angle * Math.PI) / 180);
      pts.forEach((v, i) => {
        add(v.x, v.y, "endpoint", 100);
        // a side's midpoint, same as a rectangle edge's: the solver has no
        // index for it (not in dimRefPoints), so it snaps the coordinate and
        // joins via `curve` (lineOperandAt's `${e.id}~k` side id), never a ref.
        const n = pts[(i + 1) % pts.length]!;
        const mx = (v.x + n.x) / 2;
        const my = (v.y + n.y) / 2;
        add(mx, my, "midpoint", 80, lineOperandAt(e, { x: mx, y: my }) ?? undefined);
      });
    } else if (e.type === "slot") {
      add(e.x1, e.y1, "center", 90);
      add(e.x2, e.y2, "center", 90);
      // the slot's two STRAIGHT sides, offset off the centreline by half the
      // width — f0b6dcfc: these had no midpoint at all, so a slot could not
      // be snapped to or measured from its flat like a rectangle can.
      const dx = e.x2 - e.x1;
      const dy = e.y2 - e.y1;
      const len = Math.hypot(dx, dy);
      if (len > JOIN_TOL) {
        const nx = -dy / len;
        const ny = dx / len;
        const hw = e.width / 2;
        const cx = (e.x1 + e.x2) / 2;
        const cy = (e.y1 + e.y2) / 2;
        add(cx + nx * hw, cy + ny * hw, "midpoint", 80, lineOperandAt(e, { x: cx + nx * hw, y: cy + ny * hw }) ?? undefined);
        add(cx - nx * hw, cy - ny * hw, "midpoint", 80, lineOperandAt(e, { x: cx - nx * hw, y: cy - ny * hw }) ?? undefined);
      }
    } else if (e.type === "arc") {
      add(e.x1, e.y1, "endpoint", 100);
      add(e.x2, e.y2, "endpoint", 100);
      add(e.mx, e.my, "midpoint", 80, e.id); // the through-point is not a solver point
      // The centre is drawn as a "+" and is solver point 2, but was never
      // offered, so a Rotate about an arc's centre could not land on it. Same
      // rule as a projected arc's centre below (asRound).
      const round = asRound(e);
      if (round) add(round.x, round.y, "center", 90);
    } else if (e.type === "spline") {
      // Only the ENDS get a ref: endpointPoint maps idx 0 to the first fit
      // point and anything else to the LAST, so an interior fit point has no
      // index of its own. Interior points still snap, silently.
      for (const p of e.points) add(p.x, p.y, "endpoint", 100);
    } else if (e.type === "point") {
      add(e.x, e.y, "endpoint", 110); // a placed point is a strong snap target
    } else if (e.type === "projected") {
      // projected reference curves snap like their native counterparts — that's
      // half the point of projecting. Centers come from asRound (the one
      // circumcenter-for-projected-arc rule). Poly interior vertices are
      // SAMPLES, not real model points, so they snap weakly (60) and give way
      // to any real point in reach (SAMPLES_YIELD).
      const round = asRound(e);
      if (round) add(round.x, round.y, "center", 90);
      const cv = e.curve;
      if (cv.kind === "line") {
        add(cv.x1, cv.y1, "endpoint", 100);
        add(cv.x2, cv.y2, "endpoint", 100);
        add((cv.x1 + cv.x2) / 2, (cv.y1 + cv.y2) / 2, "midpoint", 80, e.id);
      } else if (cv.kind === "arc") {
        add(cv.x1, cv.y1, "endpoint", 100);
        add(cv.x2, cv.y2, "endpoint", 100);
        add(cv.mx, cv.my, "midpoint", 80, e.id); // exact model point, same as native arcs
      } else if (cv.kind === "poly") {
        const pts = cv.pts;
        pts.forEach(([x, y], i) => {
          const isEnd = i === 0 || i === pts.length - 1;
          add(x, y, "endpoint", isEnd ? 100 : 60, undefined, !isEnd);
        });
      } else if (cv.kind === "point") {
        add(cv.x, cv.y, "endpoint", 110); // as strong as a placed point
      }
    }
  }
  return out;
}

// `id` is the stable in-session identity constraints reference (see ./id.ts).
// `dimPlace` mirrors SketchEntity's badge-label placement (see types.ts) — it's
// plain numbers already, so it survives resolution as a structural copy.
export type ResolvedEntity =
  | { type: "line"; id: string; x1: number; y1: number; x2: number; y2: number; construction?: boolean; dimPlace?: DimPlace }
  | { type: "rectangle"; id: string; width: number; height: number; x: number; y: number; construction?: boolean; dimPlace?: DimPlace }
  | { type: "circle"; id: string; radius: number; x: number; y: number; construction?: boolean; dimPlace?: DimPlace }
  | { type: "arc"; id: string; x1: number; y1: number; x2: number; y2: number; mx: number; my: number; construction?: boolean }
  | { type: "spline"; id: string; points: { x: number; y: number }[]; asDrawn?: true; closed?: true;
      tangents?: (null | { x: number; y: number })[]; construction?: boolean }
  | { type: "point"; id: string; x: number; y: number; construction?: boolean }
  // parametric shapes (rigid: the solver skips them; edited via their params)
  | { type: "polygon"; id: string; x: number; y: number; radius: number; sides: number; angle: number; construction?: boolean; dimPlace?: DimPlace }
  | { type: "slot"; id: string; x1: number; y1: number; x2: number; y2: number; width: number; construction?: boolean; dimPlace?: DimPlace }
  | { type: "text"; id: string; text: string; x: number; y: number; height: number;
      font?: string; style?: "regular" | "bold" | "italic" | "bolditalic";
      align?: "left" | "center" | "right"; angle: number;
      pathRef?: string; positionOnPath?: number; boxWidth?: number; construction?: boolean }
  // projected reference geometry (fixed/linked): the curve is already plain
  // numbers, so resolution is a structural pass-through
  | { type: "projected"; id: string; source: ProjectedSource; curve: ProjectedCurve; stale?: true; construction?: boolean };
