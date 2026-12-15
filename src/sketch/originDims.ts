// Quick origin dimensions: select something, press H or V, and it gets a
// dimension from the origin (a tester's FreeCAD habit). H is the horizontal
// distance, measured from the VERTICAL origin axis; V is the vertical distance,
// measured from the HORIZONTAL one.
//
// Nothing here invents a dimension of its own. Each pick is handed to the
// Dimension tool's own pair matrix (resolveDim) together with the origin axis,
// exactly as if the user had clicked the pick and then the axis with D armed,
// so what lands in the sketch is the same p2lDistance a hand-made one is: the
// same operand spelling, the same side handling (p2l_distance is unsigned and
// the solve moves a point continuously, so a retyped value keeps it on the side
// it was on, as for the hand-made one), the same refusals with the same words.
//
// The one decision that is this file's: which operand a pick stands for.
//  - a point (an end, a corner, a centre, a standalone point) is itself;
//  - a circle or an arc is its centre (reduce() already does that);
//  - a line, or a side of a rectangle or polygon, parallel to the axis it is
//    measured from is the line, so H on an upright line is its distance from
//    the vertical axis (the parallel-lines distance, which holds the line
//    parallel to the axis the way the hand-made one does). Any other line is
//    its start point.

import { t } from "../i18n";
import type { ResolvedEntity } from "./snap";
import { PARALLEL_EPS, resolveDim, type DimResolution, type DimTarget } from "./dimensionTool";
import { asLineSeg, asRound, dimRefPoints } from "./entityDims";
import { ORIGIN_X_ID, ORIGIN_Y_ID, isOriginGeometry } from "./origin";
import type { SketchConstraint } from "../types";

/** "h": horizontal distance from the origin; "v": vertical. */
export type OriginAxis = "h" | "v";

/** The origin axis a dimension of `axis` measures FROM: a horizontal distance
 *  runs to the vertical (Y) axis, a vertical one to the horizontal (X) axis. */
export const originDimAxisId = (axis: OriginAxis): string => (axis === "h" ? ORIGIN_Y_ID : ORIGIN_X_ID);

/** Is the segment a→b parallel to the axis `axis` measures from? Same
 *  tolerance as the Dimension tool's own parallel test, so a line this calls
 *  parallel is one resolveDim gives a distance (not an angle) for. */
function parallelToAxis(ax: number, ay: number, bx: number, by: number, axis: OriginAxis): boolean {
  const len = Math.hypot(bx - ax, by - ay);
  if (len < 1e-9) return false;
  // sine of the angle to the axis: the across-axis component of the direction
  const across = axis === "h" ? Math.abs(bx - ax) / len : Math.abs(by - ay) / len;
  return across < PARALLEL_EPS;
}

/** The point of `e` at dimRefPoints index `p` as a point pick, or null. */
function pointPick(e: ResolvedEntity, p: number): DimTarget | null {
  const r = dimRefPoints(e).find((q) => q.p === p);
  return r ? { kind: "point", e, p, pos: r.pos.clone() } : null;
}

/** What one pick is dimensioned AS for an H/V press (see the file comment), or
 *  null when it names nothing that has a distance from the origin: the origin
 *  itself, a whole spline, text, a slot side that is not parallel. */
export function originDimOperand(src: DimTarget, axis: OriginAxis): DimTarget | null {
  const e = src.e;
  if (isOriginGeometry(e.id)) return null;
  if (src.kind === "point") return src;
  if (src.kind === "edge") {
    if (parallelToAxis(src.a.x, src.a.y, src.b.x, src.b.y, axis)) return src;
    // a rectangle's or polygon's side k starts at corner k (dimensionTool's
    // edgeEnds); a slot side has no point of its own to stand for it
    return e.type === "rectangle" || e.type === "polygon" ? pointPick(e, src.k) : null;
  }
  const ls = asLineSeg(e);
  if (ls) return parallelToAxis(ls.x1, ls.y1, ls.x2, ls.y2, axis) ? { kind: "entity", e } : pointPick(e, 0);
  if (asRound(e)) return { kind: "entity", e }; // reduce() makes it its centre
  // a standalone point (or a projected one) selected whole is its one point
  const pts = dimRefPoints(e);
  return pts.length === 1 ? pointPick(e, pts[0]!.p) : null;
}

/** The Dimension tool's resolution of `src` against the origin axis: a plan to
 *  commit, or the named refusal the tool itself would have toasted. */
export function originDimPlan(src: DimTarget, axis: OriginAxis, entities: ResolvedEntity[]): DimResolution {
  const op = originDimOperand(src, axis);
  const axisEnt = entities.find((x) => x.id === originDimAxisId(axis));
  if (!op || !axisEnt) return { error: "unsupported", message: t("sketch.originDim.unsupported") };
  return resolveDim([op, { kind: "entity", e: axisEnt }]);
}

/** Does `k` already dimension what `c` would (the same operands)? Only the
 *  p2lDistance spelling matters here: it is the only thing originDimPlan makes.
 *  Driving or reference alike: either way the dimension is already there. */
export function sameOriginDim(c: SketchConstraint, k: SketchConstraint): boolean {
  return c.type === "p2lDistance" && k.type === "p2lDistance" && k.e === c.e && k.p === c.p && k.line === c.line;
}
