// The single inventory of parameter-drivable numeric fields: which fields on a
// feature (and on the solver-rigid sketch entities) hold a `Num`, what kind of
// quantity each is, and how the inspector labels it. Consumed by the inspector
// (field editors), the load migration (bare-name → model-param conversion), and
// the parameters engine (target read/write + unit coercion).

import type { CadDocument, Feature, ParamTarget, ParamUnit, SketchEntity, SketchPattern } from "../types";
import { isDimConstraint } from "../sketch/id";
import { rebindPolygonSides } from "../sketch/entityDims";
import { resolveRealEntities } from "../sketch/resolve";
import { isLegacySplit } from "../features/splitState";
import { applyPointCarry, polygonSidesCarry } from "./pointCarry";
import { t } from "../i18n";

/** What kind of quantity a numeric field holds — drives display-unit conversion
 *  (lengths mm↔display), suffixes (° / mm), and parameter unit coercion.
 *  Defined here (document layer); ui/units.ts re-exports it for its consumers. */
export type FieldKind = "length" | "angle" | "count";

/** [field, label, kind] — plus an optional `applies` predicate for a row that
 *  only exists in some shapes of the feature. The inspector skips a row whose
 *  predicate says no; every other consumer (migration, the params engine) reads
 *  the first three slots and is unaffected. */
export type NumFieldRow = [string, string, FieldKind] | [string, string, FieldKind, (f: Feature) => boolean];

/** The depth a fresh extrude starts at, in mm — and the depth a feature falls
 *  back to when its up-to target is cleared (an up-to extrude never read
 *  `distance`, so it can legitimately be 0, and the sidecar refuses a blind
 *  extrude of 0). It lives here, in the document layer, so the extrude tool and
 *  the store can share ONE number: the store cannot import the tool without
 *  pulling the whole viewport stack into the document layer. */
export const DEFAULT_EXTRUDE_DISTANCE = 10;

/** A press/pull or an extrude only honours `upToOffset` when it HAS an up-to
 *  target — without one the sidecar extrudes the plain distance and the offset is
 *  ignored, so the row was an input that swallowed the number and changed nothing
 *  (field report, bug #88). The wire refuses that combination too; this keeps the
 *  user from typing into it in the first place.
 *
 *  Exported because the inspector also decides from it whether to offer the
 *  "Up to" row and its clear button (GH #41). */
export function hasUpToTarget(f: Feature): boolean {
  if (f.type === "extrude") return f.upTo !== undefined || f.upToPlane !== undefined || f.upToRef !== undefined;
  return f.type === "press-pull" && (f.upTo !== undefined || f.upToPlane !== undefined);
}

/** A taper is only swept when the extrude goes a DISTANCE. With an up-to target
 *  the end face IS the target plane, so the sidecar does not apply one — and an
 *  input that swallows a number and changes nothing is the defect this file's
 *  `applies` predicate exists to prevent. */
function isBlindExtrude(f: Feature): boolean {
  return f.type === "extrude" && !hasUpToTarget(f);
}

/** A Plane at Angle: a datum plane turned about a line (`hinge`). Its angle
 *  only exists on that kind of plane; the inspector also draws its Flip
 *  direction toggle from this. */
export function isAnglePlane(f: Feature): boolean {
  return f.type === "datumPlane" && f.hinge !== undefined;
}

/** A Plane Normal to Edge: a datum plane square to a curve (`normalTo`), at
 *  Position along (0 the start, 1 the end) of it. */
export function isNormalPlane(f: Feature): boolean {
  return f.type === "datumPlane" && f.normalTo !== undefined;
}

/** Why `value` cannot go into `target`, or null when it can: only Position
 *  along has a range, 0 (the start) to 1 (the end). The sidecar refuses
 *  anything else on every build, but a row that takes 1.5 and then turns the
 *  plane red is the wrong place to learn it, so the Inspector asks this first,
 *  for a typed number and for a formula's value alike. */
