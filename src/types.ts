// Shared API + document types. Source of truth for the TS side; mirrors the
// Python sidecar contract.

import type { BodyAppearance } from "./appearance/presets";

export type Params = Record<string, number>;
export type Num = number | string; // literal or parameter name

export type Vec3 = [number, number, number];

// A geometric "fingerprint" of an edge/face: enough scalar invariants to re-find
// THIS one entity on a freshly rebuilt body — robust to small kernel drift and to
// symmetric duplicates (which share some, but not all, invariants). The resolver
// scores candidates on whichever fields are present (see sidecar/geom_select.py),
// so a bare {mid,dir} already beats the old single-point `nearest`.
export interface EdgeFingerprint {
  mid: Vec3; // midpoint (curve parameter 0.5), world mm
  dir: Vec3; // unit tangent at 0.5, sign-normalized (edges are unoriented)
  length?: number; // curve length, mm
  curve?: "line" | "circle" | "ellipse" | "bspline" | "other";
  radius?: number; // circle/arc radius, mm — disambiguates concentric arcs
  center?: Vec3; // arc/circle center, mm
  // Position within a group of circles sharing a centre: rank is the index in
  // ascending-radius order, group is how many share that centre. THIS PAIR IS
  // WHAT MAKES A CONCENTRIC REFERENCE SURVIVE A SCALE CHANGE — with it, a tube's
  // outer rim stays the outer rim; without it the match falls back to absolute
  // radius and lands on the inner one. The sidecar has always authored them;
  // they were simply never declared, and they survived only because the reply
  // object is passed through by reference. Reconstruct a fingerprint field by
  // field against the old type and TypeScript silently hides both, downgrading
  // the reference with no error anywhere.
  radius_rank?: number;
  radius_group?: number;
  // Set on every fingerprint authored since radii were counted once each (two
  // arcs of one split circle are one rim, not two concentric ones). Absent on
  // older ones, which the sidecar keeps ranking edge by edge, as they were made.
  radius_distinct?: boolean;
  // The faces the edge bounds: a plane's outward normal, or the surface kind of
  // anything curved. It is what tells a plate's top edge from its bottom edge
  // once the plate gets thicker (geom_select._edge_adj).
  adj?: (Vec3 | string)[];
}
export interface FaceFingerprint {
  centroid: Vec3; // area centroid, world mm
  normal: Vec3; // unit outward normal at the centroid (oriented)
  area?: number; // mm^2
  surface?: "plane" | "cylinder" | "cone" | "sphere" | "torus" | "bspline" | "other";
  radius?: number; // cylinder/sphere/cone radius, mm
}

/** Which body a selector resolves against. The tools stamp this from the edge
 *  or face the user actually clicked; the sidecar groups a feature's selectors
 *  by it (`_group_sels_by_body`) so a fillet/chamfer/shell/draft only ever
 *  reshapes bodies the selection touched — one feature may span several.
 *
 *  ABSENT = the active (last-created) body. That is the pre-binding behaviour
 *  and is kept purely so documents saved before the tools stamped bodies still
 *  build; it is exactly the fallback that let a `by:"nearest"` pick silently
 *  edit the wrong body on a multi-body model. Never omit it on a fresh pick. */
type SelectorBody = { body?: string };

export type Selector = (
  | { kind: "edge"; by: "axis"; axis: "X" | "Y" | "Z" }
  | { kind: "edge"; by: "nearest"; point: [number, number, number] }
  | { kind: "edge"; by: "all" }
  // Both backends have always implemented this; only the type omitted it.
  | { kind: "face"; by: "all" }
  | { kind: "face"; by: "normal"; dir: [number, number, number] }
  | { kind: "face"; by: "nearest"; point: [number, number, number] }
  // --- v2: discriminating, drift-robust selection ---
  // `match` re-finds ONE entity by scored geometric fingerprint; `nth` breaks a
  // genuine tie (symmetric twins) by a rebuild-stable canonical order.
  | { kind: "edge"; by: "match"; fp: EdgeFingerprint; nth?: number }
  | { kind: "face"; by: "match"; fp: FaceFingerprint; nth?: number }
  // structural forms — encode intent instead of N independent point-picks:
  | { kind: "edge"; by: "tangentChain"; seed: EdgeFingerprint } // an edge + its tangent-continuous chain
  | { kind: "edge"; by: "ofFace"; face: FaceFingerprint } // all edges bounding a face
) &
  SelectorBody;

// The cached 2D shape of a "projected" entity (Fusion-style Project): plain
// numbers only (no Num) — the SIDECAR authors these, rounded to 6 decimals, and
// refreshes them when the source geometry changes. arc = 3 points like a native
// arc; poly is the sampled fallback (tilted circles, bsplines, silhouettes).
//
// Decision A7 added two things, both on projections made since only:
// - `smooth` on a poly: the kernel builds ONE spline through the samples
//   instead of a straight segment between each pair. The sidecar sets it, on a
//   link whose source carries `smooth` (below), when the source curve has no
//   corner inside it. The app still draws, regions and snaps the samples, which
//   lie on the true curve. Absent = faceted, as every older projection builds.
// - `point`: a projected point (a body corner or another sketch's point), a
//   fixed point constraints and dimensions can use. It never joins a profile.
//   An older build throws on one, so a document holding one is saved as
//   format v6 (migrate.savedVersion).
export type ProjectedCurve =
  | { kind: "line"; x1: number; y1: number; x2: number; y2: number }
  | { kind: "circle"; x: number; y: number; r: number }
  | { kind: "arc"; x1: number; y1: number; x2: number; y2: number; mx: number; my: number }
  | { kind: "poly"; pts: [number, number][]; smooth?: true }
  | { kind: "point"; x: number; y: number };

/** THE addressable end samples of a projected poly: its first and last points,
 *  collapsed to one entry when the poly is closed (first == last — sidecar
 *  coordinates are exact, so plain equality is the closure test). The solver,
 *  the dimension reference points, and the endpoint pickers all address a poly
 *  through this one rule (indices 0/1 map onto the returned order). */
export function projEndSamples(cv: Extract<ProjectedCurve, { kind: "poly" }>): [number, number][] {
  const first = cv.pts[0], last = cv.pts[cv.pts.length - 1];
  if (!first) return [];
  if (!last || (last[0] === first[0] && last[1] === first[1])) return [first];
  return [first, last];
}

// What a projected entity is linked TO. Bodies are re-found by fingerprint
// selector (by:"match" — the sidecar authors the fingerprint); sketch curves by
// stable ids (no fingerprint needed). A multi-curve pick (a face boundary, a
// rectangle) emits N sibling entities sharing `group` so Break Link / delete can
// act on the whole projection.
//
// `smooth` marks a link made since decision A7: its curves that the sidecar has
// to sample come back marked smooth (see ProjectedCurve). It lives on the link,
// not only on the curve, because a refresh can pass through an exact circle (a
// tilted source turned square to the sketch) and must know to come back smooth.
// Absent on every older link, which keeps building the faceted polyline.
type SmoothLink = { smooth?: true };

export type ProjectedSource =
  | ({ kind: "edge" | "faceBoundary"; body: string; sel: Selector; group?: string } & SmoothLink)
  // `index`: this sibling's edge index within the source entity's deterministic
  // edge list (multi-edge sources only) — the sidecar's authoritative refresh
  // correspondence, stable across sibling deletions and source moves.
  // TRIMMED_AWAY there marks a projection of a curve Trim cut: it names no
  // edge, so it stays stale (last shape kept) instead of following the piece
  // that kept the curve's id.
  | ({ kind: "sketchCurve"; sketch: string; entity: string; group?: string; index?: number } & SmoothLink)
  | ({ kind: "silhouette"; body: string; group?: string } & SmoothLink)
  // A body corner, as one END of an edge: the edge by its by:"match"
  // fingerprint, `end` by ExtrudeRef's corner convention (end 1 lies further
  // along the fingerprint's sign-normalised direction), so it names the same
  // corner however the kernel orients the rebuilt edge. Never by:"nearest".
  | { kind: "vertex"; body: string; sel: Selector; end: 0 | 1 }
  // A committed sketch's point by stable id and `pointIndex`, numbered as
  // dimRefPoints numbers it (ExtrudeRef's sketchPoint): a sketch point, a
  // line's end, a circle's or an arc's centre, a rectangle's corner.
  | { kind: "sketchPoint"; sketch: string; entity: string; pointIndex: number };

// One rebuild-time projection refresh entry (sidecar _recompute_projections):
// either a recomputed curve that moved beyond tolerance (stale:false — also
// clears a previous stale flag), or a source that stopped resolving
// (stale:true, last shape kept). Steady state emits nothing — that convergence
// contract is what terminates the store's associative refresh loop.
export type ProjectionUpdate =
  | { sketch: string; entity: string; curve: ProjectedCurve; stale: false }
  | { sketch: string; entity: string; stale: true };

/** Apply one ProjectionUpdate to a projected entity, returning the patched
 *  copy: a stale entry sets the flag (last shape kept); a curve entry writes
 *  the fresh curve and DELETES the flag (omit-when-false discipline, byte
 *  stability). Shared by the store's doc commit and the open-sketch session
 *  patch so the two write paths can't drift. */
export function applyProjectionUpdate<E extends { curve: ProjectedCurve; stale?: true }>(
  e: E,
  u: ProjectionUpdate,
): E {
  const next = { ...e };
  if (u.stale) {
    next.stale = true;
  } else {
    next.curve = u.curve;
    delete next.stale;
  }
  return next;
}

// construction geometry is referenceable but does NOT form profiles.
// arc = 3 points: start (1), end (2), and a point it passes through (m).
// `id` is the stable identity that constraints reference (assigned on creation).
//
// `dimPlace` is where a BADGE dimension's user placement lives — see the LABEL
// PLACEMENT note below. Only the badge-bearing types carry it (the ones
// entityDims() returns a dimension for): rectangle W/H, circle diameter,
// polygon radius, slot length/width, line length.
export type SketchEntity =
  | { type: "rectangle"; id?: string; width: Num; height: Num; x?: Num; y?: Num; construction?: boolean; dimPlace?: DimPlace }
  | { type: "circle"; id?: string; radius: Num; x?: Num; y?: Num; construction?: boolean; dimPlace?: DimPlace }
  | { type: "line"; id?: string; x1: Num; y1: Num; x2: Num; y2: Num; construction?: boolean; dimPlace?: DimPlace }
  | { type: "arc"; id?: string; x1: Num; y1: Num; x2: Num; y2: Num; mx: Num; my: Num; construction?: boolean }
  // fit-point spline: interpolates a smooth curve through its points (≥2).
  //
  // The sketch draws it as a Catmull-Rom curve (sketch/spline.ts). `asDrawn`
  // makes the kernel build exactly that curve, each span as the cubic Bezier
  // it is; without it the kernel interpolates its own B-spline through the
  // same points, a DIFFERENT curve (24.75 mm off on a 577 mm field spline, 17
  // degrees at an end). Stamped on splines drawn from 2026-10 only: an older
  // spline keeps building the old way, so a document you already have
  // rebuilds byte-identically.
  //
  // `closed` joins the last point back to the first with no kink (a periodic
  // Catmull-Rom); the first point is NOT repeated at the end, and a closed
  // spline always builds as drawn. It has no ends: its one addressable point is
  // its first (dimRefPoints), like a closed projected curve. Both flags are
  // omitted when false (byte stability). An older build ignores both: it
  // builds the spline its own way, and a closed one as an open curve.
  //
  // `tangents` (file format 11) are the fit points' tangent handles, parallel
  // to `points` and as long: null where the spline sets the tangent itself
  // (Catmull-Rom), else the curve's derivative there, in sketch mm per span,
  // so the span leaving the point has P + T/3 as its first inner Bezier
  // control point and the span arriving has P - T/3. Plain numbers, like
  // dimPlace (never a parameter expression), and omitted when every entry is
  // null. Honoured only on a spline that builds as drawn (`asDrawn` or
  // `closed`): an older spline never gets handles, and both the sketch and the
  // build ignore the field on one.
  | { type: "spline"; id?: string; points: { x: Num; y: Num }[]; asDrawn?: true; closed?: true;
      tangents?: (null | { x: number; y: number })[]; construction?: boolean }
  // a sketch point: reference/snap geometry only — never forms a profile
  | { type: "point"; id?: string; x: Num; y: Num; construction?: boolean }
  // parametric shapes: regular polygon (center/radius/sides + first-vertex
  // angle, DEGREES — like every other angle field; pre-v2 files stored radians
  // and are migrated on load) and center-to-center slot (two arc centers +
  // width). They're edited via their own parameter dimensions, and stay rigid
  // until a constraint names one of their points or sides: then the solver
  // takes them in (sketchSolve), a polygon free to move, turn and resize and a
  // slot free to move its two centres, its width kept. A number a parameter
  // sets is held still there.
  | { type: "polygon"; id?: string; x: Num; y: Num; radius: Num; sides: Num; angle: Num; construction?: boolean; dimPlace?: DimPlace }
  | { type: "slot"; id?: string; x1: Num; y1: Num; x2: Num; y2: Num; width: Num; construction?: boolean; dimPlace?: DimPlace }
  // Fusion-parity text: filled glyph faces from a system font; extrudes like any profile
  | { type: "text"; id?: string; text: string; x?: Num; y?: Num; height: Num;
      font?: string; style?: "regular" | "bold" | "italic" | "bolditalic";
      align?: "left" | "center" | "right"; angle?: Num;
      pathRef?: string; positionOnPath?: Num; boxWidth?: Num; construction?: boolean }
  // linked, FIXED reference geometry projected from existing 3D/2D geometry
  // (see ProjectedCurve/ProjectedSource). The solver pins it, modify tools
  // refuse it (Break Link converts it to native). `stale?: true` marks a source
  // that no longer resolves (last shape kept) — omitted when false (byte
  // stability, like every persisted flag).
  | { type: "projected"; id?: string; source: ProjectedSource; curve: ProjectedCurve; stale?: true; construction?: boolean };