export function fieldRangeError(doc: CadDocument, target: ParamTarget, value: number): string | null {
  if (target.kind !== "feature" || target.field !== "along") return null;
  const f = doc.features.find((x) => x.id === target.feature);
  if (!f || !isNormalPlane(f)) return null;
  return value >= 0 && value <= 1 ? null : t("inspector.field.alongRange");
}

/** Why writing `value` into `target` must be skipped, or null to go ahead: an
 *  offset of 0 on a split saved before the Split Body panel. Such a split has
 *  no `offset` key, and the key's absence is what makes the sidecar rebuild it
 *  the old way (splitState.isLegacySplit). Written, `offset: 0` moves the cut
 *  nowhere and still re-orders its pieces, so every later feature that names a
 *  body by id acts on another piece. The Split Body panel refuses the same
 *  no-op edit (editedSplit). Every route that writes a field asks this: the
 *  Inspector, the store's setters and an agent's feature.set. */
export function refusesWrite(doc: CadDocument, target: ParamTarget, value: number): string | null {
  if (target.kind !== "feature" || target.field !== "offset" || value !== 0) return null;
  const f = doc.features.find((x) => x.id === target.feature);
  return f?.type === "split" && isLegacySplit(f) ? t("inspector.field.oldSplitZero") : null;
}

/** A sweep whose path is a helix around a circle (`helixCircle`). Its pitch and
 *  turns only exist on that kind of sweep; the inspector also draws its
 *  Left-hand and Flip toggles from this. */
export function isHelixSweep(f: Feature): boolean {
  return f.type === "sweep" && f.helixCircle !== undefined;
}

/** Where a primitive's centre sits, after its size rows. */
const PRIMITIVE_CENTRE: NumFieldRow[] = [
  ["x", t("inspector.field.centreX"), "length"],
  ["y", t("inspector.field.centreY"), "length"],
  ["z", t("inspector.field.centreZ"), "length"],
];

/** A new primitive rests on the grid (`onGrid`): its centre Z follows its
 *  size, half its height (a sphere's radius), so resizing it keeps its base
 *  at z=0. Run on every document edit (store.applyDerived), after the
 *  parameter recompute, so a size a parameter drives is followed too. */
export function restOnGrid(doc: CadDocument): void {
  doc.features.forEach((f, i) => {
    if ((f.type !== "box" && f.type !== "cylinder" && f.type !== "sphere") || !f.onGrid) return;
    const size = f.type === "sphere" ? f.radius : f.height;
    if (typeof size !== "number") return;
    const z = f.type === "sphere" ? size : size / 2;
    if (f.z !== z) doc.features[i] = { ...f, z };
  });
}

/** Typing Centre Z, a number or a binding, places the primitive there for
 *  good: its base stops following its size. */
export function releaseFromGrid(doc: CadDocument, target: ParamTarget): void {
  if (target.kind !== "feature" || target.field !== "z") return;
  const i = doc.features.findIndex((f) => f.id === target.feature);
  const f = doc.features[i];
  if (!f || !("onGrid" in f)) return;
  const next = { ...f };
  delete next.onGrid;
  doc.features[i] = next;
}