// 2D sketch constraints, solved by planegcs. Entities are referenced by their
// stable id (see sketch/id.ts) — never array index — so edit operations that
// reorder/split entities can't repoint a constraint. distance/diameter carry a
// driving value in mm.
//
// LINE OPERAND IDS: a field that names a *line* (`line`, `l1`, `l2`) accepts
// either a plain entity id, or the compound form `"<rectangleId>~<k>"` naming
// one edge of a rectangle — k = 0..3 in rectCorners CCW order (bl→br, br→tr,
// tr→tl, tl→bl). The solver registers those 4 implicit edges already
// (sketchSolve's rectangle branch), so a rect edge is a first-class line
// operand for distance/angle/perpendicular-distance dims. Note the asymmetry:
// the constraint that NAMES such an edge is still an ordinary user constraint
// with the ordinary `k<i>` solver id — only the operand id contains `~`
// (`constraintIndexOf` decodes any `~` id to null, which is why the implicit
// ids can never be blamed for a conflict). Anything that validates a line
// operand must decode the compound form; in the sketcher that is
// entityDims.lineOperand and SketchMode.pruneConstraints. A polygon or slot
// SIDE has the same shape of id and is a line operand the same way (2026-10):
// `P~k` runs from polygon vertex k to vertex k+1 (polygonPoints order), `S~0`
// runs along the left of a slot's axis and `S~1` back along its right, and
// `S~2` is the slot's AXIS, centre to centre. A side-count change re-aims what
// names a polygon's sides and corners (entityDims.rebindPolygonSides).
//
// LABEL PLACEMENT: a dimension's label position is user-adjustable — dragging a
// label in the sketch persists where it went. Placement is stored in sketch MM
// as an offset from the dim's own natural anchor, and it lives in ONE of two
// places depending on which renderer owns the label:
//
//   * constraint-rendered dims (p2pDistance/p2lDistance/radius/angle and the rim
//     family radialGap/c2cDistance/c2lDistance/p2cDistance) carry `place` on the
//     CONSTRAINT — set by the dimension tool's placement click or by a label
//     drag, honoured by entityDims.constraintDims.
//   * badge dims (rectangle W/H, circle diameter, polygon radius, slot L/W, line
//     length) have no backing constraint in the general case — a circle shows a
//     diameter badge whether or not a `diameter` constraint exists — so their
//     placement lives on the ENTITY, in `dimPlace`, keyed by DimField, and is
//     honoured by entityDims(). (That's why `distance`/`diameter` constraints
//     still carry no `place`: their label is the entity's badge.)
//
// What the offset MEANS is per dimension kind, and each renderer documents its
// own rule: free 2D for a circle diameter (the vector sets the diameter line's
// angle AND the label's distance along it), perpendicular-only for the linear
// dims, radial-only for a polygon radius.
export type PlaceOffset = { ox: number; oy: number };

/** the dimension a badge labels on its entity — the single definition;
 *  sketch/entityDims re-exports it as the name the sketcher uses. */
// x/y: a text's anchor, listed in the parameters panel only (entityDims.textDims)
export type DimField = "width" | "height" | "diameter" | "length" | "radius" | "angle" | "x" | "y";
/** per-entity badge label placements, keyed by which dimension they place */
export type DimPlace = Partial<Record<DimField, PlaceOffset>>;

/** Read an entity's badge label placements — safe on any entity (the ones that
 *  can't carry placements simply never have any).
 *
 *  Use this, NOT `"dimPlace" in e`: the field is OPTIONAL, so an entity whose
 *  labels have never been dragged has no such key at all, and the `in` idiom
 *  (which TypeScript happily accepts as narrowing) reports false for every
 *  fresh entity — placements would never be read, written, or persisted. */
export const dimPlaceOf = (e: { type: string }): DimPlace | undefined =>
  (e as { dimPlace?: DimPlace }).dimPlace;

/** The entity types that CARRY `dimPlace` — exactly the ones entityDims() gives
 *  a badge. The write-side guard (reading is safe on anything, see dimPlaceOf). */
export function isBadgeEntity<T extends { type: string }>(e: T): e is T & { dimPlace?: DimPlace } {
  switch (e.type) {
    case "rectangle": case "circle": case "line": case "polygon": case "slot":
      return true;
    default:
      return false;
  }
}

export type SketchConstraint =
  | { type: "horizontal"; line: string }
  | { type: "vertical"; line: string }
  | { type: "parallel"; l1: string; l2: string }
  | { type: "perpendicular"; l1: string; l2: string }
  | { type: "equal"; l1: string; l2: string }
  // A driven (reference) dimension is measurement-only: the solver ignores it and
  // it renders bracketed with the live measured value (see `isDriven`). Only the
  // *placed* dims (p2pDistance/p2lDistance/radius/angle) carry `driven?` — a line's
  // length and a circle's diameter always show their measurement via the entity's
  // own length/diameter badge, so reference mode doesn't apply to them.
  //
  // The value-bearing dims carry `id?` (see sketch/id.ts, "c" prefix): the stable
  // identity a parameter binding (ParamTarget) references — dims are otherwise
  // index-referenced, and edit operations splice the constraint array.
  | { type: "distance"; id?: string; line: string; value: number }
  | { type: "diameter"; id?: string; circle: string; value: number }
  // p2pDistance: driving distance between two picked points. `p*` selects the
  // point on each entity: 0/1 = start/end (lines, arcs, spline ends), 0..3 =
  // rectangle corner (rectCorners CCW order) and 4 its centre, 2 = arc center,
  // 0..n-1 = polygon corner (polygonPoints order) and -1 its centre, 0/1 = a
  // slot's centre (x1,y1)/(x2,y2); a circle always resolves to its center.
  // Point entities ignore the index. A side (`R~k`, `P~k`, `S~k`) with p 0/1
  // names that side's start/end, the only spelling a slot side's ends have.
  // (Centres and polygon/slot points and sides: 2026-10. An older build
  // compiles nothing for a constraint naming one, so it holds nothing there,
  // and its pruneConstraints drops one naming a polygon's or slot's point or
  // side at the next edit in that sketch. A rectangle centre it keeps. A
  // document naming any of these is saved as format v6 so that an older build
  // warns on open: a new operand spelling belongs in migrate.savedVersion.)
  | { type: "p2pDistance"; id?: string; e1: string; p1: number; e2: string; p2: number; value: number; driven?: boolean; place?: PlaceOffset }
  // Smart dimensioning (GH #17): the HORIZONTAL and VERTICAL distances between
  // two points, as opposed to p2pDistance's direct (aligned) one. Same operands,
  // and the tool picks which of the three you get from where you drag the label.
  //
  // SIGNED, and the operand ORDER carries that sign: value is e2 - e1 along the
  // axis, so swapping the picks negates it. That is deliberate — it is what lets
  // a horizontal dimension say "to the left" — and it means these must never be
  // canonicalised by sorting the operand ids the way an unsigned constraint can be.
  //
  // `alignment`: this zero distance IS a Horizontal/Vertical on two points, and
  // is shown as one (entityDims.pointAlignment). Set only on a zero distance
  // loaded from a file older than v8, which stored the Horizontal/Vertical
  // tool's two-point alignment exactly as a Dimension-tool distance of 0 and
  // cannot say which made it (migrate.ts v7 -> v8). Dropped once a value is
  // typed into it.
  | { type: "p2pDistanceX"; id?: string; e1: string; p1: number; e2: string; p2: number; value: number; driven?: boolean; place?: PlaceOffset; alignment?: true }
  | { type: "p2pDistanceY"; id?: string; e1: string; p1: number; e2: string; p2: number; value: number; driven?: boolean; place?: PlaceOffset; alignment?: true }
  // Horizontal / Vertical on two POINTS (the tools' two-point pick): the points
  // level (same Y) or line up (same X). Compiled to the zero p2pDistanceY / X
  // they were stored as before v8, but no dimension: no value, shown as an H or
  // V on each point. A number typed into its row makes it that X/Y distance
  // (entityDims.alignmentAsDistance). A sketch holding one is saved as v8.
  | { type: "pointsHorizontal"; e1: string; p1: number; e2: string; p2: number }
  | { type: "pointsVertical"; e1: string; p1: number; e2: string; p2: number }
  // p2lDistance: driving perpendicular distance from a picked point to a line
  // operand (same `p` semantics as p2pDistance; `line` may be a rect edge)
  | { type: "p2lDistance"; id?: string; e: string; p: number; line: string; value: number; driven?: boolean; place?: PlaceOffset }
  // --- EDGE-TO-EDGE (rim / tangent) dims ------------------------------------
  // Fusion's "Pick Circle/Arc Tangent" family: the distance to a circle/arc's
  // RIM rather than to its centre. Each maps to exactly one planegcs constraint
  // (no composite ids). Operands are circle/arc entity ids (native or projected).
  //
  // radialGap: wall thickness between two CONCENTRIC rounds — `outer.radius -
  // inner.radius = value`, SIGNED (planegcs `difference`, which touches only the
  // two radius params). The inner/outer roles are frozen at creation, which is
  // what stops the annulus solving inside-out. It is the radial gap only while
  // the two really are concentric, so the tool adds/expects a `concentric`
  // constraint alongside it (mirroring how a parallel-lines distance implies
  // `parallel`).
  | { type: "radialGap"; id?: string; inner: string; outer: string; value: number; driven?: boolean; place?: PlaceOffset }
  // c2cDistance: minimum edge-to-edge clearance between two non-concentric
  // rounds (planegcs `c2cdistance`). See entityDims.rimGap for the exact
  // (two-branch) measure and sketchSolve's solve guard for the branch invariant.
  | { type: "c2cDistance"; id?: string; c1: string; c2: string; value: number; driven?: boolean; place?: PlaceOffset }
  // c2lDistance: distance from a round's rim to a line operand (`line` may be a
  // rect edge), planegcs `c2ldistance`.
  | { type: "c2lDistance"; id?: string; circle: string; line: string; value: number; driven?: boolean; place?: PlaceOffset }
  // p2cDistance: distance from a picked point (same `p` semantics as
  // p2pDistance) to a round's rim, planegcs `p2cdistance`.
  | { type: "p2cDistance"; id?: string; e: string; p: number; circle: string; value: number; driven?: boolean; place?: PlaceOffset }
  // tangent: a line and a circle/arc touch (line tangent to the circle)
  | { type: "tangent"; line: string; circle: string }
  // coincident: two entity endpoints share a position. `e1`/`e2` are entity ids;
  // `p1`/`p2` are the point index — 0 = start, 1 = end on a line/arc/spline, and
  // 0..3 for a RECTANGLE CORNER (rectCorners CCW order), the same `p` semantics
  // p2pDistance and `fix` use. One convention for a corner, in every constraint
  // that names a point: sketchSolve's endpointPoint and dimPoint both resolve it.
  //
  // `snap: true` on a coincident, midpoint or pointOn: a click's SNAP made it
  // while drawing (SketchMode.emitSnapCoincidences), not the user one by one.
  // Only these are ever offered for removal when a typed dimension is refused
  // (dimConflict.snapsInTheWay). Absent on every join made before the flag
  // existed, and on every join the constraint tool or menu adds: those are
  // never offered. An older build ignores it.
  | { type: "coincident"; e1: string; p1: number; e2: string; p2: number; snap?: true }
  // concentric: two circles/arcs share a center
  | { type: "concentric"; c1: string; c2: string }
  // midpoint: a point (`e`/`p`, same semantics as coincident) sits at the
  // midpoint of a line operand (`line` may be a rect edge)
  | { type: "midpoint"; e: string; p: number; line: string; snap?: true }
  // pointOn: a point (`e`/`p`, same semantics as coincident) lies ON a curve.
  // `curve` is a line operand (a line, a projected line, an origin axis, a
  // rect edge `R~k`, or a polygon's or slot's side or a slot's axis, see the
  // LINE OPERAND note above), or a circle or an arc (native or projected).
  // A line counts as INFINITE, as it does in
  // other CAD packages, so the point may sit on its extension; a circle or an
  // arc counts as its whole circle (planegcs point_on_line_pl /
  // point_on_circle / point_on_arc).
  //
  // Added 2026-10. An older build reads it as a type it does not know: its
  // solver compiles nothing for it, pruneConstraints keeps it (the `satisfies
  // never` default) and no glyph draws, so the point just stops being held
  // there. Nothing throws. One on a rectangle's, polygon's or slot's side
  // makes the document format v6 (migrate.savedVersion).
  | { type: "pointOn"; e: string; p: number; curve: string; snap?: true }
  // symmetric: two points (same semantics as coincident) mirror across a line
  // operand (the symmetry axis; may be a rect edge)
  | { type: "symmetric"; e1: string; p1: number; e2: string; p2: number; line: string }
  // angle: driving included angle (DEGREES) between two lines (solver works in radians)
  | { type: "angle"; id?: string; l1: string; l2: string; value: number; driven?: boolean; place?: PlaceOffset }
  // radius: driving radius (mm) of a circle OR arc entity `e`
  | { type: "radius"; id?: string; e: string; value: number; driven?: boolean; place?: PlaceOffset }
  // fix/lock: pin an entity point in place. `p` uses the dimPoint semantics
  // (0..3 = rect corner, circle center regardless of index, 2 = arc center,
  // else line/arc/spline endpoint). Fully removes that point's 2 DOF.
  | { type: "fix"; e: string; p: number }
  // collinear: two lines share one infinite axis (parallel + endpoint-on-line)
  | { type: "collinear"; l1: string; l2: string }
  // equalRadius: two circles/arcs (in any mix) share a radius
  | { type: "equalRadius"; a: string; b: string }
  // tangent2: general tangency between two curves (line/circle/arc, not line+line).
  // The older { type:"tangent"; line; circle } form is still accepted (old files).
  | { type: "tangent2"; a: string; b: string }
  // splineTangent: a spline leaves one of its ENDS (`end`, 0 = its first fit
  // point, 1 = its last) tangent to `other`, smoothly, with no kink: a line
  // operand (see LINE OPERAND above), a circle or an arc (native or
  // projected), or another spline's end `otherEnd`. Only a spline drawn with
  // `asDrawn` takes one: the tangency is the drawn curve's, and an older
  // spline builds a different curve, so the model would not be tangent.
  //
  // The drawn curve's end tangent points from the end to its neighbouring fit
  // point, so this holds THAT direction: along the line, square to the radius
  // at the end, or in line with the other spline's last span. It is the
  // DIRECTION only, and signed, so the spline carries on past the joint
  // instead of folding back over what it meets. What keeps the end ON the
  // other curve is something else: the solver merging it with the curve's own
  // end, or the On (pointOn) or Coincident the tools add with this whenever
  // it is not merged (splineTangentFor). The tools refuse an end that is not
  // on the curve already.
  //
  // Added 2026-10. An older build compiles nothing for it, keeps it (the
  // `satisfies never` prune default) and draws no glyph, so the end is just
  // free to turn again there. Nothing throws.
  | { type: "splineTangent"; spline: string; end: 0 | 1; other: string; otherEnd?: 0 | 1 }
  // --- OFFSET ----------------------------------------------------------------
  // The associative link the Offset tool creates: ONE constraint for the whole
  // operation, holding every source→copy pair it produced, governed by a SINGLE
  // editable distance. That's the Fusion behaviour — offsetting a 4-line
  // rectangle gives you one dimension, not four — and it's why this is a
  // composite rather than N independent dims the user would have to keep in sync.
  //
  // It needs no new planegcs primitive. Each pair expands (with the `k<i>a`
  // sub-id suffix convention that midpoint/collinear already use) into:
  //   line ↔ line   → parallel + ONE p2l_distance from a copy endpoint to the
  //                   source line (parallel makes the second endpoint's
  //                   distance follow, so pinning it too is pure redundancy)
  //   rect edge     → ONE p2l_distance, no parallel: the rectangle's implicit
  //                   horizontal/vertical constraints already lock direction
  //   round ↔ round → centre coincident + radiusDifference (the signed
  //                   `difference` primitive radialGap uses)
  //
  // `value` is SIGNED: the sign is the side the copy sits on. planegcs's
  // p2l_distance is unsigned, so the side is held by rimBranch's pre/post-solve
  // comparison in sketchSolve, exactly as it holds an annulus from inverting.
  //
  // DOF note: a closed chain is exactly determined (its corner coincidences take
  // up the slack — a 4-line square lands on zero remaining DOF), but a LONE
  // offset line keeps 2 DOF (both endpoints still slide along it) and a lone
  // offset arc keeps its sweep free. That is real under-constraint and the
  // sketch reports it as such — not a silent failure.
  | { type: "offset"; id?: string; pairs: { src: string; cpy: string }[]; value: number; driven?: boolean; place?: PlaceOffset };

/** A driven (reference) dimension is measurement-only: the solver skips it and it
 *  renders bracketed with the live measured value. The single place that names the
 *  concept — only the placed dims (p2pDistance/p2lDistance/radius/angle and the
 *  rim family) can be driven. */
export function isDriven(c: SketchConstraint): boolean {
  return (c as { driven?: boolean }).driven === true;
}

/** THE list of dimension types that carry `driven` + `place` (the ones the
 *  dimension tool places and constraintDims renders). One predicate so the
 *  Reference toggle, the label editor and the renderer can't drift apart. */
export function isPlacedDim(
  c: SketchConstraint,
): c is Extract<SketchConstraint, { driven?: boolean }> {
  switch (c.type) {
    case "p2pDistance": case "p2pDistanceX": case "p2pDistanceY":
    case "p2lDistance": case "radius": case "angle":
    case "radialGap": case "c2cDistance": case "c2lDistance": case "p2cDistance":
    case "offset":
      return true;
    default:
      return false;
  }
}

// A parametric pattern inside a sketch. Stored as a DEFINITION (sources + params)
// and expanded to derived entities at build/render time, so it stays editable
// (associative — change the count/spacing later). `sources` references entity ids.
// Derived entities get ids "<pattern.id>#<n>": render/build-only, so constraints
// and dimensions never target them (you dimension the source, like mainstream MCAD).
export type SketchPattern =
  // replicate the `sources` entities on a grid (skips the original instance)
  | { id: string; type: "patternRect"; sources: string[]; countX: Num; countY: Num; spacingX: Num; spacingY: Num }
  // replicate the `sources` entities around a center (cx,cy) over `angle` degrees
  | { id: string; type: "patternCircular"; sources: string[]; cx: Num; cy: Num; count: Num; angle: Num }
  // replicate the `sources` along a PATH: a chain of the sketch's curves named by
  // entity id, the first id leading (its direction is the path's). `count`
  // counts the source. mode "fit" (the default) spreads them evenly over the
  // path, "spacing" puts one every `spacing` mm from the source. `orient` turns
  // each copy with the path's tangent. Geometry in sketch/pathPattern.ts.
  | { id: string; type: "patternPath"; sources: string[]; path: string[]; count: Num; mode?: "fit" | "spacing"; spacing?: Num; orient?: true }
  // prebuilt hole generators — self-contained, emit circles at computed positions
  | { id: string; type: "hexHoles"; cx: Num; cy: Num; diameter: Num; spacing: Num; rings: Num }
  // honeycomb: hexagon OUTLINES tiled in a hex grid (each cell is a 6-line hexagon)
  | { id: string; type: "honeycomb"; cx: Num; cy: Num; diameter: Num; spacing: Num; rings: Num }
  | { id: string; type: "boltCircle"; cx: Num; cy: Num; bcd: Num; count: Num; diameter: Num }
  | { id: string; type: "gridHoles"; cx: Num; cy: Num; diameter: Num; countX: Num; countY: Num; spacingX: Num; spacingY: Num };

export type Plane3 = "XY" | "XZ" | "YZ";
export type Axis3 = "X" | "Y" | "Z";

// an arbitrary plane (e.g. derived from a face or an offset): origin + x axis +
// normal, all in world mm. The in-plane Y axis is normal × xdir.
export type PlaneDef = {
  origin: [number, number, number];
  normal: [number, number, number];
  xdir: [number, number, number];
};
export type PlaneSpec = Plane3 | PlaneDef;

/** The index Trim writes into a reference to a point or an edge it removed
 *  from a curve that keeps its id (a sketchPoint's `pointIndex`, a projection
 *  source's `index`). Nothing has it, so the build refuses the reference and
 *  says why, as when Trim gave every piece a new id, instead of binding
 *  whatever the kept piece now has at the old index. Below every index a
 *  point or an edge is given, a polygon's centre (-1, POLYGON_CENTRE)
 *  included, and refused by this build and every older one that reads the
 *  field. */
export const TRIMMED_AWAY = -2;

/** A point or a straight line an extrude starts from or runs up to (GH #41).
 *  Only the plane PARALLEL TO THE SKETCH through it is used, so a line has to
 *  be parallel to the sketch itself; the sidecar refuses one that is not.
 *
 *  Every form names live geometry and follows it: a sketch point or line by
 *  its stable entity id (`pointIndex` is the dimRefPoints index: 0/1 the ends of a
 *  line, arc or spline, 2 an arc's centre, 0..3 a rectangle's corners and 4 its
 *  centre, 0..n-1 a polygon's corners and -1 its centre, 0/1 a slot's centres,
 *  0 a circle's centre or a sketch point; a line's `entity` may be a side of a
 *  rectangle, polygon or slot, `<shapeId>~<k>` as entityDims.lineOperand reads
 *  it), a body edge by its by:"match" fingerprint with its body, and a body
 *  corner as one END of such an edge:
 *  end 1 is the end further along the fingerprint's sign-normalised direction
 *  (`EdgeFingerprint.dir`), so the index means the same corner however the
 *  kernel orients the rebuilt edge. Never by:"nearest", which binds the wrong
 *  edge in silence (26 of 187 in the selector corpus). */
export type ExtrudeRef =
  | { kind: "sketchPoint"; sketch: string; entity: string; pointIndex: number }
  | { kind: "sketchLine"; sketch: string; entity: string }
  | { kind: "edge"; edge: Selector }
  | { kind: "vertex"; edge: Selector; end: 0 | 1 };

/** Where an extrude starts: a point or line (ExtrudeRef), a construction plane
 *  by id ("XY"/"XZ"/"YZ" or a datumPlane feature), or a FLAT body face by its
 *  by:"match" fingerprint with its body. Each has to be parallel to the sketch. */
export type ExtrudeStart =
  | ExtrudeRef
  | { kind: "plane"; plane: string }
  | { kind: "face"; face: Selector };

/** One of a midplane's two references, as it was clicked, so it is followed:
 *  a base plane ("XY"/"XZ"/"YZ"), a construction plane by its feature id
 *  (`planeId`, the by-id link sketch and split already use), a flat body face
 *  by its selector (with the face's plane as the fallback the sidecar keeps
 *  when the face no longer resolves), or a sketch, which means whatever plane
 *  that sketch sits on at its place in the timeline. */
export type MidplaneRef =
  | { plane: PlaneSpec; face?: Selector }
  | { planeId: string }
  | { sketch: string };

/** A straight line a plane is made off, as it was clicked, so it is followed: a
 *  sketch line by its sketch and entity id (a side of a rectangle, polygon or
 *  slot as `<shapeId>~<k>`), or a straight body edge by its by:"match"
 *  fingerprint with its body. */
export type PlaneLine = Extract<ExtrudeRef, { kind: "sketchLine" | "edge" }>;

/** A point a plane is made off, in ExtrudeRef's forms: a sketch point by its
 *  sketch, entity and point index, or a body corner as one end of a body edge.
 *  A corner's `end` counts along the `dir` of the fingerprint stored beside it;
 *  a refresh of that fingerprint keeps `dir` running the same way, so the two
 *  always go together. */
export type PlanePoint = Extract<ExtrudeRef, { kind: "sketchPoint" | "vertex" }>;

/** The straight line a Plane at Angle turns about: a line as it was clicked, an
 *  origin axis, or the line from one picked point to another. */
export type PlaneHinge =
  | PlaneLine
  | { kind: "axis"; axis: Axis3 }
  | { kind: "points"; points: [PlanePoint, PlanePoint] };

/** The curve a Plane Normal to Edge stands square to: any sketch curve by its
 *  sketch and entity id (a side as `<shapeId>~<k>`), or a body edge by its
 *  by:"match" fingerprint with its body. */
export type PlanePath =
  | { kind: "sketchCurve"; sketch: string; entity: string }
  | { kind: "edge"; edge: Selector };

/** The sketch areas a feature is made from, the way an Extrude stores them (its
 *  own three fields, documented on it below) and a Revolve and a Sweep store
 *  them too: one entry per picked area, the three lists in step. `regions` is a
 *  world point inside each area, `regionEntities` the sketch entities bounding
 *  its outer loop and `regionHoleEntities` those bounding each of its holes.
 *  The ids are what survive the sketch being edited; the point breaks a tie
 *  between areas the ids cannot tell apart. Read through document/profileAreas. */
export interface ProfileAreas {
  regions: [number, number, number][];
  regionEntities: string[][];
  regionHoleEntities: string[][][];
  /** As on an Extrude: written only when an area is bounded by a curve that
   *  crosses itself. */
  regionModel?: number;
}

/** The body a whole-body tool (Mirror, a body Pattern, Scale, Simplify Mesh)
 *  was made on: its id then, and where it comes from (the build's `lineage` for
 *  it, see `RebuildResult.bodies`). Both absent = the newest body. Documented
 *  on `mirror` below; read through document/bodyLineage. */
export interface BodyPick {
  body?: string;
  bodyLineage?: string[];
}