/** [field, label, kind] rows per feature type. */
export const FEATURE_NUM_FIELDS: Partial<Record<Feature["type"], NumFieldRow[]>> = {
  // "Start offset" lifts the profile off its sketch plane before the sweep;
  // "Target offset" is measured along the EXTRUDE direction and only means
  // anything with an up-to target (see hasUpToTarget). Distance stays offered
  // even with a target set — the sidecar ignores it there, but clearing the
  // target has to restore a depth rather than drop the user at 0.
  extrude: [
    ["distance", t("inspector.field.distance"), "length"],
    ["startOffset", t("inspector.field.startOffset"), "length"],
    ["taper", t("inspector.field.taper"), "angle", isBlindExtrude],
    ["upToOffset", t("inspector.field.targetOffset"), "length", hasUpToTarget],
  ],
  fillet: [["radius", t("inspector.field.radius"), "length"]],
  chamfer: [["distance", t("inspector.field.length"), "length"]],
  // "Target offset" is measured along the EXTRUDE direction, not the target's
  // normal: positive pushes past the up-to target, negative stops short.
  "press-pull": [["distance", t("inspector.field.distance"), "length"], ["upToOffset", t("inspector.field.targetOffset"), "length", hasUpToTarget]],
  revolve: [["angle", t("inspector.field.angle"), "angle"]],
  // Turns is a real number, not an integer: 10.5 turns is a valid thread.
  sweep: [["pitch", t("inspector.field.pitch"), "length", isHelixSweep], ["turns", t("inspector.field.turns"), "count", isHelixSweep]],
  // Angle and Position along only exist on a plane at an angle (`hinge`) and a
  // plane normal to an edge (`normalTo`).
  datumPlane: [
    ["offset", t("inspector.field.offset"), "length"],
    ["angle", t("inspector.field.angle"), "angle", isAnglePlane],
    ["along", t("inspector.field.along"), "count", isNormalPlane],
  ],
  // A split's offset moves the cut along its plane's normal, the same number
  // the Split Body panel's Offset field and arrow set. Listed here so a split
  // is editable in the inspector too, and so a parameter can drive it.
  split: [["offset", t("inspector.field.offset"), "length"]],
  box: [["length", t("inspector.field.length"), "length"], ["width", t("inspector.field.width"), "length"], ["height", t("inspector.field.height"), "length"], ...PRIMITIVE_CENTRE],
  cylinder: [["radius", t("inspector.field.radius"), "length"], ["height", t("inspector.field.height"), "length"], ...PRIMITIVE_CENTRE],
  sphere: [["radius", t("inspector.field.radius"), "length"], ...PRIMITIVE_CENTRE],
  shell: [["thickness", t("inspector.field.thickness"), "length"]],
  offsetFace: [["distance", t("inspector.field.distance"), "length"]],
  thicken: [["thickness", t("inspector.field.thickness"), "length"]],
  draft: [["angle", t("inspector.field.angle"), "angle"]],
  patternRect: [["countX", t("inspector.field.countX"), "count"], ["countY", t("inspector.field.countY"), "count"], ["spacingX", t("inspector.field.spacingX"), "length"], ["spacingY", t("inspector.field.spacingY"), "length"]],
  patternCircular: [["count", t("inspector.field.count"), "count"], ["angle", t("inspector.field.angle"), "angle"]],
  simplifyMesh: [["tolerance", t("inspector.field.angleTol"), "angle"]],
  cleanUp: [["tolerance", t("inspector.field.tolerance"), "length"]],
  scale: [["factor", t("inspector.field.factor"), "count"]],
  move: [["dx", t("inspector.field.moveX"), "length"], ["dy", t("inspector.field.moveY"), "length"], ["dz", t("inspector.field.moveZ"), "length"], ["rx", t("inspector.field.rotateX"), "angle"], ["ry", t("inspector.field.rotateY"), "angle"], ["rz", t("inspector.field.rotateZ"), "angle"]],
  texture: [["depth", t("inspector.field.depth"), "length"], ["scale", t("inspector.field.scale"), "length"], ["angle", t("inspector.field.angle"), "angle"], ["offset", t("inspector.field.offset"), "length"], ["sharpness", t("inspector.field.sharpness"), "count"], ["boundaryInset", t("inspector.field.edgeBlend"), "length"], ["seed", t("inspector.field.seed"), "count"]],
  textOnFace: [["height", t("inspector.field.textSize"), "length"], ["depth", t("inspector.field.depth"), "length"], ["bevel", t("inspector.field.bevel"), "length"], ["angle", t("inspector.field.angle"), "angle"], ["boxWidth", t("inspector.field.boxWidth"), "length"], ["u", t("inspector.field.across"), "length"], ["v", t("inspector.field.up"), "length"]],
};

/** Numeric fields on the parametric shapes, which a parameter may own
 *  directly. Solved geometry (lines, circles, rectangles…) is parameter-driven
 *  through a dimension constraint instead — the solver overwrites raw
 *  coordinates every pump. A polygon or slot is solver geometry too once a
 *  constraint names it, and then the solver holds still whichever of these a
 *  parameter owns (boundShapeFields, sketchSolve.BoundFields). */