export type Feature =
  // `planeId` (optional) is a by-id reference to a datumPlane feature, and takes
  // precedence over `plane` on rebuild. It follows the `split` precedent rather
  // than overloading `plane` with ids, because SketchPlane's string branch has
  // no default: an unrecognised id there would silently render as XY at the
  // world origin. `plane` stays populated with the RESOLVED placement as a
  // cache, so every frontend consumer keeps working without resolving datums —
  // and an older build opening the file still places the sketch correctly.
  // This is what makes an offset plane's distance stay editable after creation.
  //
  // `face` (optional) is the BODY FACE the plane was picked off, as a selector.
  // Named `face` DELIBERATELY: it is already in repickReference.ts SELECTOR_FIELDS
  // and isNearestAt hard-requires by:"nearest", so the shipped Re-pick repair
  // covers it with no new plumbing — the same reason textOnFace chose the name.
  // `plane` STAYS written as the resolved cache: no frontend consumer resolves a
  // selector, and an older build must still place the sketch. When `face` is
  // present the sidecar re-derives the plane from the resolved face every
  // rebuild, so the sketch follows an upstream edit (GH #52).
  | { id: string; type: "sketch"; plane: PlaneSpec; planeId?: string; face?: Selector; entities: SketchEntity[]; constraints?: SketchConstraint[]; patterns?: SketchPattern[]; name?: string }
  | {
      id: string;
      type: "extrude";
      sketch: string;
      distance: Num;
      operation: "new" | "join" | "cut" | "intersect";
      // interior points of the chosen profile areas (sidecar resolves each to a
      // face, with holes, and unions them). `region` is the legacy single-area form.
      regions?: [number, number, number][];
      region?: [number, number, number];
      // The sketch entities bounding each entry in `regions`, in the same order.
      // A point does not survive the geometry moving: drag the circle you extruded
      // and the stored point stays behind, lands inside the profile that now covers
      // it, and THAT is extruded instead — silently, because containment succeeds
      // (field report a20cca53). The ids do survive, so the sidecar re-derives the
      // anchor from them and only falls back to the point when they cannot name one
      // profile on their own (two halves of a split square share an entity set).
      // Absent on documents written before this existed; those keep point-only
      // behaviour exactly.
      regionEntities?: string[][];
      // Entities bounding each selected region's HOLE loops, parallel to
      // `regionEntities`. Without them the outer loop alone rebuilds a SOLID
      // face whose centre sits inside the hole, and both halves of the app then
      // resolve that to the wrong cell (field 19314fdc, the shell wall that
      // extrudes as its inner loop). The sidecar CUTS these out of the rebuilt
      // face; the edit tool uses them to tell apart two regions that share an
      // outer loop.
      //
      // Absent on documents written before this field existed. An entry of `[]`
      // reads the SAME as absent, not as "this region has no holes": the sidecar
      // iterates `hole_eids or []`, so both mean "no holes named here", and both
      // leave the outer loop rebuilding solid. `[]` is also what a text profile
      // records, because glyph regions arrive pre-formed from the font
      // tessellation and their holes carry no entity ids to name (the 'o' of a
      // sketch text). So an entry of `[]` is a claim about what was RECORDED,
      // never a claim that the profile is solid, and neither half may read it as
      // one. An empty GROUP inside a non-empty entry is different again and the
      // sidecar refuses the whole anchor on it (`if not grp: return None`).
      regionHoleEntities?: string[][][];
      // The area model `regions` were picked against (REGION_MODEL in
      // src/sketch/region.ts). Written only when one of the areas is bounded
      // by a curve that crosses itself, so every other extrude keeps its exact
      // bytes. Absent reads as 1: picked before such a curve was cut at its
      // own crossings, or while the curve did not cross itself. The sidecar
      // then says so when the reference resolves to an area the cut touched
      // (`regionRecut`), because that area is not the one that was picked.
      regionModel?: number;
      // --- start and end conditions (issue #41, field report ffab4ece) --------
      // The SAME vocabulary press-pull uses, resolved by the same sidecar helper
      // (`_up_to_target`), so the two operations cannot drift apart on any of the
      // refusals it enforces.
      //
      // `upTo` names a face to stop at, `upToPlane` a datumPlane feature id or
      // "XY"/"XZ"/"YZ". Setting BOTH is invalid and the sidecar refuses it. With
      // either one set, `distance` is NOT READ — the target decides how far — so
      // a distance of 0 is legal here, unlike a plain extrude.
      //
      // A target is reproduced as the new end FACE, not approximated by a single
      // sweep to its centre distance: a target tilted to the sketch would
      // otherwise give a flat top, right along the centre line and silently
      // wrong everywhere else.
      upTo?: Selector;
      upToPlane?: string;
      // Shifts the landing ALONG THE EXTRUDE DIRECTION — positive past the
      // target, negative short of it. Only means something with a target; the
      // sidecar refuses it otherwise rather than reading the number and throwing
      // it away.
      upToOffset?: Num;
      // Lifts the profile off its sketch plane BEFORE the sweep, along the same
      // direction the sweep runs — the "start the extrude at an offset" half of
      // the pair. Independent of the end condition: with both set the solid spans
      // startOffset..target, not 0..target.
      startOffset?: Num;
      // Sloped walls, in DEGREES (issue #41's "nice to have"). Positive narrows
      // away from the sketch, negative widens — a draft angle for a moulded or
      // printed part. Only applies to a plain distance extrude: with an `upTo`
      // target the end face is the target plane, and a taper would fight it.
      //
      // The sidecar PROBES this in a throwaway process before building it. That
      // is not caution for its own sake: the same OCCT path has been measured
      // hanging for 600 s while holding the GIL, and returning silently corrupt
      // solids (volume 0.0 with IsValid() false, and negative volumes) that only
      // BRepCheck catches. A refused taper is reported, never quietly dropped.
      taper?: Num;
      // Midplane extrude: the profile sits in the MIDDLE of the result, half the
      // distance each side (25 symmetric = 12.5 either way of the sketch); with
      // a start offset, either way of the offset plane. A FLAG rather than a
      // start offset of -distance/2, so it STAYS symmetric when the distance is
      // edited later. With a taper the slope is mirrored about the midplane, so
      // both ends narrow (or widen) alike. Meaningless with an up-to target,
      // and the sidecar refuses the pair. Absent (never written as false) on an
      // ordinary extrude, so old documents keep their exact shape; a beta from
      // before this existed ignores it and builds one-sided.
      symmetric?: boolean;
      // "Up to" a POINT or a straight LINE (GH #41): it stops on the plane
      // parallel to the sketch through that point or line. A third target kind
      // beside `upTo` and `upToPlane`, and like them exclusive: the sidecar
      // refuses a feature carrying two. `upToOffset` applies to it the same way.
      upToRef?: ExtrudeRef;
      // Where the extrude STARTS when it is not the sketch plane (GH #41): a
      // face, a plane, a point or a line, all of them PARALLEL to the sketch
      // (the sidecar refuses a tilted or curved one rather than guess). The
      // profile is moved onto that plane before the sweep, and `startOffset`
      // is then measured from it rather than from the sketch. Absent on every
      // document written before it existed, which therefore builds exactly as
      // before.
      startFrom?: ExtrudeStart;
      // Boolean participants are decided at CREATION, MCAD-style: the bodies
      // hidden when the user made this extrude are stored here and excluded
      // from its join/cut forever after — later eye toggles are pure display
      // and can never rewrite geometry history. Absent = legacy feature: the
      // builder falls back to the document's LIVE visibility map (old files
      // keep their exact behavior until re-saved through load-stamping).
      hiddenBodies?: string[];
      // One body per CONNECTED lump instead of one body for the whole extrude:
      // four separated slices of a ring become four bodies you can colour and
      // move independently, which is what mainstream MCAD does. Connectivity is
      // the KERNEL's answer, so two selected areas that share an edge still come
      // back as ONE body.
      //
      // OPT-IN, and it has to stay that way. Body ids are POSITIONAL (`body1`,
      // `body2`, … from a counter), so turning one body into four renumbers
      // every body after it and silently re-aims any saved `body:"bodyN"`
      // selector on a fillet, shell or press/pull. Absent = legacy feature,
      // rebuilt exactly as before; the tool stamps it on NEW extrudes only, and
      // an edit preserves whatever the feature already had. Same discipline as
      // `hiddenBodies` above.
      separateBodies?: boolean;
      // A Join (or Intersect) acts only on the bodies the new solid really
      // touches or overlaps, not on every body whose bounding box meets it, and
      // keeps every piece it was given: one that touches nothing it joins stays
      // in the body as a piece of its own, with a `joinPiecesApart` warning,
      // where the old rule could delete it as debris. By box alone a lip joined
      // under a lid took in the box it sits 0.2 mm inside and welded the lid to
      // it (GH #41). Revolve, loft, sweep, thicken and Combine carry the same
      // stamp; Combine's participants are picked, so for it only the second
      // half applies.
      //
      // Stamped on NEW features only, and an edit keeps whatever the feature
      // had: an old document rebuilds exactly as it was saved, because the rule
      // changes which bodies a join takes in, and body ids are positional.
      joinTouchingOnly?: boolean;
    }
  | { id: string; type: "fillet"; edges: Selector | Selector[]; radius: Num }
  | { id: string; type: "chamfer"; edges: Selector | Selector[]; distance: Num }
  // Press/Pull one or more solid faces. `distance` is signed (the tool sets the
  // sign from the drag direction); `operation` is derived from the sign for the
  // timeline label. Planar faces extrude+boolean (boss/pocket); curved faces
  // offset the surface (e.g. resize a hole). With several faces, each is pushed by
  // the same `distance` along its own normal. `upTo` (a target face selector), when
  // set, extrudes each face up to that surface instead of by `distance`.
  //
  // `upToPlane` names a DATUM as that target instead: a datumPlane feature id, or
  // one of the base plane ids "XY"/"XZ"/"YZ". It is deliberately NOT a Selector —
  // Selector is the topology-fingerprint vocabulary and a datum has no topology to
  // fingerprint — so it follows the same by-id shape `sketch.planeId` and
  // `split.planeId` already use. Setting BOTH `upTo` and `upToPlane` is invalid:
  // the tool clears one when it sets the other and the sidecar REFUSES a feature
  // carrying both rather than silently picking one.
  //
  // `upToOffset` shifts where the extrude stops. It is measured ALONG THE EXTRUDE
  // DIRECTION (the source face normal), NOT along the target's normal: positive =
  // past the target, negative = stop short. It applies to a face target and a
  // plane target alike. `upToLevelOk` / `upToLevelSeen` are store stamps (no undo):
  // built clean once (a level target is then amber, not red) / the amber "already
  // level" note was shown once (later level rebuilds are silent).
  | { id: string; type: "press-pull"; face: Selector | Selector[]; distance: Num; operation: "join" | "cut"; body?: string; upTo?: Selector; upToPlane?: string; upToOffset?: Num; upToLevelOk?: boolean; upToLevelSeen?: boolean }
  | { id: string; type: "deleteFace"; face: Selector | Selector[]; body?: string }
  // `plane`: a base plane, or a datumPlane feature id (GH #64), resolved where
  // the mirror runs so it follows the plane. A datum not built by then makes the
  // mirror fail with mirrorNoPlane.
  //
  // `body` (on Mirror here, and on the body patterns, Scale and Simplify Mesh
  // below): the body the tool works on, stamped from the body selected when it
  // was made. Absent = the newest body at that point in the timeline, which is
  // all these tools could reach before the field existed, so every older
  // document builds exactly as it did. A named body that is gone by then is an
  // error in the sidecar (`_own_body`), never a quiet fall back to the newest.
  //
  // `bodyLineage`, written beside `body`: where that body comes from, the
  // build's `lineage` for it when the tool was made (`BodyPick`). A body id is a
  // creation counter, so it names another body once an earlier feature makes
  // one more or one fewer (a Join boss added to the part, an earlier body
  // deleted); the sidecar finds the body by these keys instead and uses `body`
  // only when they are absent (`_aimed`, `_body_by_lineage`). The tool writes
  // neither field when the selected body is the newest one anyway, so the
  // usual one-body part keeps building as it always did.
  | ({ id: string; type: "mirror"; plane: Plane3 | string } & BodyPick)
  // `operation` is threaded through the same New/Join/Cut/Intersect boolean as
  // extrude (`_boolean_into_bodies`); absent = legacy feature, defaults to "new"
  // in the builder (old behavior was a silent overwrite of the active body's
  // shape — this is the data-loss bug the field fixes, so old docs now get a
  // separate body instead, not a resurrected overwrite).
  //
  // `hiddenBodies` on revolve, loft, sweep and thicken: the bodies hidden when
  // the feature was made, left out of its join/cut, exactly as on an extrude.
  // Unlike an extrude's, an ABSENT field means no body is left out (the sidecar's
  // _captured_hidden): these four used to read the live eye states, which made
  // what an old cut removed depend on cache history (field report 05f53ee7). The
  // store stamps the field when one is made, and stamps [] on load.
  //
  // `regions` / `regionEntities` / `regionHoleEntities` on revolve and sweep:
  // the sketch areas the feature is made from, stored exactly as an extrude
  // stores them (see `ProfileAreas`) and resolved by the same sidecar resolver
  // (`_picked_profile_faces`), so a ring keeps its hole and the other profiles
  // of the sketch stay out. Absent = the WHOLE sketch, every profile with its
  // holes filled, which is what both built before they stored areas: every
  // older revolve and sweep rebuilds exactly as it did.
  | ({ id: string; type: "revolve"; sketch: string; axis: Axis3; angle: Num; operation?: "new" | "join" | "cut" | "intersect"; hiddenBodies?: string[]; joinTouchingOnly?: boolean } & Partial<ProfileAreas>)
  // Loft blends through 2+ profiles in order. `profiles` (Fusion flow) lofts the
  // SELECTED profile regions across sketches — each carries its sketch id + a 3D
  // interior anchor (a ring keeps its hole → a tube). `sketches` is the legacy
  // whole-un-consumed-sketch fallback (ribbon). One of the two is present.
  // `regionModel`: as on an extrude, written only when a picked profile is
  // bounded by a curve that crosses itself.
  | { id: string; type: "loft"; profiles?: { sketch: string; region: [number, number, number] }[]; sketches?: string[]; regionModel?: number; operation?: "new" | "join" | "cut" | "intersect"; hiddenBodies?: string[]; joinTouchingOnly?: boolean }
  // Sweep a closed profile sketch along an open path sketch (a line/arc/spline).
  // `path` names a sketch whose curve the profile follows. `pathEdges` names
  // BODY EDGES instead (#16: "select an edge of a solid to define the path…
  // should also allow for sweeping around contours not lying in a plane") — a
  // selector each, never a topology index, so the path survives upstream edits
  // that renumber topology. When `pathEdges` is present the sidecar uses it and
  // ignores `path`; `path` stays optional so an edge-path sweep needs no
  // placeholder sketch.
  //
  // `helixCircle` makes the path a HELIX (Doug 30, internal threads for 3D
  // printing): it names a circle in the `path` sketch (by entity id, a drawn,
  // construction or projected circle), and the profile winds around that
  // circle's axis instead of following the sketch's curves. The thread starts
  // where the profile is drawn and climbs `pitch` mm per turn for `turns` turns
  // (the driving value; fractional is fine) along the sketch's normal, or
  // against it with `flip`. Right-handed unless `leftHand`. A Cut also runs one
  // turn past both ends (the sidecar adds them; `turns` stays what was typed),
  // so a thread cut from the face its profile sits on has no ledge at either
  // end. Both flags are omitted when false, and every field here is absent on a
  // sweep that is not a helix, so older sweeps rebuild exactly as they did.
  //
  // `regions` and its two companions name the areas of the `profile` sketch
  // that are swept (see revolve above). Absent = the whole profile sketch.
  | ({
      id: string;
      type: "sweep";
      profile: string;
      path?: string;
      pathEdges?: Selector[];
      helixCircle?: string;
      pitch?: Num;
      turns?: Num;
      leftHand?: boolean;
      flip?: boolean;
      operation: "new" | "join" | "cut";
      hiddenBodies?: string[];
      joinTouchingOnly?: boolean;
    } & Partial<ProfileAreas>)
  // A persistent construction/datum plane in the timeline. Carries no geometry;
  // sketches and splits reference it by id (resolved to its PlaneSpec on rebuild).
  // `plane` is the source reference and `offset` shifts along its normal (mm), so
  // the offset stays editable after creation; absent offset = coincident.
  // `face` mirrors the sketch arm above: the body face the source plane was
  // picked off, so the datum (and everything referencing it by id) follows that
  // face when the body changes upstream.
  //
  // `between` makes it a MIDPLANE (Doug 81d6a239): the plane halfway between two
  // parallel references, re-derived by the sidecar every rebuild so it follows
  // both. `plane` is then the cache of where it last sat (what an older build,
  // which reads no `between`, places it at), `face` is unused, and `offset`
  // still shifts it, from the middle. Absent on every datum saved before it.
  //
  // `hinge` makes it a PLANE AT ANGLE (Doug, GH #64): the plane through that
  // line, turned `angle` degrees (a Num, default 90 when made) from the plane
  // `angleFrom` about the line, the other way with `flip`. At 90 it stands
  // square to the reference. A sketch line measures from its own sketch when
  // `angleFrom` is absent. `normalTo` makes it a PLANE NORMAL TO EDGE: square
  // to that curve at `along` (a Num, 0 the start to 1 the end, by length) of
  // it. Both are re-derived by the sidecar every rebuild like `between`, so
  // `plane` is again only the cache (an older build reads none of these), and
  // `offset` still shifts the result along its own normal. All absent on every
  // datum saved before them.
  //
  // `throughPoints` makes it a PLANE THROUGH 3 POINTS and `throughLines` a PLANE
  // THROUGH 2 EDGES (GH #64): re-derived every rebuild the same way. Which side
  // such a plane faces is not in the points or lines, so the sidecar keeps it on
  // the side `plane` faces. At most one of between / hinge / normalTo /
  // throughPoints / throughLines is set.
  | {
      id: string;
      type: "datumPlane";
      plane: PlaneSpec;
      face?: Selector;
      offset?: number;
      name?: string;
      between?: [MidplaneRef, MidplaneRef];
      hinge?: PlaneHinge;
      angleFrom?: MidplaneRef;
      angle?: Num;
      flip?: boolean;
      normalTo?: PlanePath;
      along?: Num;
      throughPoints?: [PlanePoint, PlanePoint, PlanePoint];
      throughLines?: [PlaneLine, PlaneLine];
    }
  // An imported body (STL/3MF/STEP/OBJ/GLB). The sewn/native solid is embedded as
  // a base64 BREP string so the document is self-contained and rebuilds
  // deterministically without the original file. `solid` is false for a
  // non-watertight mesh (a surface body — reference / section / sketch-over only).
  | {
      id: string;
      type: "import";
      format: "stl" | "3mf" | "step" | "obj" | "brep" | "glb";
      name: string;
      // Content hash of this body's geometry in the durable blob store, carried
      // inside the `.sindri` container. Replaced an inline base64 ASCII BREP:
      // on the 356 MiB reference assembly that field alone was 541.8 MiB, which
      // is why a large assembly could not be opened at all.
      geom?: string;
      // The pre-v5 inline payload. Still READ so every document saved before the
      // container format keeps opening; never written any more. Exactly one of
      // `geom` / `brep` is present in practice.
      brep?: string;
      source?: string;
      solid?: boolean;
      // An imported scan: `geom` holds a mesh blob (sidecar/meshblob.py), not a
      // BREP, and the body is read-only reference geometry. Set once at import;
      // absent on every other import, so their features are unchanged.
      meshOnly?: true;
      // The dominant material colour the source file carried ('#RRGGBB'), when it
      // had one — glTF only today. Provenance, not the live body colour: the body
      // is coloured by its palette SLOT (bodyColors), which this seeds via a
      // nearest-slot match at import. Kept so the match can be redone if the
      // palette changes. Omitted, never null, when the file carried no colour.
      color?: string;
      // Set on every import made from now on (the sidecar's payload carries
      // it): a mesh shell facing INTO another stays that body's cavity instead
      // of becoming an inside-out body of its own. Absent on imports saved
      // before, which keep their old split so no later body id moves.
      keepCavities?: true;
      // Set only by the sidecar's crash retry (the first try at the mesh took
      // the geometry engine down after reading it): every rebuild explodes the
      // bodies WITHOUT merging their faces, so it cannot rerun the call that
      // crashed. Load-bearing like keepCavities; absent everywhere else.
      noUnify?: true;
      // explode:false keeps a multi-solid payload as ONE body (large imported
      // assemblies: divides body count by solids-per-import). Absent/true =
      // historical one-body-per-solid behavior.
      explode?: boolean;
      // The XCAF assembly tree, when the imported STEP carried one. Both are
      // absent for every other import and for every document saved before this
      // existed, which is what keeps those rebuilding byte-identically.
      //
      // `nodes` is the product tree in pre-order; `parent` indexes back into it
      // and is null at a root. A subassembly instanced twice appears as two
      // nodes, so the occurrences stay independently selectable.
      //
      // `parts` has ONE row per body, in body order: row i binds to top-level
      // child i of `brep`, which is a FLAT compound of world-placed leaves.
      // `faces` is a checksum on that ordinal binding — the sidecar refuses the
      // whole tree and falls back to unnamed bodies if it disagrees, because a
      // wrong tree still builds and would just label parts with each other's
      // names. Rows are objects so a later phase can add fields to them.
      //
      // `intact: true` is written only by Insert > Part from File, on a part of
      // several solids: the part is another document's body exactly as that
      // document showed it, so it is built without a second debris pass, which
      // would delete the small pieces of an assembly that document kept whole.
      nodes?: { name: string; parent: number | null; color?: string }[];
      parts?: { node: number; faces: number; intact?: boolean }[];
      // Provenance (sidecar/import_source.py), set on every import made from
      // now on and absent on every older one, which rebuilds exactly as it
      // did. `sourceHash` is the sha256 of the file's bytes; `importerVersion`
      // the importer that made `geom` (an older one OFFERS "Update import from
      // source", src/io/importUpdate.ts); `sourceEmbedded` says a copy of the
      // file rides in the .sindri (container.rs `source/`), so the update works
      // on a machine that never had the file. Never read by a rebuild.
      sourceHash?: string;
      importerVersion?: number;
      sourceEmbedded?: true;
    }
  // Cut a body by a plane. keep=top/bottom keeps one side; keep=both splits it
  // into separate bodies. `body` targets a specific body (default: the active one);
  // `bodies` cuts every listed body (an explicit multi-pick, or "All visible
  // bodies" as the ids stood when OK was pressed). The cutting plane is an
  // inline `plane` or `planeId` (a datum plane by id).
  //
  // `face` mirrors datumPlane's: the planar body face `plane` was picked off, so
  // the cut FOLLOWS that face when the body changes upstream instead of staying
  // where the face used to be. `plane` stays the cached placement it falls back
  // to. `offset` (mm, default 0) moves the cut along the plane's normal, on top
  // of whichever of plane / planeId / face placed it. Keep "top" is the side the
  // normal points to, which the panel calls Above.
  //
  // Both are absent from every split saved before the Split Body panel, which
  // is what keeps those rebuilding as they did.
  //
  // `allVisible: true` = the panel's "All visible bodies (N)" was the choice,
  // and `bodies` is the visible ids as they stood at OK. Only then is a body
  // the plane misses quiet (a plane through an assembly misses most of it);
  // bodies picked one by one that it misses are named in a warning. An OLD
  // split with `bodies` and neither `offset` nor `face` came from "Cut all
  // bodies" and is quiet the same way.
  | { id: string; type: "split"; plane?: PlaneSpec; planeId?: string; face?: Selector; offset?: Num; keep: "top" | "bottom" | "both"; body?: string; bodies?: string[]; allVisible?: true; groupSides?: boolean }
  // Boolean-combine bodies. The target is modified in place; tool bodies are
  // consumed unless keepTools. Omitted target/tools default to "all bodies".
  // `joinTouchingOnly`: see the extrude above.
  | { id: string; type: "combine"; operation: "join" | "cut" | "intersect"; target?: string; tools?: string[]; keepTools?: boolean; joinTouchingOnly?: boolean }
  // Primitive bodies. Each creates a new body; edit the dimensions and the
  // centre in the inspector. Handy as boolean tool bodies for Combine.
  // `x`/`y`/`z` is the world position of the body's CENTRE; absent is 0 (a
  // primitive saved before them is centred on the origin). One placed off the
  // origin makes the document format v7 (migrate.savedVersion). `onGrid`: a
  // new primitive rests on the grid, its `z` kept at half its height (a
  // sphere's radius) as it is resized, until Centre Z is typed (numFields
  // restOnGrid). Only the app reads it: `z` always holds the number.
  | { id: string; type: "box"; length: Num; width: Num; height: Num; x?: Num; y?: Num; z?: Num; onGrid?: true }
  | { id: string; type: "cylinder"; radius: Num; height: Num; x?: Num; y?: Num; z?: Num; onGrid?: true }
  | { id: string; type: "sphere"; radius: Num; x?: Num; y?: Num; z?: Num; onGrid?: true }
  // Hollow the active body to a wall thickness, removing the selected faces
  // (none = a fully closed hollow).
  | { id: string; type: "shell"; thickness: Num; faces?: Selector | Selector[] }
  // Offset Face: move the selected faces along their own normals, the body
  // staying closed (neighbouring faces stretch to follow). Unlike Press/Pull's
  // planar path this is a true surface offset, so it is restricted to flat and
  // cylindrical faces — OCCT's BRepOffset is not safe on anything else.
  | { id: string; type: "offsetFace"; faces: Selector | Selector[]; distance: Num; body?: string }
  // Thicken: give surface geometry a wall. `faces` absent = the whole body,
  // which is how a non-watertight mesh import (a surface body, `solid: false`)
  // becomes real material. `symmetric` grows it both ways about the surface.
  | { id: string; type: "thicken"; faces?: Selector | Selector[]; thickness: Num; symmetric?: boolean; operation?: "join" | "new"; body?: string; hiddenBodies?: string[]; joinTouchingOnly?: boolean }
  // Taper the selected faces by an angle about a neutral plane (pull axis).
  | { id: string; type: "draft"; faces: Selector | Selector[]; angle: Num; axis: Axis3 }
  // Text embossed (raised) or engraved (cut) directly on a solid face — the
  // click-a-face counterpart to the sketch `text` entity, which it shares a font
  // engine with, so both produce identical glyphs.
  //
  // `plane` is the glyph LAYOUT frame, captured from the picked face when the
  // tool ran; `u`/`v` place the text within it. The sidecar re-checks on every
  // rebuild that the face is still coplanar with it, so an upstream edit that
  // moves the face raises instead of leaving the glyphs floating.
  //
  // The selector field is named `face` on purpose: SELECTOR_FIELDS in
  // features/repickReference.ts already lists that name, so the shipped
  // "Re-pick face" repair covers this feature with no extra wiring.
  //
  // `pick` is the 3D point the user clicked. Unused while this is planar-only,
  // but it is what disambiguates WHICH projected face a glyph belongs to on a
  // curved or overhung body — neither nearest-hit nor face-normal sign is
  // correct there, so the point has to be stored at pick time or it is lost.
  | {
      id: string;
      type: "textOnFace";
      face: Selector;
      body?: string;
      pick: Vec3;
      plane: PlaneDef;
      text: string;
      height: Num;
      depth: Num;
      // "flat" is a third SHAPE, not a depth of zero: the glyphs are imprinted
      // into the face so each becomes its own B-rep face, flush with the
      // surface, and only `colorSlot` distinguishes them. `depth` and `bevel`
      // are kept on the feature so switching style and back loses nothing, but
      // the sidecar neither reads nor validates them on that path.
      operation: "emboss" | "engrave" | "flat";
      font?: string;
      style?: "regular" | "bold" | "italic" | "bolditalic";
      align?: "left" | "center" | "right";
      angle?: Num;
      boxWidth?: Num;
      u?: Num;
      v?: Num;
      /** Palette slot the GLYPHS print on, independent of the body's own slot.
       *  Absent means "inherit the body's". The sidecar records exactly which
       *  faces the text added — for an emboss or engrave, new AND off the text's
       *  plane (face ownership alone is last-modifier and would claim the host
       *  face too); for a flat text, the imprinted regions matched by their
       *  (area, centre) fingerprint, since those ARE in the plane. Either way it
       *  colours the letters and not the surface they sit on.
       *
       *  A flat text with no slot is invisible, so the panel picks one for you
       *  the moment that style is chosen. */
      colorSlot?: number;
      // Bevel on the letter rim, as a WIDTH in mm — never an angle. With an
      // angle the offset would be depth*tan(angle), so editing the separately
      // editable depth would silently walk the bevel across the size at which
      // the kernel stops coping.
      //
      // "auto" picks the operator that clears every glyph of the string in this
      // font, preferring chamfer for an emboss and fillet for an engrave.
      // Neither is hard-coded: measured per-font success spans 11%-89% and the
      // winner flips by family, and the choice is per GLYPH, because insisting
      // on one operator refuses strings that mixing completes.
      //
      // "taper" is a different shape entirely — sloping walls rather than a
      // blended rim — and is flat-faces-only. It is also the least reliable
      // path in the feature (45 of 62 glyphs succeed, and 2 return silently
      // corrupt geometry), so every result is validated and a bad one refuses.
      bevel?: Num;
      bevelStyle?: "auto" | "chamfer" | "fillet" | "taper";
    }
  // Replicate a body on a grid / around an axis (copies are unioned): `body`,
  // or the active body without one (see mirror).
  | ({ id: string; type: "patternRect"; countX: Num; countY: Num; spacingX: Num; spacingY: Num } & BodyPick)
  | ({ id: string; type: "patternCircular"; count: Num; angle: Num; axis: Axis3 } & BodyPick)
  // Merge near-coplanar facets of an imported mesh (angular tolerance, degrees):
  // recovers planar faces / reduces facet count. Coarsens curved regions.
  // `body`, or the active body without one (see mirror).
  | ({ id: string; type: "simplifyMesh"; tolerance: Num } & BodyPick)
  // Scale `body` (the active body without one, see mirror) uniformly about the
  // origin (factor; 1 = unchanged).
  | ({ id: string; type: "scale"; factor: Num } & BodyPick)
  // Move the active body — or the bodies listed in `bodies` (multi-select) —:
  // translate (dx,dy,dz mm) + rotate (rx,ry,rz degrees, three.js Euler "XYZ" =
  // build123d Rot). The rotation turns about `pivot` [x,y,z] mm when it is set:
  // the Move panel's Centre, the middle of what moved, frozen where it was when
  // the move was made, so the move stays the same rigid motion after upstream
  // edits, as dx does. Absent on every move saved before it existed, which turn
  // about the world origin and so rebuild exactly as they did; a beta from
  // before it ignores it and turns about the origin.
  | {
      id: string; type: "move"; dx: Num; dy: Num; dz: Num; rx: Num; ry: Num; rz: Num; bodies?: string[];
      pivot?: [number, number, number];
    }
  // Repair boolean rot on a body — or all bodies when `body` is omitted: unify
  // glued/overlapping solids left by joins of ragged imports, then collapse
  // facet debris (slivers, near-coplanar staircases). Parametric because
  // downstream booleans re-manufacture debris; best-effort in the sidecar (a
  // body it can't confidently clean passes through unchanged). `fit: 2` also
  // recognises cones, spheres and tori; a Clean Up saved before that has no
  // `fit` and keeps the cylinders-only fitter, so its body rebuilds unchanged.
  | { id: string; type: "cleanUp"; body?: string; tolerance?: Num; fit?: 2 }
  // Remove bodies by id (mainstream MCAD "Remove"). Runs at its point in the timeline and
  // drops the listed bodies from the model — the way to delete a body from the
  // browser. Body ids are positional, so this is appended at the end.
  | { id: string; type: "removeBody"; bodies: string[] }
  // One body per disjoint solid: the first piece stays in `body` (same id), the
  // rest are appended as new bodies, so no existing body id moves.
  | { id: string; type: "separate"; body: string }
  // Fuse a body's solids into one (an import made of overlapping solids and
  // loose zero-thickness surfaces exports as a non-manifold STL). Appended at
  // the END like separate, and the body keeps its id, so no existing body id
  // moves. Pieces that do not touch stay in the body, and the build says so.
  | { id: string; type: "mergeSolids"; body: string }
  // Cut (internal) or add (external) a real helical thread on a cylindrical
  // face — a hole wall or a shaft. `face` is a by:"match" fingerprint
  // selector, NEVER by:"nearest": unlike a plain press/pull target, this
  // reference has to survive being RE-OPENED for editing after an upstream
  // change, and a point-based pick silently rebinds to the wrong face
  // (selector corpus: 26/187 for `nearest`, 0/33 for `match`).
  //
  // `internal`/`external` is NOT stored: the sidecar derives it fresh every
  // rebuild from the picked face's own outward normal, so a boss that
  // upstream becomes a bore is never silently threaded wrong.
  //
  // `fit` is Exact (the default, no clearance) or "print" (loosen the FLAT
  // boundary of the thread tool's profile by `clearance`, the app's
  // remembered print-clearance preference AT THE TIME this feature was
  // created — see threadTool.ts). `clearance` is only read when `fit` is
  // "print"; absent then means 0.
  //
  // `length` is the threaded depth along the axis, mm; absent = the picked
  // face's own full axial length (the sidecar's default, re-measured every
  // rebuild so a face that grows or shrinks upstream keeps threading all the
  // way down it).
  //
  // `starts` is how many parallel helical grooves the thread has — the real
  // Tr8x8 printer leadscrew is 4, not 1 (2 mm pitch, 8 mm lead). Absent means
  // the chosen standard's own natural count (looked up from
  // thread_standards.json, 4 for Tr8x8, 1 for every other listed size); only
  // stored when the user overrides that for a custom lead screw (1-8).
  | { id: string; type: "thread"; face: Selector; body?: string; standard: string; fit?: "exact" | "print"; clearance?: Num; length?: Num; leftHand?: boolean; starts?: Num }
  // Printed surface texture: real mesh displacement (not appearance-only), computed
  // by the sidecar at tessellation time. `faces` absent = whole body (then `body`
  // names the target, required); present = the operated face set (mirrors
  // shell/draft's `faces`, not press-pull's singular `face`).
  | {
      id: string;
      type: "texture";
      kind: "knurl" | "hex" | "waves" | "ribs" | "voronoi" | "noise" | "image";
      faces?: Selector | Selector[];
      body?: string; // required when faces is absent; optional disambiguator otherwise
      depth: Num; // mm, displacement magnitude
      scale: Num; // mm, pattern period / cell size
      angle?: Num; // degrees — orientation (waves/ribs vertical vs diagonal; knurl/hex lattice rotation)
      offset?: Num; // mm, phase shift (advanced)
      // 0..1, reused per profile: under "facet" it is the flat-LAND fraction for
      // the periodic kinds, the wall width for the cellular ones, and the
      // terrace count for noise/image; under "round" it is the old power-curve
      // crispness.
      sharpness?: Num;
      // Surface profile. "facet" (DEFAULT) = hard surface: planar facets and
      // real creases, which is what actually survives a 3D print — a printer
      // rounds a sub-millimetre sinusoid into mush. "round" = the original
      // smooth fields.
      profile?: "facet" | "round";
      // mm the pattern fades to nothing over at a face boundary. 0 (default) =
      // a clean machined cut-off. The boundary ring itself stays undisplaced
      // either way, which is what keeps the mesh crack-free at the seam.
      boundaryInset?: Num;
      direction?: "out" | "in" | "both"; // procedural kinds: emboss/deboss/symmetric (default "out")
      seed?: Num; // voronoi/noise
      invert?: boolean; // image kind: emboss vs deboss sample reading
      imagePath?: string; // image kind: absolute path, sidecar reads by path (like import's brep flow)
      colorSlot?: Num; // palette slot the textured faces print in (two-tone inlay); absent = body's own color
    };