export const RIGID_ENTITY_NUM_FIELDS: Partial<Record<SketchEntity["type"], [string, FieldKind][]>> = {
  polygon: [["x", "length"], ["y", "length"], ["radius", "length"], ["sides", "count"], ["angle", "angle"]],
  slot: [["x1", "length"], ["y1", "length"], ["x2", "length"], ["y2", "length"], ["width", "length"]],
  text: [["x", "length"], ["y", "length"], ["height", "length"], ["angle", "angle"], ["positionOnPath", "count"], ["boxWidth", "length"]],
};

/** Canonical unit of a field kind (lengths mm, angles degrees, counts raw). */
export function kindUnit(kind: FieldKind): ParamUnit {
  return kind === "length" ? "mm" : kind === "angle" ? "deg" : "count";
}

/** The field kind a parameter of `unit` is typed and shown as: the inverse of
 *  kindUnit. A parameter with no unit is a length (the engine's default). */
export function unitKind(unit: ParamUnit | undefined): FieldKind {
  return unit === "deg" ? "angle" : unit === "count" ? "count" : "length";
}

/** Numeric fields on sketch patterns. */
export const PATTERN_NUM_FIELDS: Record<SketchPattern["type"], [string, FieldKind][]> = {
  patternRect: [["countX", "count"], ["countY", "count"], ["spacingX", "length"], ["spacingY", "length"]],
  patternCircular: [["cx", "length"], ["cy", "length"], ["count", "count"], ["angle", "angle"]],
  patternPath: [["count", "count"], ["spacing", "length"]],
  hexHoles: [["cx", "length"], ["cy", "length"], ["diameter", "length"], ["spacing", "length"], ["rings", "count"]],
  honeycomb: [["cx", "length"], ["cy", "length"], ["diameter", "length"], ["spacing", "length"], ["rings", "count"]],
  boltCircle: [["cx", "length"], ["cy", "length"], ["bcd", "length"], ["count", "count"], ["diameter", "length"]],
  gridHoles: [["cx", "length"], ["cy", "length"], ["diameter", "length"], ["countX", "count"], ["countY", "count"], ["spacingX", "length"], ["spacingY", "length"]],
};

/** Integer-only fields (a subset of the "count" kind — which also holds real-
 *  valued unitless fields like texture sharpness or a scale factor) and their
 *  minimum legal value. A parameter write coerces through this. */
export const INT_FIELDS: Record<string, number> = {
  sides: 3,
  count: 1,
  countX: 1,
  countY: 1,
  rings: 1,
  seed: -Infinity,
};

/** String-typed Feature/SketchEntity fields that can NEVER hold a bare
 *  parameter name — the skip-set for the legacy bare-name scans in the params
 *  engine. Keep in sync when a new string field lands on either union. */
export const NON_NUM_STRING_FIELDS = new Set([
  "id", "type", "name", "operation", "font", "style", "align", "text", "pathRef",
  "plane", "sketch", "axis", "profile", "path", "direction", "body", "imagePath", "solid",
  "bevelStyle", "upToPlane", "helixCircle",
]);

/** A parameter target resolved to the live object holding the number. */
export interface ResolvedTarget {
  holder: Record<string, unknown>;
  field: string;
  kind: FieldKind;
  /** id of the sketch feature this value lives in (undefined for feature fields
   *  outside sketches) — the re-solve cascade keys off it. */
  sketch?: string;
}

/** Fields the document does not HAVE when their row's `applies` predicate is
 *  false, as opposed to merely hiding. The distinction is the sidecar's: it
 *  REFUSES an `upToOffset` with no target to offset from, while it silently
 *  ignores a `taper` under one — so only the first is a dangling binding when
 *  its predicate turns false. `resolveTarget` is what params.recompute uses to
 *  decide whether to garbage-collect a parameter, so widening this set deletes
 *  user-authored bindings. */
const ILLEGAL_WHEN_INAPPLICABLE = new Set<string>(["upToOffset"]);

/** Find the object+field a ParamTarget points at, or null if it no longer
 *  exists (deleted feature/entity/constraint — the caller decides what a
 *  dangling binding means). */
export function resolveTarget(doc: CadDocument, target: ParamTarget): ResolvedTarget | null {
  const sketchOf = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    return f && f.type === "sketch" ? f : null;
  };
  switch (target.kind) {
    case "feature": {
      const f = doc.features.find((x) => x.id === target.feature);
      const row = f && FEATURE_NUM_FIELDS[f.type]?.find(([field]) => field === target.field);
      if (!f || !row) return null;
      // A row whose value is ILLEGAL without its predicate is not a field the
      // document has — matching on the name alone let a parameter bound to
      // `upToOffset` keep resolving after the up-to target was cleared, and the
      // recompute inside every mutate then wrote the orphan offset straight
      // back onto the feature (which the sidecar refuses to build).
      //
      // Scoped to those fields rather than to every row with a predicate. An
      // `applies` predicate is a RENDER gate — most of them mean "hidden right
      // now", not "gone". `taper` carries one, and treating it as an existence
      // test made params.recompute read a taper binding as dangling the moment
      // the extrude gained a target: it deleted the user's parameter silently,
      // clearing the target again did not bring it back, and a parameter that
      // something else referenced was stamped "its dimension or feature no
      // longer exists" about a feature sitting in the timeline. A taper under
      // an up-to target is merely IGNORED by the sidecar, never refused, so the
      // binding is free to keep resolving.
      if (ILLEGAL_WHEN_INAPPLICABLE.has(target.field)) {
        const applies = row[3];
        if (applies && !applies(f)) return null;
      }
      return { holder: f as unknown as Record<string, unknown>, field: target.field, kind: row[2] };
    }
    case "constraint": {
      const f = sketchOf(target.sketch);
      const c = f?.constraints?.find((k) => isDimConstraint(k) && k.id === target.constraint);
      if (!c) return null;
      return {
        holder: c as unknown as Record<string, unknown>,
        field: "value",
        kind: c.type === "angle" ? "angle" : "length",
        sketch: target.sketch,
      };
    }
    case "entity": {
      const f = sketchOf(target.sketch);
      const e = f?.entities.find((x) => x.id === target.entity);
      const row = e && RIGID_ENTITY_NUM_FIELDS[e.type]?.find(([field]) => field === target.field);
      if (!e || !row) return null;
      return { holder: e as unknown as Record<string, unknown>, field: target.field, kind: row[1], sketch: target.sketch };
    }
    case "pattern": {
      const f = sketchOf(target.sketch);
      const p = f?.patterns?.find((x) => x.id === target.pattern);
      const row = p && PATTERN_NUM_FIELDS[p.type]?.find(([field]) => field === target.field);
      if (!p || !row) return null;
      return { holder: p as unknown as Record<string, unknown>, field: target.field, kind: row[1], sketch: target.sketch };
    }
  }
}

/** Coerce an evaluated value for its destination field (integer fields round
 *  and clamp to their minimum). */
export function coerceForField(field: string, value: number): number {
  const min = INT_FIELDS[field];
  if (min === undefined) return value;
  return Math.max(min, Math.round(value));
}

/** The number a value becomes on dimension constraint `c`, from a parameter
 *  or typed. An offset SHOWS its magnitude and stores which side the copy sits
 *  on as the sign (types.ts), so the value gives the magnitude and the stored
 *  side is kept, whatever the value's own sign. Written as it came, an inward
 *  offset named or given a formula came back outward, and a formula that went
 *  below zero flipped the copy across. An angle follows the same rule: its
 *  sign is which side of l2 the line sits on, not something a user can read
 *  off "the included angle", so a typed or parameter-driven angle is also
 *  taken as a magnitude and keeps the constraint's existing sign (field
 *  report, a 30°-typed angle flipping an already-30° line). Every other
 *  dimension takes the value as it is. */