export type FeatureType = Feature["type"];

// A redefined ViewCube side: the model face the user mapped to a cube side. The
// stored face is oriented toward the camera when that side is clicked. `normal`
// faces out of the model surface; `up` is the in-view up direction (screen +Y).
export type ViewCubeSide =
  | "front"
  | "back"
  | "left"
  | "right"
  | "top"
  | "bottom";
export type ViewOverride = { normal: [number, number, number]; up: [number, number, number] };

// --- parameters/equations engine (frontend-only; the sidecar sees numbers) ---

/** Canonical unit kind of a parameter: lengths are mm, angles degrees, counts raw. */
export type ParamUnit = "mm" | "deg" | "count";

/** Where a MODEL parameter's evaluated value is written. All ids are the existing
 *  stable ids (feature.id, entity.id, pattern.id, constraint.id) — never indices.
 *  Entity targets are only used for solver-rigid shapes (polygon/slot/text);
 *  solved geometry is driven through a dimension constraint instead. */
export type ParamTarget =
  | { kind: "feature"; feature: string; field: string }
  | { kind: "constraint"; sketch: string; constraint: string }
  | { kind: "entity"; sketch: string; entity: string; field: string }
  | { kind: "pattern"; sketch: string; pattern: string; field: string };

/** One row of the parameter table. `expr` is the source of truth; `value` is the
 *  cached evaluation result in canonical units and is ALWAYS present, so a build
 *  (and any pre-expression reader) can run without evaluating anything. */
export interface ParamDef {
  expr: string;
  value: number;
  unit: ParamUnit;
  comment?: string;
  /** present = model parameter (dN, drives one field); absent = user parameter. */
  target?: ParamTarget;
  /** RESERVED (unimplemented): driven-dim params are geometry→value sources. */
  driven?: boolean;
}

export interface CadDocument {
  parameters: Params;
  /** Parameter table (source of truth for expressions). `parameters` is the
   *  derived name→value cache regenerated from this on save/send, so the sidecar
   *  and pre-v2 readers keep working off plain numbers. Absent = legacy doc. */
  paramDefs?: Record<string, ParamDef>;
  features: Feature[];
  // optional per-side ViewCube redefinitions; persisted with the document.
  viewOverrides?: Partial<Record<ViewCubeSide, ViewOverride>>;
  // --- non-geometry project state, persisted so reopening fully restores the
  // session (the geometry rebuild ignores these; only parameters+features build).
  /** file-format version, for future migrations (current = 1). */
  version?: number;
  /** feature ids currently suppressed (skipped on rebuild). */
  suppressed?: string[];
  /** timeline rollback marker: count of active features; absent/null = all built. */
  rollback?: number | null;
  /** explicit per-sketch show/hide overrides (id → visible). */
  sketchVisibility?: Record<string, boolean>;
  /** explicit per-body show/hide overrides (body id → visible). */
  bodyVisibility?: Record<string, boolean>;
  /** explicit per-construction-plane show/hide overrides (datum feature id → visible). */
  planeVisibility?: Record<string, boolean>;
  /** explicit per-body display-name overrides (body id → name). Body ids are
   *  positional, so a rename re-attaches if an upstream feature is reordered. */
  bodyNames?: Record<string, string>;
  /** filament palette (≤4 slots for the U1 toolchanger); slot index → name+hex,
   *  plus an optional material type (e.g. "PLA") when synced from the printer. */
  palette?: { name: string; color: string; material?: string }[];
  /** per-body palette-slot assignment (body id → slot index into `palette`). */
  bodyColors?: Record<string, number>;
  /** Reference images placed on a plane to trace over (src/document/canvas.ts).
   *  Display only: never part of what is built (effectiveDoc leaves them out),
   *  and the image itself is not in here, only its content hash. */
  canvases?: CanvasRef[];
  /** Which features an AI agent made (feature id → who and when), for the
   *  "made by" badge. Display only: the build never reads it. Kept IN the
   *  document like viewOverrides rather than in a store overlay, so undo takes
   *  it back with its feature: feature ids come back after a reopen
   *  (DocumentStore.nextId only avoids the ones used this session), and an
   *  overlay would badge the human's next feature as the agent's. */
  agentProvenance?: Record<string, AgentProvenance>;
  /** Per-body look (body id → preset + own colour/roughness): glass, metal,
   *  wood... Display and render only, SEPARATE from the print palette
   *  (`bodyColors`): the build never reads it and 3MF export ignores it. Kept
   *  IN the document, like canvases, so a change is one undo step. Body ids
   *  are positional, the same as `bodyColors`. */
  bodyAppearance?: Record<string, BodyAppearance>;
}

/** Who made a feature, when an agent did: the MCP client's self-reported name
 *  (display only, never a security boundary) and an ISO time. */
export interface AgentProvenance {
  client: string;
  at: string;
}

/** The image formats a canvas takes, by the suffix its bytes are stored under
 *  (the bytes decide: canvasImages.sniffImage). */
export type CanvasImageExt = "png" | "jpg" | "webp";

/** One canvas: a reference image lying on a plane.
 *
 *  Placement is in the PLANE's own 2D coordinates (SketchPlane u/v, mm), so
 *  the same numbers mean the same thing on a tilted face as on XY, and a canvas
 *  that follows a face or a datum moves with it without any of these changing.
 *  The plane is found the way a sketch's is: `face` (a flat body face it
 *  follows), else `planeId` (a datum plane it follows), else `plane`, which is
 *  also the cache the other two fall back to. */
export interface CanvasRef {
  id: string;
  name: string;
  /** sha256 of the stored image bytes, the suffix they are stored under, and
   *  the image's size in pixels (its aspect ratio, kept so the canvas keeps its
   *  shape even when the image itself cannot be loaded). */
  image: { hash: string; ext: CanvasImageExt; width: number; height: number };
  plane: PlaneSpec;
  planeId?: string;
  face?: Selector;
  /** centre of the image on the plane, mm */
  x: number;
  y: number;
  /** degrees, counter-clockwise about the plane normal */
  rotation: number;
  /** mm across the image's own width; the height follows the aspect ratio */
  width: number;
  flipX?: true;
  flipY?: true;
  /** 0..1 */
  opacity: number;
  /** drawn over the bodies instead of being hidden behind them */
  onTop?: true;
  /** placement cannot change until unlocked */
  locked?: true;
  hidden?: true;
}