export function dimValueFromParam(c: { type: string; value: number }, v: number): number {
  if (c.type !== "offset" && c.type !== "angle") return v;
  return c.value < 0 ? -Math.abs(v) : Math.abs(v);
}

/** The other way: the number a parameter holds for dimension constraint `c`
 *  when one is made for it (a dimension being named): an offset's or angle's
 *  magnitude, any other dimension's value as it is, so naming moves nothing. */
export function paramValueOfDim(c: { type: string; value: number }): number {
  return c.type === "offset" || c.type === "angle" ? Math.abs(c.value) : c.value;
}

/** Write an evaluated parameter value into its target field. Returns the
 *  affected sketch id (for the re-solve cascade) or null when the target is
 *  gone or the value didn't change. Non-finite values are never written.
 *
 *  A value-changing write REPLACES the owning feature in `doc.features` with a
 *  shallow copy. The wire delta (geometry/client.ts) ships a feature only when
 *  its object reference differs from the one last sent, so a number poked into
 *  the existing object rebuilt against a document the encoder saw as
 *  unchanged: the sidecar kept the old value until a timeline scrub or Compute
 *  All forced a full send (field reports c2cac5f3, f39f6e08, ed1d4d98,
 *  8d09f11b). Every writer of a numeric field goes through here, the inspector
 *  and the parameter recompute alike, so this is the one place the contract
 *  has to hold. */
export function writeTarget(doc: CadDocument, target: ParamTarget, value: number): { sketch?: string } | null {
  if (!Number.isFinite(value)) return null;
  const rt = resolveTarget(doc, target);
  if (!rt) return null;
  const coerced = coerceForField(rt.field, value);
  const v = target.kind === "constraint" ? dimValueFromParam(rt.holder as { type: string; value: number }, coerced) : coerced;
  const was = rt.holder[rt.field];
  if (was === v) return null;
  rt.holder[rt.field] = v;
  if (target.kind === "entity" && rt.field === "sides") {
    rebindSketchSides(doc, target.sketch, target.entity, typeof was === "number" ? was : undefined, v);
  }
  const ownerId = target.kind === "feature" ? target.feature : target.sketch;
  const i = doc.features.findIndex((f) => f.id === ownerId);
  if (i >= 0) doc.features[i] = { ...doc.features[i] } as Feature;
  return rt.sketch !== undefined ? { sketch: rt.sketch } : {};
}

/** A polygon's new side count renumbers its sides and corners, so what a
 *  constraint names on it is re-aimed (entityDims.rebindPolygonSides), and so
 *  is an extrude, on any sketch, that starts from or runs up to one of them
 *  (pointCarry.polygonSidesCarry). Here, because every writer passes through
 *  writeTarget: the parameter recompute of a CLOSED sketch never reaches the
 *  sketch editor, and its headless solve would pull the geometry onto the
 *  wrong side. The open sketch re-aims its own session copy of the
 *  constraints (syncParamValues); the extrudes are only ever the document's. */
function rebindSketchSides(doc: CadDocument, sketchId: string, entityId: string, oldSides: number | undefined, sides: number) {
  const f = doc.features.find((x) => x.id === sketchId);
  if (f?.type !== "sketch") return;
  if (f.constraints?.length) rebindPolygonSides(resolveRealEntities(f, doc.parameters), f.constraints, entityId, oldSides);
  if (oldSides !== undefined) applyPointCarry(doc, sketchId, polygonSidesCarry(entityId, oldSides, sides));
}

/** `<entityId>:<field>` for every polygon or slot number in sketch `sketchId`
 *  a model parameter sets: what the headless solve of that sketch holds still
 *  (sketchSolve.BoundFields). The open sketch asks its own bindings instead,
 *  which also see a formula typed but not yet committed. */
export function boundShapeFields(doc: CadDocument, sketchId: string): Set<string> {
  const out = new Set<string>();
  for (const def of Object.values(doc.paramDefs ?? {})) {
    const tg = def.target;
    if (tg?.kind === "entity" && tg.sketch === sketchId) out.add(`${tg.entity}:${tg.field}`);
  }
  return out;
}