// A machine-readable classification on an error or a diagnostic. Prose is for
// the user; this is what code branches on — the Re-pick affordance used to match
// the exact string "ambiguous nearest pick", so rewording a Python message
// silently disabled a TypeScript feature.
//
// The `(string & {})` member is load-bearing: it keeps autocomplete for the known
// codes while letting an UNRECOGNISED one type-check, so a newer sidecar emitting
// a code this build has never heard of degrades to "unclassified" instead of
// failing to compile. Adding a code is a pure addition; renaming one is breaking.
export type GeomErrorCode =
  | "ambiguousReference"
  | "referenceNotFound"
  | "cancelled"
  | "timedOut"
  | "stalled"
  | "kernelCrashed"
  | "featureCrashed"
  | "featureTimedOut"
  | "shellCrashed"
  | "shellTimedOut"
  | "shellNotHollow"
  | "shellWallsMissing"
  | "shellNotOpened"
  | "kernelNoShape"
  | "stoppedByOther"
  | "engineUnavailable"
  | "replyTooLarge"
  | "bodyTooLarge"
  | "unknownOp"
  | "badRequest"
  | "expectFailed"
  | "budgetExhausted"
  | "matchImplausible"
  | (string & {});

// Optional per-selector resolution diagnostic (selector v2). Lets a rebuild surface
// a low-confidence / best-effort match WITHOUT failing the build; downstream tooling
// (e.g. an importer deciding parametric-vs-captured) reads it. Code that ignores
// `diagnostics` behaves exactly as before.
export interface ResolveDiag {
  feature_id?: string;
  // "combine" = a dangling-reference combine skipped (no-op);
  // "edgeOpFailed" = a fillet/chamfer failed and `failed` names the edges the
  // sidecar's per-edge probe blamed (or ALL members when only the combination
  // fails), so the UI can paint exactly those edges red;
  // "sealedVoid" = a Cut gave a solid a second shell, i.e. it closed a cavity
  // INSIDE the body instead of breaking its surface. Not a resolution at all —
  // it describes the RESULT, so `resolved`/`confidence`/`lossy` carry neutral
  // values on it — and not an error either, because a deliberate hollow is legal.
  // "cleanUpFitted" = Clean Up's surface-fitting pass read N flat faces as
  // cylinders. Same shape and the same neutral values as sealedVoid: it too
  // describes a RESULT, and it too is legal (that pass is what re-fits a
  // pre-#49 import). It exists because the pass has no provenance to read, so a
  // deliberately many-sided prism you drew yourself is fitted just as readily.
  // "splitSeparated" / "splitSeparatedKept" / "splitDamagedParts" = a split
  // BUILT but has something to say that is not an error: a plane lying between
  // the parts only separated them (Keep Both) or kept one side's parts and
  // removed the others (Above/Below), or damaged parts it left whole rather
  // than repair. They carry a `reason` (a warning: amber chip, and main.ts
  // toasts it yellow). "splitMissed" is a body of a split over several that
  // the split left unchanged (the plane misses it, or only lies on a face of
  // it). On bodies the user picked it carries a `reason` and is a warning like
  // the others; on an "All visible" cut, or an old "Cut all bodies", it has NO
  // `reason` and lights nothing (a plane through an assembly misses most of
  // it). The same code is the red error of a one-body split that misses, so
  // as a warning it has a sentence of its own (engine.warning.splitMissed,
  // splitWarnings.diagnosticText). "splitBodiesGone" (with `count`, no body):
  // some of the bodies a split names do not exist at its place in the timeline,
  // the rest were cut. "splitLegacyVolume": a split saved before the Split Body
  // panel cut damaged parts of a body and its pieces do not add up. Both are
  // warnings. Kind and code are the same string for all.
  // "mergeDroppedSurfaces" / "mergeDamagedLeftOut" / "mergeSeparatePieces" = a
  // Merge into one solid BUILT and dropped `count` loose zero-thickness
  // surfaces, left `count` damaged solids out of the fuse (never repaired), or
  // left the body as `count` pieces that do not touch. "separateDroppedSurfaces"
  // = a Separate of a body with solids dropped `count` loose surfaces beside
  // them (no thickness, so they did not become bodies); "separateDroppedFaces"
  // = a Separate of a surface body dropped `count` loose faces that belong to
  // none of its surfaces. All five are warnings with a `reason`, toasted like
  // a split's (splitWarnings.toastsWarnings); kind and code are the same string.
  // "cutOnlyHidden" = a Cut (extrude, revolve, loft, sweep) removed nothing
  // because the only material it reaches is in bodies hidden when it was made:
  // the first is `body_id`, `count` how many. A warning with a `reason`, on the
  // amber chip and toasted once whatever the feature (splitWarnings.TOASTED_CODES).
  // "joinOnlyHidden" = a Join (extrude, revolve, loft, sweep, thicken) BUILT —
  // it still added a new body, a Join with nothing to act on always has — but
  // the only bodies its prism reaches were hidden when it was made, so nothing
  // was merged and the new body is the whole story, not a sign anything is
  // wrong (field report 14f32f87). Same shape as `cutOnlyHidden`: the first is
  // `body_id`, `count` how many, a warning with a `reason`, amber chip, toasted
  // once whatever the feature.
  // "joinPiecesLeftOut" = a join (a Combine join, or a Join-mode extrude,
  // revolve, sweep, loft or thicken) built but left `count` of the pieces being
  // joined out of the body, because they do not touch it and the debris rule
  // drops a floating piece under 0.1% of the biggest (field report 9728490b).
  // A warning with a `reason` on the amber chip, toasted by its code whatever
  // the feature (splitWarnings.ts TOASTED_CODES). Its sentence says "the joined
  // body", never a name: the result can go by the name of the piece that went.
  // Kind and code are the same string.
  // "joinPiecesApart" = a join stamped `joinTouchingOnly` (Feature, extrude)
  // kept `count` pieces that do not touch the rest of the body in it, as pieces
  // of their own. A warning with a `reason`, on the amber chip only, never
  // toasted: nothing was lost (splitWarnings.ts). Kind and code are the same
  // string.
  // "shellPiecesLeft" = a Shell with faces to open, on a body made of several
  // separate pieces (a Pattern's copies, a Mirror across a gap), hollowed the
  // pieces that own a picked face and left the other `count` as they were. A
  // warning with a `reason`, on the amber chip only, never toasted: nothing
  // was lost. Kind and code are the same string.
  // "distanceLimited" / "revolveOverTurn" / "patternOverlap" = the feature built,
  // but not what was typed: a Press/Pull or Offset Face moved `count` faces less
  // than asked (the 90% cap), a revolve past a full turn built the rest of its
  // angle only, a pattern's copies land on each other. Warnings with a `reason`,
  // amber chip, toasted by code. Kind and code are the same string.
  kind:
    | "edge" | "face" | "combine" | "edgeOpFailed" | "sealedVoid" | "cleanUpFitted"
    | "splitSeparated" | "splitSeparatedKept" | "splitDamagedParts" | "splitMissed" | "splitBodiesGone" | "splitLegacyVolume"
    | "mergeDroppedSurfaces" | "mergeDamagedLeftOut" | "mergeSeparatePieces"
    | "separateDroppedSurfaces" | "separateDroppedFaces" | "cutOnlyHidden" | "joinOnlyHidden" | "joinPiecesLeftOut" | "joinPiecesApart"
    | "shellPiecesLeft"
    | "distanceLimited" | "revolveOverTurn" | "patternOverlap";
  resolved: number; // how many entities matched (0 for a skipped combine)
  confidence: number; // 0..1 — margin to the runner-up candidate (1 = lone clear winner)
  lossy: boolean; // a marginal / drift-path match was taken (or a feature was skipped)
  reason?: string;
  /** upToLevel only: the note was already said for this target (the store's
   *  `upToLevelSeen` stamp), so the sidecar sends it without a `reason` and it
   *  lights no chip or toast. Still in the reply so an agent sees the no-op. */
  acknowledged?: boolean;
  /** Machine-readable classification; prefer this over matching `reason`. */
  code?: GeomErrorCode;
  /** A `{body}` slot in `reason` is filled from these, exactly as for a
   *  FeatureError (featureErrorText): the sidecar's own id, and the UNTRUSTED
   *  name it stood for. Display only. */
  body_id?: string;
  subject?: string;
  /** splitDamagedParts: how many damaged parts were left whole;
   *  splitBodiesGone: how many of the named bodies are not there;
   *  mergeDroppedSurfaces / separateDroppedSurfaces: loose surfaces dropped;
   *  separateDroppedFaces: loose faces dropped;
   *  mergeDamagedLeftOut: damaged solids left out; mergeSeparatePieces: the
   *  pieces the merged body is now; joinPiecesLeftOut: pieces left out of a join;
   *  joinPiecesApart: pieces of a join that stay apart in the body;
   *  shellPiecesLeft: pieces of the body a Shell left as they were;
   *  distanceLimited: faces moved less than asked; patternOverlap: different
   *  places the copies stand in */
  count?: number;
  /** patternOverlap: the copies asked for. */
  parts?: number;
  /** revolveOverTurn: the degrees that were built. */
  angle?: number;
  /** distanceLimited, mm: how far the face that moved least went, and how far
   *  it was asked to. */
  distance?: number;
  asked?: number;
  failed?: { mid: [number, number, number] }[]; // edgeOpFailed only: failed edges' midpoints
  // Ambiguous-reference repair (reason === "ambiguous nearest pick"): `at` is the
  // SELECTOR's own stored point — not the geometry that was found — which is what
  // identifies WHICH selector of a multi-selector feature to re-pick. `candidates`
  // are the tied entities, already human-readable, for the message shown to the user.
  at?: [number, number, number];
  candidates?: string[];
  /** Structured twin of `candidates`: each tied entity's real fingerprint, with
   *  the distance it was scored on. `candidates` is PROSE for a human and stays
   *  `string[]`; these are what a caller turns into a `{by:"match", fp}` selector
   *  to repair the reference without a viewport pick. Bounded to 3, same as
   *  `candidates` — an ambiguity band scales with the runner-up distance, so a
   *  badly stale selector can tie against a great many entities. */
  candidateFps?: { fp: EdgeFingerprint | FaceFingerprint; dist: number }[];
}

// Mesh wire arrays arrive either as plain JSON number arrays (text replies,
// the Rust in-process backend) or as typed-array views over a binary WS frame
// — every consumer only indexes / reads .length, valid on both members.
export type F32Wire = number[] | Float32Array;
export type U32Wire = number[] | Uint32Array;

/** One feature that failed while the rest of the timeline still built.
 *
 *  `message` may contain the literal `{body}` where a body's name belongs. The
 *  sidecar deliberately does NOT interpolate the name: it came out of the
 *  document, and on an imported assembly that means out of the STEP file, so it
 *  is untrusted text that must stay in a field of its own rather than dissolve
 *  into prose (sidecar/untrusted.py). Fill the slot with
 *  `featureErrorText(e, bodies)` — never by hand, and never by appending. */
export interface FeatureError {
  feature_id?: string;
  message: string;
  code?: GeomErrorCode;
  /** The sidecar's id for the body the failure is about. Safe to branch on. */
  body_id?: string;
  /** UNTRUSTED: that body's (or feature's) name as it stood when the build
   *  failed, already capped and control-stripped by the sidecar. Display only. */
  subject?: string;
  /** Numbers the coded sentence counts (featureErrorText passes them to the
   *  translation): e.g. splitDamagedAllMore's bodies (`count`) and damaged
   *  parts in all (`parts`). Ours, never document text. */
  count?: number;
  parts?: number;
  /** Another feature the sentence is about, by id (blendCornerTaken: the
   *  earlier fillet in the way; sketchNotBuilt: the sketch that failed).
   *  featureErrorText names it as the timeline or the Browser does. */
  feature_ref?: string;
  /** Degrees the coded sentence names (draftBroken: the draft angle asked
   *  for), passed to the translation as `{angle}`. Ours, never document text. */
  angle?: number;
}

/** One body's exact kernel mass properties, or a record of why it has none.
 *
 *  A discriminated union on `measured` so `b.volume` cannot be read without
 *  narrowing first. An unmeasurable body carries NO numeric fields at all rather
 *  than zeros — zero volume and absent volume mean different things, and the type
 *  enforces that distinction instead of letting `undefined` reach a formatter. */
export type BodyMassProperties =
  | {
      id: string;
      name?: string;
      measured: true;
      /** mm^3, exact (not from the display mesh) */
      volume: number;
      /** mm^2, exact */
      area: number;
      com: [number, number, number];
      /** null when the body has no publishable extent: no triangulation, or
       *  unbounded geometry (OCCT reports +/-1e100, which reads as a real
       *  number and would poison total.bbox). */
      bbox: { min: [number, number, number]; max: [number, number, number] } | null;
      counts: { solids: number; shells: number; faces: number; edges: number; vertices: number };
      /** present only when the request set `checks` */
      valid?: boolean;
      watertight?: boolean;
    }
  | { id: string; name?: string; measured: false; reason: string };

/** Reply to the `massProperties` op. `counting` and `bboxSource` pin conventions
 *  that change what the numbers mean: counts follow the addressable (build123d)
 *  convention rather than raw topology, and the box comes from the triangulation,
 *  so it is conservative — never tighter than exact. */
export interface MassPropertiesResult {
  units: "mm";
  counting: string;
  bboxSource: string;
  bodies: BodyMassProperties[];
  total: {
    /** how many bodies were MEASURED — not how many were asked about */
    bodies: number;
    volume: number;
    area: number;
    /** null when the total volume is zero (nothing to weight the mean by) */
    com: [number, number, number] | null;
    bbox: { min: [number, number, number]; max: [number, number, number] } | null;
    counts: Partial<Record<"solids" | "shells" | "faces" | "edges" | "vertices", number>>;
  };
  /** requested ids that matched no live body — reported, never silently dropped */
  unknown?: string[];
  warnings?: { message: string; feature_id?: string; code?: GeomErrorCode }[];
}

export interface RebuildResult {
  mesh: { positions: F32Wire; indices: U32Wire; faceIds: U32Wire; normals?: F32Wire };
  edges: { id: string; points: [number, number, number][]; body?: string }[];
  bbox: { min: Vec3; max: Vec3 };
  // per-body metadata: which faceId range each body occupies in the merged mesh
  // (lets the browser tree list bodies and picking map a face back to its body).
  // `etag` (when the backend supplies one) is a content fingerprint the render
  // layer diffs to decide whether a body needs rebuilding at all — absent means
  // "always rebuild" (e.g. the in-process Rust backend, which has no etag cache).
  // `pieceOf`: a piece a Split Body made, as [the body it came from, its
  // number (2, 3, ...)]. The Browser shows it as "<that body's rename> (n)"
  // when the source was renamed and the piece was not (DocumentStore.bodyName).
  // `lineage`: where the body comes from, as lineage keys ("<feature id>/<n>",
  // the n-th body that feature made; a joined body holds the keys of all that
  // was joined into it, a split piece its whole body's and one of its own).
  // Unlike `id`, a creation counter, they stay with the body when an earlier
  // feature is added or deleted: a tool made on a picked body stores them
  // (`BodyPick`). Absent from a backend that does not track them.
  bodies?: { id: string; name: string; faceStart: number; faceCount: number; faceOwners?: (string | null)[]; textureColorSlots?: (number | null)[]; etag?: string; nodeRef?: string; pieceOf?: [string, number]; lineage?: string[];
    // An imported scan (mesh reference body): triangles with no B-rep behind
    // them, ONE face id. Picking, tools and snapping branch on this.
    meshOnly?: true }[];
  // selector-resolution diagnostics, when any selector resolved with low confidence.
  diagnostics?: ResolveDiag[];
  /** feature id -> the plane the sidecar actually USED this rebuild, for every
   *  feature carrying `face` (resolved from the face, or fallen back to the
   *  cached one). READ-ONLY: the frontend looks it up, it is never written back
   *  into the document. So there is no undo question, no convergence contract
   *  and no resume cap (contrast projectionUpdates, which needed all three). */
  planes?: Record<string, PlaneDef>;
  // set when features failed but the rest of the timeline still built — the
  // mesh above is everything EXCEPT the failed features' effects. featureError
  // is the LAST (most downstream) failure — the one closest to the user's
  // latest action; featureErrors lists them all, timeline order. The reply is
  // still ok:true so the model renders alongside the error banner.
  //
  // `message` may carry a `{body}` slot where a body's name belongs — the
  // sidecar does not interpolate document text into prose. `body_id` is the
  // sidecar's own id; `subject` is the UNTRUSTED name it stood for, capped and
  // control-stripped. Render with featureErrorText(), never by hand.
  featureError?: FeatureError;
  featureErrors?: FeatureError[];
  // projected-curve refresh entries from this rebuild (absent at steady state);
  // the store lands them via a derived, no-undo commit — see
  // DocumentStore.commitProjectionRefresh.
  projectionUpdates?: ProjectionUpdate[];
  /** by:"nearest" picks (and up-to targets) this CLEAN build bound unambiguously,
   *  each with the by:"match" fingerprint of what it bound. The store lands them
   *  through a derived, no-undo commit (DocumentStore.applySelectorUpgrades).
   *  `field` + `index` (lists only) locate the selector in feature `feature`;
   *  `point` is the pick the sidecar built from, so a selector the user has
   *  since re-picked is left alone. `body` is the body the fingerprint was taken
   *  from (up-to targets only). */
  selectorUpgrades?: (SelectorUpgrade | RegionPointRefresh | PlaneCacheRefresh)[];
}

/** A datum plane's cached `plane`, re-derived by the build: a plane on a body
 *  edge, or through points or lines, reads its cache as its side and its start,
 *  so the cache follows what the plane bound, the way a fingerprint refresh does. Written over `old` (the
 *  cache as built) only, no undo step. */
export interface PlaneCacheRefresh {
  feature: string;
  field: "plane";
  kind: "plane";
  refresh: true;
  old: PlaneDef;
  to: PlaneDef;
}

/** The stored region point of an extrude, a revolve or a sweep that the build replaced: the area was named
 *  by its sketch entities alone (one cell), so the point was only a stale
 *  tie-break, and `to` is that cell's interior now. Written over `old` (the point
 *  as built) only, no undo step, so the regionRebound note shows on at most one
 *  build (the reply that offers this leaves it out). */
export interface RegionPointRefresh {
  feature: string;
  field: "regions" | "region";
  /** `regions` only */
  index?: number;
  kind: "region";
  refresh: true;
  old: [number, number, number];
  to: [number, number, number];
}

export interface SelectorUpgrade {
  feature: string;
  field: "face" | "faces" | "edges" | "upTo" | "pathEdges" | "hinge" | "normalTo" | "throughPoints" | "throughLines";
  /** a selector nested inside `field` (a plane's `hinge.edge`, `normalTo.edge`):
   *  the keys from the feature down to it, `field` first; a number is a place in
   *  a list (`throughPoints`, 0, `edge`) */
  path?: (string | number)[];
  index?: number;
  /** the pick the sidecar built from (a nearest upgrade only) */
  point?: [number, number, number];
  kind: "face" | "edge";
  fp: FaceFingerprint | EdgeFingerprint;
  body?: string;
  /** a REFRESH: the selector is already by:"match", resolved marginally to one
   *  clear winner; `fp` is what it bound and `old` the fingerprint it was built
   *  from (a selector since changed is left alone). */
  refresh?: boolean;
  old?: FaceFingerprint | EdgeFingerprint;
}

export type RebuildReply =
  | { ok: true; result: RebuildResult }
  | { ok: false; error: FeatureError };

/** One row of "Update import from source"'s comparison (sidecar
 *  import_update.py): what the import and each feature after it left behind,
 *  built as it is (`before`) and with the updated import (`after`). */
export interface ImportCompareState {
  bodies: number;
  faces: number;
  volume: number;
  // WHERE the model sits after the feature, in mm: the box of every body
  // [minX, minY, minZ, maxX, maxY, maxZ] and the centre of mass of its solids.
  // null when there is nothing to place (no body; no volume). An update that
  // only moves the parts changes nothing else in this state. Absent from a
  // sidecar older than 2027-01, which compared counts and volume alone.
  box?: [number, number, number, number, number, number] | null;
  centre?: [number, number, number] | null;
  // faces whose last modifier is this feature (the build's face ownership)
  owned: number;
  error: { message: string; code?: string } | null;
  // low-confidence reference resolutions this feature logged
  shaky: number;
}
export interface ImportCompareRow {
  id: string;
  type: string;
  before: ImportCompareState;
  after: ImportCompareState;
  verdict: "same" | "changed" | "broken" | "fixed";
}

export type ExportFormat = "step" | "stl" | "3mf" | "glb";

// Import: the format the user picks, and the sidecar's reply for an `import` op —
// the content hash of the stored geometry plus a little metadata for the new
// `import` feature.
export type ImportFormat = "stl" | "3mf" | "step" | "obj" | "brep" | "glb";
export type ImportReply =
  | { ok: true; geom: string; name: string; solid: boolean; faces: number; color?: string;
      // present only for a STEP that carried a real assembly tree; see the
      // `import` feature above for what they mean
      nodes?: { name: string; parent: number | null; color?: string }[];
      parts?: { node: number; faces: number }[];
      // Surface fitting on a mesh import (GH #49), all optional: a STEP import
      // and any sidecar that predates the fitter send NONE of them, which reads
      // as "nothing to say" rather than as zero. Reported to the user by
      // describeSurfaceFit() in src/io/files.ts; nothing is persisted in the
      // document, since a re-import (or Clean Up) recomputes it.
      //
      // `fitted` counts the faces of the imported bodies that are now real
      // analytic curved surfaces (cylinders in v1), `faceted` the faces that are
      // still raw tessellation — the ones press/pull and offsetFace refuse on.
      // They are counts of the SAME body, so fitted + faceted <= faces (the rest
      // are true planes).
      fitted?: number;
      faceted?: number;
      // Why fitting did not run, or ran and was thrown away. The sidecar today
      // sends exactly ONE of these, "checks" (the fitted body failed its
      // geometry gates, so the faceted import was kept): a fitter that simply
      // found nothing curved returns the body unchanged and stays SILENT,
      // because "there was nothing to recognise here" is not news. "dense" (too
      // many faces to analyse) and "coarse" (tessellation too coarse to tell a
      // curve from a corner) are the plan's other two reasons, kept as forward
      // compatibility for a newer sidecar; nothing emits them yet, so do not
      // write code that branches on them arriving. Absent when fitting ran
      // normally.
      fitSkipped?: string;
      // Present when the import DEGRADED to read-only reference geometry rather
      // than arriving as an editable body. Absent on every import that stayed
      // editable, so its presence is the signal and `why` only says which gate
      // decided it. The sidecar sends a structured reason, never a sentence:
      // the wording lives in locales/en.json under file.import.reference so it
      // can be localised like everything else the user reads.
      //
      // `why` is one of "tooManyFacetDirections" (the mesh had nothing
      // recognisable in it), "tooManyFaces" (one body is past the editable
      // ceiling; `bodyIndex`/`bodyCount` name which, and are absent for a
      // single-body file), "tooManyTotalFaces" (the whole-file viewport
      // backstop) or "notWatertight" (a dirty mesh that WAS rebuilt from its
      // planes, successfully and fast, and still did not close into a solid —
      // the only reason here that is not about passing a limit, and the only
      // one that carries no counts). An unknown `why` from a newer sidecar must
      // degrade to silence, not to a thrown error — see describeReferenceImport().
      // A mesh past the B-rep triangle cap, imported as a read-only scan with no
      // B-rep at all (why: "tooManyTriangles"). Stored on the feature as
      // `meshOnly` so the rebuild reads the blob as a mesh, never as BREP.
      meshOnly?: true;
      triangles?: number;
      // copied onto the import feature; see `keepCavities` there
      keepCavities?: true;
      // copied onto the import feature; see `noUnify` there
      noUnify?: true;
      // The import gate's record of a MESH import (sidecar import_gate.py, M2):
      // which rung shipped ("R2" fit/plain/unified/replane, "R3" raw, "R4" the
      // reference scan), what it measured, and every refused attempt. Import
      // time only, never persisted. describeImportCheck() in src/io/files.ts
      // reads `flipped` and `recognise`.
      importCheck?: ImportCheck;
      // How far off the mesh the refused fit was, in mm, when a distance check
      // turned the fit down and the flat faces shipped instead (fitSkipped
      // "offMesh"). Absent otherwise.
      fitOffMm?: number;
      // Provenance, copied onto the feature (see the `import` feature above).
      // `sourceNotEmbedded`: the file is past the embed cap, so only its hash
      // and path are kept. `cached`: this reply came from the result cache.
      // `from` / `sourceChanged`: a reimport's source, and whether the file at
      // the path no longer holds the bytes the import recorded.
      sourceHash?: string;
      importerVersion?: number;
      sourceEmbedded?: true;
      sourceNotEmbedded?: { bytes: number; limit: number };
      cached?: true;
      from?: "embedded" | "path";
      sourceChanged?: true;
      reference?: {
        why: string;
        triangles?: number;
        faces?: number;
        limit?: number;
        bodies?: number;
        bodyIndex?: number;
        bodyCount?: number;
        directions?: number;
        // why "failedCheck": the check that refused the last attempt
        item?: string | null;
        code?: string | null;
        dVertMax?: number;
      } }
  // `cancelled` = the user stopped it. Distinct from a failure so the UI can
  // dismiss quietly instead of showing an error the user already knows about.
  | { ok: false; cancelled?: boolean; message: string };

/** One mesh import's gate record (`importCheck` on the import reply). */
export interface ImportCheck {
  rung: string;
  step?: string;
  bV?: number | null;
  D?: number | null;
  gateSecondsTotal?: number;
  // closed shells of the mesh that were inside out and were turned outward
  flipped?: number;
  // false only on the crash retry (no surface recognition, no face merge)
  recognise?: boolean;
  // through-cuts the profile pass rebuilt as exact outlines, and their arcs
  profiles?: number;
  profileArcs?: number;
  item?: string | null;
  code?: string | null;
  metrics?: Record<string, unknown>;
  attempts?: { rung: string; step: string; pass: boolean; item?: string | null; code?: string | null;
               dVertMax?: number | null; seconds?: number | null }[];
  bodies?: { bV?: number; codes?: string[] }[];
}

/** What the sidecar's `insertDocument` sends back (Insert > Part from File):
 *  the same embeddable payload an assembly import produces, one part per
 *  visible body of the other document, so it lands as an ordinary `import`
 *  feature. `bodies` (the other document's body id behind each part, in part
 *  order) and `pieceOf` (its split lineage) are for naming the parts the way
 *  that document did and are never persisted. `failed` counts features of the
 *  other document that did not build; `appearanceLost` counts bodies whose
 *  texture or text colour does not come across. Both absent when zero. */
export type InsertReply =
  | { ok: true; geom: string; name: string; solid: boolean; faces: number;
      nodes: { name: string; parent: number | null; color?: string }[];
      parts: { node: number; faces: number; intact?: boolean }[];
      bodies: string[];
      pieceOf: Record<string, [string, number]>;
      failed?: number;
      appearanceLost?: number }
  | { ok: false; cancelled?: boolean; message: string; code?: GeomErrorCode };
