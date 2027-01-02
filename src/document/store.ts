// Central document state: the CadDocument (parameters + features), undo/redo,
// JSON load/save, and a debounced rebuild pipeline. The store owns the geometry
// client so any mutation re-runs the tree; results + errors are pushed to
// listeners (viewport, timeline, tree).

import { sanitizeBodyAppearance, type BodyAppearance } from "../appearance/presets";
import { isDriven, TRIMMED_AWAY } from "../types";
import type { AgentProvenance, CadDocument, CanvasRef, DimField, Feature, ParamDef, ParamTarget, PlaneCacheRefresh, PlaneDef, PlaneSpec, ProjectionUpdate, RebuildReply, RebuildResult, RegionPointRefresh, Selector, SelectorUpgrade, SketchConstraint, SketchEntity, ViewCubeSide, ViewOverride } from "../types";
import { highestFeatureNumber, nextFeatureId } from "./featureIds";
import type { BuildStall, GeometryBackend, ImportPreview, ImportStall, ProjectionRequest, ProjectionResult, QueryResult } from "../geometry/client";
import { asSentence, featureErrorText } from "../geometry/featureErrorText";
import { migrateDocument, savedVersion } from "./migrate";
import { applyDrivingDimsDirect, dimBindingFor, planDimEdit, upsertDrivingDim, type DimBinding } from "../sketch/directDims";
import { rowConstraintAt, type SketchDimRow } from "../sketch/dimRows";
import { alignmentAsDistance, entityDims, listedDims, rebindPolygonSides } from "../sketch/entityDims";
import { followOffsets, followRefusal, type FollowRefusal } from "../sketch/modify";
import { alreadyRedMsg, dimConflictMsg, snapOffer, snapsInTheWay } from "../sketch/dimConflict";
import { isDimConstraint, newConstraintId } from "../sketch/id";
import { resolveRealEntities, toSketchEntity } from "../sketch/resolve";
import type { ResolvedEntity } from "../sketch/snap";
import * as params from "../params/engine";
import { renameRefs } from "../params/parse";
import type { FieldKind } from "./numFields";
import { sketchHealthMessage } from "../sketch/sketchHealth";

const SKETCH_HEALTH_MIN_GAP_MS = 150;
import { DEFAULT_EXTRUDE_DISTANCE, boundShapeFields, dimValueFromParam, fieldRangeError, hasUpToTarget, paramValueOfDim, refusesWrite, releaseFromGrid, restOnGrid, unitKind, writeTarget } from "./numFields";
import { p2lSideFlipped, paramStep, paramSteps, refreshStep, refreshSteps } from "./projectionWalk";
import { applyPointCarry, type PointCarry } from "./pointCarry";
import { sketchLabel } from "./sketchLabel";
import { areaSketchOf, isAreaFeature } from "./profileAreas";
import { copySketch, deleteKeepingSketches, moveSketchPlane, ownDatumOf, type SketchPlaneMove, type SketchTarget } from "./sketchPlaneEdits";
import { t } from "../i18n";
import { sanitizeCanvases, type CanvasPatch } from "./canvas";

/** Area references of the features built on a sketch's areas (extrudes,
 *  revolves and sweeps, profileAreas.ts), re-pointed by an edit
 *  inside it (SketchMode.carryRegionRefs): feature id, then index into its
 *  `regions`, then what that reference reads now. Travels with the sketch's
 *  commit (replaceFeature) and lands in the same mutate, so one undo takes
 *  back both. */
export type RegionCarry = Record<string, Record<string, CarriedRegionRef>>;
export interface CarriedRegionRef {
  entityIds: string[];
  holeEntityIds: string[][];
  point: [number, number, number];
}

/** Write `carry` into the extrudes, revolves and sweeps on sketch `sketchId`. A reference keeps the
 *  shape its feature already has: hole ids only where the feature records
 *  them (absent and `[]` read differently, see types.ts), and nothing for an
 *  index the feature does not have. */
export function applyRegionCarry(d: CadDocument, sketchId: string, carry: RegionCarry) {
  for (const [id, refs] of Object.entries(carry)) {
    const i = d.features.findIndex((f) => f.id === id);
    const f = d.features[i];
    if (!isAreaFeature(f) || areaSketchOf(f) !== sketchId || !f.regionEntities) continue;
    const next = {
      ...f,
      regionEntities: [...f.regionEntities],
      ...(f.regionHoleEntities ? { regionHoleEntities: [...f.regionHoleEntities] } : {}),
      ...(f.regions ? { regions: [...f.regions] } : {}),
    };
    for (const [k, ref] of Object.entries(refs)) {
      const n = Number(k);
      if (!Number.isInteger(n) || n < 0 || n >= next.regionEntities.length) continue;
      next.regionEntities[n] = [...ref.entityIds];
      if (next.regionHoleEntities) next.regionHoleEntities[n] = ref.holeEntityIds.map((g) => [...g]);
      if (next.regions && n < next.regions.length) next.regions[n] = [...ref.point];
    }
    d.features[i] = next as Feature;
  }
}

/** Stop every projection, in another sketch, of a curve a Trim cut in sketch
 *  `sketchId` (SketchMode.trimmedCurves) from following it: its source names
 *  no edge now (TRIMMED_AWAY), so the next build leaves it on its last shape,
 *  flagged stale, as when Trim gave every piece a new id. The curve kept its
 *  id, and a projection following the kept piece would move without a word. */
export function applyTrimmedProjections(d: CadDocument, sketchId: string, trimmed: readonly string[]) {
  const cut = (e: SketchEntity) =>
    e.type === "projected" && e.source.kind === "sketchCurve" && e.source.sketch === sketchId &&
    trimmed.includes(e.source.entity) && e.source.index !== TRIMMED_AWAY;
  d.features = d.features.map((f) => {
    if (f.type !== "sketch" || f.id === sketchId || !f.entities.some(cut)) return f;
    const entities = f.entities.map((e) =>
      cut(e) && e.type === "projected" ? { ...e, source: { ...e.source, index: TRIMMED_AWAY } } : e);
    return { ...f, entities };
  });
}

/** The shapes' own numbers a parameter can set, and the place a shape is at:
 *  what tells a rectangle or polygon a parameter edit changed. */
const SHAPE_FIELDS = ["x", "y", "width", "height", "radius", "sides", "angle"] as const;

/** A closed sketch after a parameter edit (`post`, `pre` before it), with
 *  what an Offset ties to each rectangle or polygon the edit changed taken
 *  along first (followOffsets), the way a number typed into the shape is: the
 *  solve cannot do it. A polygon's side count set from the parameter table
 *  left its copy a hexagon, turned and moved off the octagon, nothing amber;
 *  and a source shrunk past its inward copy has no answer, which the solve
 *  reported as "geometry left unchanged" over a source the parameter had
 *  already resized. `post` is written in place, only the shapes that moved
 *  re-serialized (the rest keep their parameter references). Returns why
 *  nothing could be taken along, with `post` as the parameter left it. */
function followParamEdit(
  pre: Extract<Feature, { type: "sketch" }>,
  preParams: CadDocument["parameters"],
  post: Extract<Feature, { type: "sketch" }>,
  parameters: CadDocument["parameters"],
): FollowRefusal | null {
  const was = new Map(resolveRealEntities(pre, preParams).map((e) => [e.id, e]));
  const resolved = resolveRealEntities(post, parameters);
  const changed = resolved.filter((e) => {
    const w = was.get(e.id);
    const field = (x: ResolvedEntity, f: string) => (x as unknown as Record<string, unknown>)[f];
    return (e.type === "rectangle" || e.type === "polygon") && w?.type === e.type && SHAPE_FIELDS.some((f) => field(e, f) !== field(w, f));
  });
  if (!changed.length) return null;
  let ents = resolved;
  const resided: { id: string; sides: number }[] = [];
  const moved = new Set<string>();
  for (const e of changed) {
    // one a parameter set AND an earlier one re-made: the earlier one decides
    if (moved.has(e.id)) continue;
    // the constraints as they were: a new side count has re-aimed the edited
    // polygon's sides in `post` already (writeTarget), but not its partner's
    const follow = followOffsets(ents, pre.constraints ?? [], e.id, was.get(e.id)!);
    if ("refused" in follow) return follow.refused;
    follow.entities.forEach((x, j) => { if (x !== ents[j]) moved.add(x.id); });
    ents = follow.entities;
    resided.push(...follow.resided);
  }
  if (!moved.size) return null;
  for (const r of resided) rebindPolygonSides(ents, post.constraints ?? [], r.id, r.sides);
  post.entities = post.entities.map((se, j) => (ents[j] !== resolved[j] ? toSketchEntity(ents[j]!) : se));
  return null;
}

/** An expression typed on a sketch dimension while the sketch was OPEN — the
 *  dim isn't in the document until the sketch commits, so the binding travels
 *  with the commit (addFeature/replaceFeature) and lands in the same mutate. */
export interface SketchBinding {
  target: ParamTarget;
  expr: string;
  kind: FieldKind;
  /** Fusion's on-the-fly `name=expr`: bind under this chosen name instead of dN. */
  name?: string;
  /** References in `expr` to re-point once every binding is in: each `name`
   *  becomes the parameter bound to `target` (a copied dimension's relation
   *  to another copied one, whose dN is minted only here; see
   *  history.PendingBinding). */
  refs?: { name: string; target: ParamTarget }[];
}

export interface RebuildState {
  building: boolean;
  result: RebuildResult | null;
  errorFeatureId: string | null;
  errorMessage: string | null;
  // while building: the feature index the sidecar is currently executing
  // (-1 = tessellating), streamed ~1/s during long rebuilds; null otherwise
  progress: number | null;
  /** During the meshing (payload) phase: bodies meshed so far and the total.
   *  Both null outside it. The feature index is -1 for that whole phase, so
   *  without these the chip has nothing to show a fraction from. */
  meshed: number | null;
  meshTotal: number | null;
  /** One step has gone past the sidecar's stall limit (180 s) without
   *  progress, and the sidecar is waiting for the user instead of restarting
   *  the engine: how long, and which step. null otherwise, and cleared the
   *  moment the build moves on or ends. */
  stalled: BuildStall | null;
  /** During a CHUNKED reply: bodies handed to the viewport so far, and the
   *  reply's total. Both null outside a stream.
   *
   *  `result` is still the PREVIOUS committed model while these are non-null.
   *  That is the whole safety property of progressive display: the partial
   *  geometry reaches the viewport on onBuildChunk and NOWHERE else, so no
   *  exporter, feature tree, or persisted document can ever observe a partial
   *  body list. */
  streamed: number | null;
  streamTotal: number | null;
  /** The last round-trip ended because the user pressed Cancel. Nothing
   *  failed and nothing new was built: `result` and the error fields are still
   *  those of the last build that finished, so a stop the user asked for is not
   *  painted as a fault. */
  cancelled: boolean;
  /** The document generation (DocumentStore.generation) the last round-trip
   *  was SENT, so a caller can tell the build that includes its edit from one
   *  that was already under way when it made it (awaitSettled). */
  generation: number;
}

/** Who made an undo step: the user, or an agent by its MCP client name. */
export type Actor = "user" | `agent:${string}`;
/** What an undo step says about itself. `label` is null for the user's own
 *  edits, which have never been named. */
export interface UndoMeta {
  label: string | null;
  actor: Actor;
}
const USER_STEP: UndoMeta = { label: null, actor: "user" };

/** One undo (or redo) entry: the document as it was before the step, and the
 *  step's own description. An entry's identity is how a caller names the step
 *  it made (transact's `step`, undoAndForget). */
export interface UndoStep {
  readonly doc: CadDocument;
  readonly meta: UndoMeta;
  /** The timeline that goes with `doc`: undo and redo put it back with the
   *  document. It is not part of the document (the store keeps it beside it),
   *  and a step that deletes or adds a feature moves the marker and drops the
   *  feature's suppression, so swapping only `doc` brought a deleted
   *  suppressed feature back unsuppressed and left the marker one off. */
  readonly timeline: TimelineState;
}

/** The rollback marker (`rollback`, the number of features built, null = all)
 *  and the ids of the suppressed features. */
interface TimelineState {
  rollback: number | null;
  suppressed: Set<string>;
}

/** How a transaction ended. Nothing is written unless `committed`:
 *  - `blocked`: a sketch the edit drives could not satisfy it (the parameter
 *    cascade's refusal, already said to the user as a warning);
 *  - `staleGeneration`: the document is not the generation the caller read;
 *  - `documentMoved`: an agent's draft was being worked out while the document
 *    changed under it, and landing it would undo that change. */
export type TransactResult =
  | { committed: true; generation: number; step: UndoStep; notes?: string[] }
  | {
      committed: false;
      reason: "blocked" | "staleGeneration" | "documentMoved";
      generation: number;
      /** What the cascade had to say (why a sketch refused). For the user's
       *  own edit it is said in a warning toast; an agent's is handed back
       *  here instead, since the user did not make that edit. */
      notes?: string[];
    };

/** One installment of a chunked reply on its way to the VIEWPORT.
 *
 *  The only legitimate subscriber is the viewport bridge in main.ts. Anything
 *  that reads document truth — export, the browser tree, a feature that bakes
 *  body ids into the document — must use onBuild, which never sees a partial. */
export interface BuildChunk {
  epoch: number;
  phase: "begin" | "bodies";
  /** the IN-PROGRESS result: only the bodies delivered so far hold real data */
  result: RebuildResult;
  manifest: NonNullable<RebuildResult["bodies"]>;
  bodies: NonNullable<RebuildResult["bodies"]>;
  edgesByBody: Map<string, RebuildResult["edges"]>;
  triRange: { triStart: number; triEnd: number };
  bbox: RebuildResult["bbox"];
  done: number;
  total: number;
}

/** A long non-rebuild operation the user can watch and stop (today: import).
 *  Deliberately NOT folded into RebuildState — an import is not a rebuild, and
 *  everything keyed on `building` (the timeline chip, the rebuild scheduler)
 *  would misread it. `id` is the sidecar request id, so a cancel targets THIS
 *  op rather than whatever ran most recently. */
export interface BusyState {
  active: boolean;
  label: string;
  id: string | null;
  /** 0-100 phase progress, or null when the backend reports none. Coarse by
   *  necessity: OCCT gives no sub-operation progress, so this advances a few
   *  times and creeps on elapsed time in between. */
  pct: number | null;
  /** An import is past its stall budget and the sidecar is asking "wait, or
   *  Stop?" instead of stopping it. null, or absent, otherwise; cleared the
   *  moment a frame for THAT import comes without it (it moved on, or the user
   *  pressed Wait) and when that import ends. It belongs to the import, not to
   *  the busy op: a rebuild or a second import the user starts meanwhile takes
   *  `label`/`id` over, but the question (and its `target`) stays the stalled
   *  import's, so it can be set while another op is the busy one. */
  stalled?: ImportStall | null;
}

type DocListener = (doc: CadDocument) => void;
type BuildListener = (state: RebuildState) => void;
type BusyListener = (state: BusyState) => void;
type MetaListener = () => void;

// structuredClone beats the old JSON.parse(JSON.stringify()) round-trip on the
// multi-MB imported-BREP docs this runs on (undo snapshot + cascade draft are
// the two hot callers). Safe swap: docs are pure JSON data, and no mutator
// writes an explicit `undefined` onto a doc object (exactOptionalPropertyTypes
// forbids it), so the `"hiddenBodies" in f` gates see identical shapes.
const clone = (d: CadDocument): CadDocument => structuredClone(d);

/** What a press/pull pushes and where to: change any of these and the "already
 *  level" note is about a new situation. */
const UP_TO_TARGET_KEYS = ["face", "body", "upTo", "upToPlane", "upToRef", "upToOffset"] as const;

/** Re-arm the "already level" note after a USER edit (DocumentStore.mutate,
 *  never a derived write: a selector upgrade rewrites `upTo` without changing
 *  what it means). `upToLevelSeen` keeps a level rebuild quiet; it was stamped
 *  for the target the user had then. A re-pick of the up-to face, a datum
 *  swap, a new offset, or a different pushed face that is level too moved
 *  nothing, and the note is the only thing that says so, so the stamp goes and
 *  the next level build says it once again. `upToLevelOk` stays: the feature
 *  was made fine, and a level target on an edit is amber, not red. */
export function rearmUpToLevelNote(before: CadDocument, after: CadDocument) {
  const was = new Map(before.features.map((f) => [f.id, f]));
  after.features.forEach((f, i) => {
    if (f.type !== "press-pull" || !f.upToLevelSeen) return;
    const old = was.get(f.id) as Record<string, unknown> | undefined;
    const cur = f as unknown as Record<string, unknown>;
    if (old && UP_TO_TARGET_KEYS.every((k) => JSON.stringify(old[k]) === JSON.stringify(cur[k]))) return;
    const next = { ...f };
    delete next.upToLevelSeen;
    // replace the object: the delta wire protocol diffs features by reference
    after.features[i] = next;
  });
}

/** Deep equality of two JSON values, key order ignored: a fingerprint the
 *  sidecar echoes back (`old` of a refresh) may come with its keys in another
 *  order than the saved one (a document written by another client). */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => sameValue(v, bb[i]));
  }
  const ka = Object.keys(a as object), kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k)
    && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

export const EMPTY_DOCUMENT: CadDocument = { parameters: {}, features: [] };

/** What addCanvas hands back for withdrawCanvas: the undo snapshot the insert
 *  pushed, and whether the document was unsaved before it. */
export interface CanvasInsert {
  addedAt: UndoStep;
  wasDirty: boolean;
}

/** Feature types besides extrude whose join/cut participants are captured
 *  when they are made (`hiddenBodies`, see types.ts). */
const CAPTURES_HIDDEN: ReadonlySet<Feature["type"]> = new Set<Feature["type"]>(["revolve", "loft", "sweep", "thicken"]);

/** The features a sketch at a given timeline position may reference: everything
 *  up to the rollback marker, minus suppressed features — and, when EDITING an
 *  existing sketch, strictly before that sketch (a source created after it
 *  cannot exist yet when the sketch rebuilds). Pure so the Project tool's
 *  prefix-document rule is unit-testable; effectiveDoc() shares the base case. */
export function prefixFeatures(
  features: Feature[],
  rollbackIndex: number,
  suppressed: ReadonlySet<string>,
  beforeId: string | null = null,
): Feature[] {
  let out = features.slice(0, rollbackIndex);
  if (beforeId !== null) {
    const i = out.findIndex((f) => f.id === beforeId);
    if (i >= 0) out = out.slice(0, i);
  }
  return out.filter((f) => !suppressed.has(f.id));
}

// Default filament palette (≤4 slots for the Snapmaker U1 toolchanger). Editable;
// bodies/faces reference a slot index so it maps 1:1 to a physical toolhead.
const DEFAULT_PALETTE: { name: string; color: string }[] = [
  { name: "White", color: "#e8e8e8" },
  { name: "Black", color: "#202020" },
  { name: "Red", color: "#d23b30" },
  { name: "Blue", color: "#3050c8" },
];

/** The palette a saved document carries, or the default when it carries none
 *  (an untouched palette with no assignments is not written). Fresh copies. */
export function savedPalette(parsed: CadDocument): { name: string; color: string; material?: string }[] {
  return Array.isArray(parsed.palette) && parsed.palette.length
    ? parsed.palette.map((s) => ({ ...s }))
    : DEFAULT_PALETTE.map((s) => ({ ...s }));
}

/** Migrate boolean features to captured-visibility semantics: an extrude
 *  without `hiddenBodies` is gated by the LIVE eye states on every rebuild
 *  (display retroactively rewriting geometry — the recurring red-features
 *  trap). Stamping "nothing hidden" locks in the all-visible behavior every
 *  saved document was verified against, and makes the file eye-proof.
 *
 *  Revolve, loft, sweep and thicken get the same stamp. They used to read the
 *  live eye states too, but nothing that decides when to rebuild knew, so an
 *  old cut removed material or not depending on cache history (field report
 *  05f53ee7). "Nothing hidden" is how each was made in every document that
 *  predates the field, and the sidecar reads an absent field the same way. */
function stampCapturedVisibility(features: Feature[]) {
  for (const f of features) {
    if ((f.type === "extrude" || CAPTURES_HIDDEN.has(f.type)) && !("hiddenBodies" in f)) {
      (f as { hiddenBodies?: string[] }).hiddenBodies = [];
    }
  }
}

/** Drop the agent provenance of every feature no longer in the document: ids
 *  are reused (DocumentStore.nextId), and a stale entry would credit the
 *  agent with the next feature the human makes under that id. */
function pruneProvenance(d: CadDocument) {
  if (!d.agentProvenance) return;
  const live = new Set(d.features.map((f) => f.id));
  for (const id of Object.keys(d.agentProvenance)) if (!live.has(id)) delete d.agentProvenance[id];
  if (!Object.keys(d.agentProvenance).length) delete d.agentProvenance;
}

/** A SAVED document exactly as the app builds it once it is opened: migrated,
 *  stamped as load() stamps it, cut at its rollback marker, its suppressed
 *  features dropped, carrying its parameters and its body visibility. That is
 *  load() followed by buildDocument(), without replacing the open document —
 *  Insert > Part from File builds another file this way. Body ids are
 *  positional, so building anything else would name a different body list than
 *  the one that file's renames and colours were made against.
 *
 *  Migrates `parsed` in place, as load() does. `warnings` are migrateDocument's
 *  (a file from a newer version is read best-effort). */
export function savedBuildDocument(parsed: CadDocument): { document: CadDocument; warnings: string[] } {
  const warnings = migrateDocument(parsed);
  const features = parsed.features ?? [];
  stampCapturedVisibility(features);
  const document: CadDocument = {
    parameters: parsed.parameters ?? {},
    features: prefixFeatures(features, parsed.rollback ?? features.length, new Set(parsed.suppressed ?? [])),
  };
  if (parsed.bodyVisibility && Object.keys(parsed.bodyVisibility).length) {
    document.bodyVisibility = { ...parsed.bodyVisibility };
  }
  return { document, warnings };
}

/** The name a body is shown by when it is not its built name, or undefined.
 *  The user's own rename wins. Failing that, a piece a split made of a body the
 *  user renamed is shown as "<that rename> (n)", derived afresh from the
 *  build's `pieceOf` lineage. Pure so the Browser and Insert > Part from File
 *  (which names parts from ANOTHER document's renames) cannot disagree; see
 *  DocumentStore.bodyName for why piece names are derived, never written. */
export function displayBodyName(
  id: string,
  own: (id: string) => string | undefined,
  pieceOf: (id: string) => [string, number] | undefined,
  depth = 0,
): string | undefined {
  const mine = own(id);
  if (mine !== undefined) return mine;
  const piece = depth < 8 ? pieceOf(id) : undefined;
  const base = piece ? displayBodyName(piece[0], own, pieceOf, depth + 1) : undefined;
  return piece && base ? t("feature.split.pieceName", { name: base, n: piece[1] }) : undefined;
}

/** Sketch `f`'s real entities by id, resolved once for every listed dimension
 *  asked about. One saved without an id is left out: there is nothing to bind
 *  it by (its resolved id is made up afresh on every resolve). */
function realEntitiesById(f: Extract<Feature, { type: "sketch" }>, parameters: CadDocument["parameters"]): Map<string, ResolvedEntity> {
  const saved = new Set(f.entities.map((x) => x.id));
  return new Map(resolveRealEntities(f, parameters).filter((e) => saved.has(e.id)).map((e) => [e.id, e]));
}

/** A persisted display-only override map (id -> value): sketch/body/plane
 *  visibility, body names, and body colors all hand-rolled the same shape —
 *  a private Map plus a toJSON/load round-trip keyed by one CadDocument field.
 *  This only extracts that storage + serialization boilerplate; each overlay's
 *  markDirty/emit rules differ (some emit a build, some emit nothing at all —
 *  see the store methods below), so those setters stay bespoke on top. */
class Overlay<T> {
  private map = new Map<string, T>();
  constructor(private readonly jsonKey: string) {}
  get(id: string): T | undefined {
    return this.map.get(id);
  }
  set(id: string, value: T) {
    this.map.set(id, value);
  }
  delete(id: string) {
    this.map.delete(id);
  }
  clear() {
    this.map.clear();
  }
  get size(): number {
    return this.map.size;
  }
  entries(): IterableIterator<[string, T]> {
    return this.map.entries();
  }
  /** append this overlay's toJSON branch onto `out`, iff non-empty. */
  writeJSON(out: Record<string, unknown>) {
    if (this.map.size) out[this.jsonKey] = Object.fromEntries(this.map);
  }
  /** rebuild the map from a parsed document's `[jsonKey]` field. */
  loadFrom(parsed: Record<string, unknown>, mapValue?: (v: unknown) => T) {
    const src = (parsed[this.jsonKey] as Record<string, unknown> | undefined) ?? {};
    this.map = new Map(Object.entries(src).map(([k, v]) => [k, mapValue ? mapValue(v) : (v as T)]));
  }
}

export class DocumentStore {
  private doc: CadDocument;
  private undoStack: UndoStep[] = [];
  private redoStack: UndoStep[] = [];
  /** Bumped on every document change (emitDoc). Optimistic concurrency for an
   *  agent ("is this still the document I read?") and the key awaitSettled
   *  waits on. Not a content hash: an undo back to an earlier document is a
   *  new generation, because the document moved under whoever read it. */
  private gen = 0;
  get generation(): number {
    return this.gen;
  }
  /** How many times New or Open has replaced the document. Work that waits (an
   *  agent's batch) compares it to tell an edit, which it may follow, from
   *  another document, which it must not touch. */
  private replaced = 0;
  get replacements(): number {
    return this.replaced;
  }
  private docListeners = new Set<DocListener>();
  private buildListeners = new Set<BuildListener>();
  private busyListeners = new Set<BusyListener>();
  private metaListeners = new Set<MetaListener>();
  private path: string | null = null; // current file path (null = unsaved)
  private isDirty = false; // unsaved changes since last save/open/new
  private rollback: number | null = null; // # of active features (null = all); timeline marker
  /** Ids of the features the model on screen accounts for: the document the
   *  last finished build was SENT, or, until one of this document finishes,
   *  the features it was opened or created with. A feature added since is not
   *  drawn yet (awaitsBuild). Field report 7e758483: an Extrude committed
   *  while the engine was still starting hid its sketch as consumed at once,
   *  and the body only came minutes later, so "everything disappeared". */
  private accounted = new Set<string>();
  private suppressed = new Set<string>(); // feature ids skipped on rebuild (suppress)
  private sketchVis = new Overlay<boolean>("sketchVisibility"); // explicit per-sketch show/hide overrides
  private bodyVis = new Overlay<boolean>("bodyVisibility"); // explicit per-body show/hide overrides (id → visible)
  private planeVis = new Overlay<boolean>("planeVisibility"); // explicit per-construction-plane show/hide overrides
  private bodyNames = new Overlay<string>("bodyNames"); // explicit per-body display-name overrides (id → name)
  private palette: { name: string; color: string; material?: string }[] = DEFAULT_PALETTE.map((s) => ({ ...s }));
  private bodyColors = new Overlay<number>("bodyColors"); // per-body palette-slot assignment (id → slot index)
  // static descriptor list driving toJSON/load below, in the exact on-disk key
  // order (palette piggybacks on bodyColors' condition, so isn't listed here).
  private readonly overlays: { overlay: Overlay<any>; mapValue?: (v: unknown) => any }[] = [
    { overlay: this.sketchVis },
    { overlay: this.bodyVis },
    { overlay: this.planeVis },
    { overlay: this.bodyNames },
    { overlay: this.bodyColors, mapValue: (v) => Number(v) },
  ];
  private preview: Feature | null = null; // un-committed feature shown live (fillet/chamfer drag); never recorded in undo
  private rebuildTimer: number | null = null;
  private rebuilding = false; // a rebuild round-trip is in flight
  private rebuildQueued = false; // a newer rebuild was requested while one was in flight
  /** Compute All was asked for and no build has taken it yet: the next one the
   *  rebuild loop sends bypasses every cache (computeAllNow). */
  private bypassCaches = false;
  /** Bumped on every rebuild start. Chunk installments carry it so a late one
   *  from an abandoned reply can be recognised and dropped. */
  private epoch = 0;
  /** The epoch of the latest rebuild to START. Read before asking for a
   *  rebuild, it tells that rebuild's settle apart from the settle of one
   *  already in flight, which builds the older document (addFeatureAndBuild). */
  /** A rebuild is running or scheduled: `buildState` does not yet describe
   *  the document as it is. */
  get rebuildDue(): boolean {
    return this.rebuilding || this.rebuildTimer !== null;
  }
  /** The model on screen is the saved document's own build. False while one is
   *  due, after one that was cancelled or failed outright (the screen keeps the
   *  model from before it, and nothing is scheduled to catch up), and under a
   *  live preview. Until then a sidecar answer about the document is not an
   *  answer about what the user sees. */
  get screenIsCurrent(): boolean {
    return this.lastBuildLanded && !this.rebuildDue && !this.hasPreview;
  }
  private lastBuildLanded = false;
  get buildEpoch(): number {
    return this.epoch;
  }
  private chunkListeners = new Set<(c: BuildChunk) => void>();
  private abortListeners = new Set<(epoch: number) => void>();
  private replaceListeners = new Set<(how: "new" | "load") => void>();
  private build: RebuildState = {
    building: false,
    result: null,
    errorFeatureId: null,
    errorMessage: null,
    streamed: null,
    streamTotal: null,
    progress: null,
    meshed: null,
    meshTotal: null,
    stalled: null,
    cancelled: false,
    generation: 0,
  };
  /** The busy label for the rebuild that will build a feature just added by
   *  addFeatureAndBuild, in place of "Rebuilding". */
  private buildLabel: string | null = null;

  private busy: BusyState = { active: false, label: "", id: null, pct: null, stalled: null };
  /** The import asking "wait, or Stop?" (see BusyState.stalled). */
  private importStall: ImportStall | null = null;

  /** surfaced when the store hits something worth telling the user without
   *  failing (newer-version file on load, a dropped sketch binding, a param
   *  commit that failed mid-cascade). Wired to a warning toast in main.ts
   *  (toast.warningToast). `action` and `secondaryAction` are its buttons: a
   *  refused sketch dimension offers to remove the snap in the way with them. */
  onWarning?: (msg: string, action?: { label: string; onClick: () => void }, secondaryAction?: { label: string; onClick: () => void }) => void;

  constructor(
    private geometry: GeometryBackend,
    initial: CadDocument,
  ) {
    this.doc = clone(initial);
    migrateDocument(this.doc); // the seed doc skips load(); normalize it the same way
    this.accountFor(this.doc.features);
    this.idFloor = highestFeatureNumber(this.doc.features);
    // long-rebuild progress frames -> live "building 57/103" in the timeline
    geometry.onProgress?.((feature, meshed, meshTotal, stalled) => {
      if (!this.build.building) return;
      // -1/-1 means "not meshing"; keep those out of the state as null so the
      // chip can distinguish "no denominator" from "0 of N done".
      this.build = {
        ...this.build,
        progress: feature,
        meshed: meshed >= 0 ? meshed : null,
        meshTotal: meshTotal > 0 ? meshTotal : null,
        stalled: stalled ?? null,
      };
      this.emitBuild();
    });
    // installments of a chunked reply -> the viewport, and ONLY the viewport
    geometry.onRebuildChunk?.((c) => {
      if (!this.build.building) return;
      this.build = { ...this.build, streamed: c.done, streamTotal: c.total };
      this.emitBuild();
      const chunk: BuildChunk = { ...c, epoch: this.buildEpoch };
      for (const fn of this.chunkListeners) fn(chunk);
    });
    // coarse phase progress for a long non-rebuild op (import) -> the busy chip
    geometry.onOpProgress?.((pct, label, stalled, id) => {
      // The stall is tracked per import, whatever is busy now: Wait and Stop
      // must reach the import that asked (a rebuild started during it, or a
      // second import queued behind it, replaces the busy op's id).
      const was = this.importStall;
      if (stalled) this.importStall = stalled;
      else if (was && was.target === (id ?? was.target)) this.importStall = null;
      if (this.busy.active) {
        this.busy = { ...this.busy, pct, ...(label ? { label } : {}) };
      } else if (was === this.importStall) return;
      this.emitBusy();
    });
  }

  // --- access ---
  get document(): CadDocument {
    return this.doc;
  }
  /** The document as it is actually BUILT — the same reduction the rebuild path
   *  uses. Any read-only op that measures or inspects geometry must send this,
   *  never `document`.
   *
   *  `document` is the raw saved file: it carries features past the rollback
   *  marker and suppressed ones, and no `bodyVisibility`. Sending it to an
   *  analysis op means measuring features the app never built and letting hidden
   *  bodies back into extrude booleans, so the SOLID differs. Worse, body ids are
   *  positional and regenerated per rebuild, so a body id captured from the
   *  viewport resolves against a different body list — and the caller gets
   *  confident, exact-looking numbers for the wrong body with ok:true and no
   *  warning. The sidecar's own golden-corpus harness performs precisely this
   *  reduction before rebuilding a saved document. */
  buildDocument(): CadDocument {
    return this.effectiveDoc();
  }
  get buildState(): RebuildState {
    return this.build;
  }

  onDocChange(fn: DocListener): () => void {
    this.docListeners.add(fn);
    fn(this.doc);
    return () => this.docListeners.delete(fn);
  }
  get busyState(): BusyState {
    return this.busy;
  }

  onBusy(fn: BusyListener): () => void {
    this.busyListeners.add(fn);
    fn(this.busy);
    return () => this.busyListeners.delete(fn);
  }

  // --- mesh first, then swap (strategy 2026-11-22 item 5) ---
  // The bare triangles of the mesh an import is reading, drawn read-only by
  // the viewport (main.ts) until the import lands, is stopped or fails. NOT in
  // the document: nothing saves, builds or undoes it, so a preview can never
  // outlive the import it belongs to.
  private meshPreview: ImportPreview | null = null;
  private meshPreviewListeners = new Set<(p: ImportPreview | null) => void>();
  get importPreview(): ImportPreview | null {
    return this.meshPreview;
  }
  setImportPreview(p: ImportPreview | null) {
    if (p === null && this.meshPreview === null) return;
    this.meshPreview = p;
    for (const fn of this.meshPreviewListeners) fn(p);
  }
  /** Not replayed on subscribe: a preview is a moment, not a state to catch up on. */
  onImportPreview(fn: (p: ImportPreview | null) => void): () => void {
    this.meshPreviewListeners.add(fn);
    return () => this.meshPreviewListeners.delete(fn);
  }

  /** Run a long cancellable backend op with busy state around it. `fn` receives
   *  an `onStarted` callback to hand back the request id — without it a cancel
   *  cannot name the right op, because the document stays editable during the
   *  op and any rebuild the user triggers meanwhile would claim to be "most
   *  recent". Busy state is always cleared, including on throw. */
  async runBusy<T>(label: string, fn: (onStarted: (id: string) => void) => Promise<T>): Promise<T> {
    this.busy = { active: true, label, id: null, pct: null, stalled: null };
    this.emitBusy();
    let started: string | null = null;
    try {
      return await fn((id) => {
        started = id;
        this.busy = { ...this.busy, id };
        this.emitBusy();
      });
    } finally {
      // This op's question ends with it, whatever ran in between.
      if (started !== null && this.importStall?.target === started) this.importStall = null;
      this.busy = { active: false, label: "", id: null, pct: null, stalled: null };
      this.emitBusy();
    }
  }

  /** Stop the busy op, if any. Resolves to whether anything was stopped — false
   *  covers both "nothing running" and "the sidecar had already finished". */
  async cancelBusy(): Promise<boolean> {
    if (!this.busy.active) return false;
    // A rebuild never learns its request id — rebuild() takes no onStarted, so
    // runBusy's callback is never fired for it. Passing undefined lets the
    // client fall back to lastHeavyId, which is precisely the fallback it
    // documents for callers that never learned an id. Imports/exports still
    // pass their own id and are unaffected.
    return (await this.geometry.cancel?.(this.busy.id ?? undefined)) ?? false;
  }

  /** The "Wait" answer to the stalled import `target` (ImportStall.target):
   *  the sidecar holds its question for the extension it offered. The
   *  question comes down at once; if the sidecar took nothing (the import had
   *  just finished, or an older sidecar), its next frame simply asks again.
   *  Resolves to the seconds granted, or null. */
  async waitImport(target: string): Promise<number | null> {
    if (this.importStall?.target !== target) return null;
    this.importStall = null;
    this.emitBusy();
    return (await this.geometry.keepWaiting?.(target)) ?? null;
  }

  /** The "Stop" answer to the stalled import `target`: cancels THAT request,
   *  not the busy op, which may be a rebuild or another import by now.
   *  Resolves to whether anything stopped. */
  async stopImport(target: string): Promise<boolean> {
    if (this.importStall?.target === target) {
      this.importStall = null;
      this.emitBusy();
    }
    return (await this.geometry.cancel?.(target)) ?? false;
  }

  /** Rename the busy op in flight, e.g. a rebuild loop iteration that is now
   *  building a different document than the one it started on. */
  private relabelBusy(label: string) {
    if (!this.busy.active || this.busy.label === label) return;
    this.busy = { ...this.busy, label };
    this.emitBusy();
  }

  /** Add `feature` and wait for the build that includes it, as ONE operation
   *  under `busyLabel`, so a Cancel during that build takes the feature back
   *  out (withdrawFeature) instead of leaving it in the document.
   *
   *  Field report 464987ad: an import's own read was cancellable, but the build
   *  that followed was a separate "Rebuilding" op. A Cancel there stopped the
   *  build and left the imported feature in the timeline, marked failed, to be
   *  built again on the next edit, undo or reopen: from the user's side, the
   *  import never stopped. Resolves "built" once that build finished, "cancelled"
   *  when the user stopped it, and "gone" when the feature was no longer in the
   *  document by then (undone, or the document replaced). */
  async addFeatureAndBuild(feature: Feature, busyLabel: string): Promise<"built" | "cancelled" | "gone"> {
    // The first build to settle that STARTED after this point built the
    // document with the feature in it; a rebuild already in flight settles
    // first with the older document and is skipped. Armed BEFORE the add,
    // because the add starts its rebuild synchronously.
    const from = this.buildEpoch;
    let addedAt: UndoStep | undefined;
    const settled = new Promise<RebuildState>((resolve) => {
      // onBuild replays the current state at once; buildEpoch still equals
      // `from` then, so `off` is never reached before it is assigned
      const off = this.onBuild((s) => {
        if (s.building || this.buildEpoch === from) return;
        off();
        // Both HERE, synchronously, inside the settle: a rebuild queued behind
        // this one (an edit made while it built) reads the document the moment
        // this returns. Withdrawn any later, it builds the cancelled feature all
        // over again, and under this label it would look like part of the add.
        if (this.buildLabel === busyLabel) this.buildLabel = null;
        if (s.cancelled && addedAt) this.withdrawFeature(feature.id, addedAt);
        resolve(s);
      });
    });
    this.buildLabel = busyLabel;
    this.addFeature(feature);
    addedAt = this.undoStack[this.undoStack.length - 1];
    const s = await settled;
    if (s.cancelled) return "cancelled";
    return this.doc.features.some((f) => f.id === feature.id) ? "built" : "gone";
  }

  /** Take back a feature this session just added, as if it had never been
   *  added: out of the document with no undo step of its own, and out of every
   *  undo and redo snapshot taken since. NOT a blind undo(): the document stays
   *  editable while it builds, so other edits may sit on top of it.
   *
   *  Only while `addedAt`, the snapshot its add pushed, is still on the undo
   *  stack and the feature is still in the document. Otherwise the user has
   *  moved on (undid it, replaced the document, or made fifty edits since) and
   *  it is not this method's to touch. */
  private withdrawFeature(id: string, addedAt: UndoStep): boolean {
    const at = this.undoStack.indexOf(addedAt);
    const idx = this.doc.features.findIndex((f) => f.id === id);
    if (at < 0 || idx < 0) return false;
    if (this.rollback !== null && idx < this.rollback) this.rollback -= 1;
    this.suppressed.delete(id);
    const strip = (d: CadDocument) => {
      d.features = d.features.filter((f) => f.id !== id);
    };
    // out of a snapshot's timeline too, as it goes out of the live one above
    const forget = (e: UndoStep) => {
      const i = e.doc.features.findIndex((f) => f.id === id);
      if (e.timeline.rollback !== null && i >= 0 && i < e.timeline.rollback) e.timeline.rollback -= 1;
      e.timeline.suppressed.delete(id);
      strip(e.doc);
    };
    this.undoStack.splice(at, 1);
    for (const e of this.undoStack.slice(at)) forget(e);
    for (const e of this.redoStack) forget(e);
    // Debounced, not immediate: this runs inside the cancelled rebuild's
    // settle, with its rebuild loop and runBusy still to unwind.
    this.applyDerived(strip, false);
    return true;
  }

  onBuild(fn: BuildListener): () => void {
    this.buildListeners.add(fn);
    fn(this.build);
    return () => this.buildListeners.delete(fn);
  }
  /** Installments of a chunked reply, for the VIEWPORT ONLY — see BuildChunk.
   *  Deliberately a separate channel from onBuild: every tool's onBuild handler
   *  is a one-shot on the `!building` edge (ghost seeding, selection reseeding,
   *  the new-failure toast diff), and firing those per chunk would seed against
   *  a model that is not there yet. Unlike onBuild this does NOT replay the
   *  current state to a new subscriber: there is nothing meaningful to replay. */
  onBuildChunk(fn: (c: BuildChunk) => void): () => void {
    this.chunkListeners.add(fn);
    return () => this.chunkListeners.delete(fn);
  }
  /** A chunked reply that will never finish (dropped connection, cancel, a
   *  malformed frame). The viewport must tear down whatever it has drawn. */
  onBuildAbort(fn: (epoch: number) => void): () => void {
    this.abortListeners.add(fn);
    return () => this.abortListeners.delete(fn);
  }
  /** The document was REPLACED: "new" for File > New and Close, "load" for
   *  everything that reads one in (Open, the recent list, Recover). Fired after
   *  the old model is discarded and before the replacement's rebuild starts,
   *  so a listener can prepare for that rebuild's reply. Not replayed to a new
   *  subscriber: a replacement is an event, not a state. */
  onReplace(fn: (how: "new" | "load") => void): () => void {
    this.replaceListeners.add(fn);
    return () => this.replaceListeners.delete(fn);
  }
  /** notified when the file path or dirty flag changes (for the titlebar). */
  onMeta(fn: MetaListener): () => void {
    this.metaListeners.add(fn);
    fn();
    return () => this.metaListeners.delete(fn);
  }

  // --- file identity ---
  get filePath(): string | null {
    return this.path;
  }
  get dirty(): boolean {
    return this.isDirty;
  }
  /** display name: the file's basename, or "Untitled". */
  get fileName(): string {
    if (!this.path) return t("common.untitled");
    return this.path.split(/[\\/]/).pop() || this.path;
  }
  /** mark the document as saved/opened at `path` (clears the dirty flag). */
  markSaved(path: string) {
    this.path = path;
    this.isDirty = false;
    this.emitMeta();
  }
  /** reset to a blank document (New). */
  /** A document replacement (New / Open) discards the model on screen along
   *  with the document it belonged to, and stops whatever is still building.
   *
   *  `rebuildNow` deliberately keeps the last good result when a rebuild fails,
   *  which is correct within one document and wrong across a replacement: the
   *  shape left on screen is no longer in the document, so the Browser has
   *  nothing to hide and the user has no way to tell what they are looking at.
   *  And a rebuild already in flight holds the queue until it finishes, so the
   *  replacement's own rebuild cannot even start until then.
   *
   *  Reported 2026-08-08: File → New during a 3,000-body rebuild left the old
   *  model on screen over an empty document, said nothing, and hiding the body
   *  did not help — because there was no body in the document to hide. Both
   *  halves are needed. Clearing alone would leave New waiting minutes for the
   *  old rebuild; cancelling alone would leave the stale model up until the
   *  replacement's rebuild returned. */
  private discardModelForReplacement() {
    this.replaced++;
    this.build = {
      ...this.build,
      building: false,
      result: null,
      errorFeatureId: null,
      errorMessage: null,
      streamed: null,
      streamTotal: null,
      progress: null,
      meshed: null,
      meshTotal: null,
      stalled: null,
    };
    this.emitBuild();
    // a Compute All still waiting its turn was asked of the document that is going
    this.bypassCaches = false;
    // No-op when nothing is running. Cancel kills the pool worker, which is the
    // only way to interrupt an OCCT call already under way.
    void this.cancelBusy();
  }

  newDocument() {
    this.carried.clear(); // before the overlay goes: see `carried`
    this.undoStack = [];
    this.redoStack = [];
    this.doc = clone(EMPTY_DOCUMENT);
    this.accountFor(this.doc.features);
    this.idFloor = 0; // a new document starts its ids again
    this.rollback = null;
    this.rearmProjectionValve(); // valve state must never cross documents
    this.suppressed.clear();
    this.sketchVis.clear();
    this.bodyVis.clear();
    this.planeVis.clear();
    this.bodyNames.clear();
    this.palette = DEFAULT_PALETTE.map((s) => ({ ...s }));
    this.bodyColors.clear();
    this.path = null;
    this.isDirty = false;
    this.discardModelForReplacement();
    for (const fn of this.replaceListeners) fn("new");
    this.emitDoc();
    this.emitMeta();
    this.scheduleRebuild(true);
  }

  /** `derived`: the store's own follow-up to a build (a projection refresh),
   *  not anyone's edit. It does not move the generation: the document is
   *  still the one its reader read, only brought up to date with itself, and
   *  counting it made an agent's `ifGeneration` stale with nobody editing. */
  private emitDoc(derived = false) {
    if (!derived) this.gen++;
    this.idFloor = Math.max(this.idFloor, highestFeatureNumber(this.doc.features));
    // No repaint of its own: every document change that moves a carried colour
    // schedules a rebuild, and that build's emit repaints.
    if (this.placeCarriedColors()) this.markDirty();
    for (const fn of this.docListeners) fn(this.doc);
    this.scheduleSketchHealth();
  }

  private healthLastStart = 0;
  private healthTimer: ReturnType<typeof setTimeout> | null = null;
  /** The first change after a quiet spell refreshes at once; a burst (a parameter
   *  or dimension drag) is coalesced into one trailing pass. */
  private scheduleSketchHealth() {
    const gap = Date.now() - this.healthLastStart;
    if (this.healthTimer === null && gap >= SKETCH_HEALTH_MIN_GAP_MS) {
      this.healthLastStart = Date.now();
      void this.refreshSketchHealth();
      return;
    }
    if (this.healthTimer !== null) return; // the pending pass reads the newest doc
    this.healthTimer = setTimeout(() => {
      this.healthTimer = null;
      this.healthLastStart = Date.now();
      void this.refreshSketchHealth();
    }, Math.max(0, SKETCH_HEALTH_MIN_GAP_MS - gap));
  }

  // --- sketch health: an amber chip on a sketch that disagrees with itself ---
  /** Injected (main.ts): the solve the health check uses. A separate hook from
   *  headlessSolve so a check that runs after every document change never shows
   *  up as a cascade solve to code (and tests) that watch headlessSolve. */
  healthSolve?: DocumentStore["headlessSolve"];
  private sketchHealthMap = new Map<string, string>();
  private sketchHealthListeners = new Set<() => void>();
  private sketchHealthEpoch = 0;
  /** feature id -> amber message, for sketches whose constraints conflict or no
   *  longer match their geometry (sketchHealth.ts). Filled asynchronously after
   *  each document change; the timeline reads it. */
  get sketchHealth(): ReadonlyMap<string, string> {
    return this.sketchHealthMap;
  }
  onSketchHealth(fn: () => void): () => void {
    this.sketchHealthListeners.add(fn);
    return () => this.sketchHealthListeners.delete(fn);
  }
  /** Solve each constrained sketch (cached by content) and publish the result;
   *  a newer document change supersedes an older pass. The sketch open in the
   *  editor is skipped: its document copy is stale until finish(). */
  async refreshSketchHealth(): Promise<void> {
    const solve = this.healthSolve;
    if (!solve) return;
    const epoch = ++this.sketchHealthEpoch;
    const doc = this.doc;
    const open = this.openSketchId?.() ?? null;
    const next = new Map<string, string>();
    for (const f of doc.features) {
      if (f.type !== "sketch" || f.id === open || !(f.constraints ?? []).length) continue;
      const msg = await sketchHealthMessage(f, doc.parameters, solve, boundShapeFields(doc, f.id));
      if (epoch !== this.sketchHealthEpoch) return;
      if (msg) next.set(f.id, msg);
    }
    const same = next.size === this.sketchHealthMap.size && [...next].every(([k, v]) => this.sketchHealthMap.get(k) === v);
    this.sketchHealthMap = next;
    if (!same) for (const fn of this.sketchHealthListeners) fn();
  }
  private emitBuild() {
    for (const fn of this.buildListeners) fn(this.build);
  }
  private emitBusy() {
    this.busy = { ...this.busy, stalled: this.importStall };
    for (const fn of this.busyListeners) fn(this.busy);
  }
  private emitMeta() {
    for (const fn of this.metaListeners) fn();
  }
  private markDirty() {
    if (this.isDirty) return;
    this.isDirty = true;
    this.emitMeta();
  }

  // --- mutation (records undo, triggers rebuild) ---
  // Undo entries are FULL document clones (imports embed multi-MB BREPs), so an
  // uncapped stack grows without bound over a long session — cap it.
  private static readonly UNDO_CAP = 50;

  private pushUndo(meta: UndoMeta = USER_STEP) {
    this.undoStack.push({ doc: clone(this.doc), meta, timeline: this.timelineNow() });
    if (this.undoStack.length > DocumentStore.UNDO_CAP) this.undoStack.shift();
  }

  private timelineNow(): TimelineState {
    return { rollback: this.rollback, suppressed: new Set(this.suppressed) };
  }
  /** Put back the timeline an undo or redo snapshot holds. True when that
   *  changed it, which changes what is built even between equal documents. */
  private restoreTimeline(to: TimelineState): boolean {
    const same = to.rollback === this.rollback && to.suppressed.size === this.suppressed.size
      && [...to.suppressed].every((id) => this.suppressed.has(id));
    this.rollback = to.rollback;
    this.suppressed = new Set(to.suppressed);
    return !same;
  }

  mutate(fn: (doc: CadDocument) => void, immediate = false, meta: UndoMeta = USER_STEP) {
    this.pushUndo(meta);
    this.redoStack = [];
    // a user edit is the "edit the model to retry" the valve toast promises
    this.rearmProjectionValve();
    this.applyDerived(fn, immediate, false, this.undoStack[this.undoStack.length - 1]?.doc);
  }

  // --- parameters (engine-backed; see src/params/engine.ts) ---

  /** name → why its value is stale (cycle, unknown ref, non-finite, missing
   *  target) from the last recompute. Empty on a healthy document. */
  paramIssues: Record<string, string> = {};

  private applyRecompute(r: params.RecomputeResult) {
    this.paramIssues = r.issues;
  }

  /** Injected (main.ts): headless planegcs re-solve of one sketch feature —
   *  kept out of the store so the document layer doesn't depend on the WASM
   *  solver (and tests don't need it). */
  headlessSolve?: (
    sketch: Extract<Feature, { type: "sketch" }>,
    parameters: CadDocument["parameters"],
    bound?: ReadonlySet<string>,
    onConflict?: (blamed: Set<number>) => void,
  ) => Promise<{ entities: Extract<Feature, { type: "sketch" }>["entities"] } | null>;
  /** Injected: the sketch feature id currently OPEN in the sketch editor (it
   *  re-solves itself live and must not be overwritten headlessly). */
  openSketchId?: () => string | null;
  /** Fired after a value-changing parameter commit landed. Deliberately
   *  carries NO sketch set: the open sketch's pending (uncommitted) dim
   *  bindings can't appear in the draft's affected-set, so the consumer must
   *  rescan unconditionally — filtering here would be a bug. */
  onParamsApplied?: () => void;
  /** A closed sketch could not satisfy its dims after a param edit (conflict);
   *  its coordinates were left unchanged. */
  onParamSolveIssue?: (sketchId: string) => void;
  /** Injected (main.ts): deliver projection refresh entries for the OPEN sketch
   *  to the live session (SketchMode.syncProjectedCurves) — the doc copy of an
   *  open sketch is never written headlessly. */
  onProjectionsApplied?: (updates: ProjectionUpdate[]) => void;

  /** Value-changing parameter commits are serialized: each one recomputes on a
   *  DRAFT, headlessly re-solves the affected closed sketches, then lands
   *  everything (param edit + dim values + solved coordinates) in ONE mutate =
   *  one undo step = one rebuild. */
  private paramChain: Promise<void> = Promise.resolve();
  private queueParamCommit(fn: (d: CadDocument) => void) {
    this.enqueueTransaction(USER_STEP, fn).catch((e) => {
      console.error("param commit failed:", e);
      this.onWarning?.(t("params.applyFailed"));
    });
  }

  /** Apply `fn` to a draft of the document and land it as ONE undo step with
   *  ONE rebuild, however many edits `fn` makes: the parameter commit's path
   *  (recompute, then re-solve every closed sketch a parameter drives), open to
   *  a caller that has to batch, an agent above all. Serialized with parameter
   *  commits and projection refreshes on the same chain.
   *
   *  The step is labelled `label` and credited to `actor`; a feature an agent
   *  adds is recorded in the document's agentProvenance in the same step.
   *  `ifGeneration` refuses unless the document is still the one the caller
   *  read when the draft is taken (the chain can hold it behind other work).
   *  Rejects, writing nothing, when `fn` throws. */
  transact(
    label: string,
    actor: Actor,
    fn: (draft: CadDocument) => void | Promise<void>,
    opts: { ifGeneration?: number } = {},
  ): Promise<TransactResult> {
    return this.enqueueTransaction({ label, actor }, fn, opts.ifGeneration);
  }

  private enqueueTransaction(
    meta: UndoMeta,
    fn: (draft: CadDocument) => void | Promise<void>,
    ifGeneration?: number,
  ): Promise<TransactResult> {
    const run = this.paramChain.then(() => this.commitDraft(meta, fn, ifGeneration));
    // the chain itself never rejects: one failed commit must not stop the next
    this.paramChain = run.then(() => {}, () => {});
    return run;
  }

  private async commitDraft(
    meta: UndoMeta,
    fn: (draft: CadDocument) => void | Promise<void>,
    ifGeneration?: number,
    retries = 2,
  ): Promise<TransactResult> {
    if (ifGeneration !== undefined && ifGeneration !== this.gen) {
      return { committed: false, reason: "staleGeneration", generation: this.gen };
    }
    const isSketch = (x: Feature): x is Extract<Feature, { type: "sketch" }> => x.type === "sketch";
    // every sketch as it was before the edit, taken before the first await
    const preOf = new Map(this.doc.features.filter(isSketch).map((x) => [x.id, x]));
    const preParams = this.doc.parameters;
    const preIds = new Set(this.doc.features.map((f) => f.id));
    const startGen = this.gen;
    const draft = clone(this.doc);
    // awaited only when it IS async: a parameter commit lands in the same tick
    // it always did, and callers (and tests) time their reads by that
    const pending = fn(draft);
    if (pending) await pending;
    const r = params.recompute(draft);
    const open = this.openSketchId?.() ?? null;
    // Trial every affected sketch BEFORE committing anything (report
    // X-param-refuse): a value a bound sketch CANNOT SATISFY — the solver
    // itself came back unsatisfiable — must leave the parameter at its old
    // value, not a live number next to geometry that quietly stopped
    // following it. followParamEdit's refusal is a different, older case (an
    // offset copy the new size leaves nothing of): the parameter's own value
    // is perfectly satisfiable and already applies, only that downstream copy
    // couldn't follow, so it keeps today's "said as it is, not as left
    // unchanged" wording and does not block the rest of the edit.
    let blocked = false;
    const issues: string[] = [];
    const notes: string[] = [];
    // the user's are said once this attempt is the one that stands (see below)
    const toSay: string[] = [];
    const warn = (m: string) => void (meta.actor === "user" ? toSay : notes).push(m);
    for (const sid of r.affectedSketches) {
      if (sid === open) continue;
      const f = draft.features.find((x): x is Extract<Feature, { type: "sketch" }> => isSketch(x) && x.id === sid);
      if (!f) continue;
      const pre = preOf.get(sid) ?? f;
      const refused = followParamEdit(pre, preParams, f, draft.parameters);
      if (refused) {
        warn(t("status.sketchNote", { id: sid, note: followRefusal(refused, true) }));
        continue;
      }
      const outcome = await this.solveParamEdit(pre, f, draft.parameters);
      if (outcome.kind === "solved") f.entities = outcome.entities;
      else if (outcome.kind === "issue") issues.push(sid);
      else if (outcome.kind === "refused") {
        const note = this.paramRefusalNote(sid, pre, f, draft, outcome.blamed);
        warn(t("status.sketchNote", { id: sid, note }));
        blocked = true;
      }
    }
    // The draft is a copy of the document as it was when this started, and the
    // solves above awaited. A plain mutate is not serialized on this chain, so
    // the human may have edited since; landing the draft would quietly take
    // that edit back. The user's own parameter commit is worked out again on
    // the document as it is now, before anything above is said or refused
    // (`fn` only writes to the draft it is handed). Should the document keep
    // moving, the last attempt lands, as every attempt used to.
    if (meta.actor === "user" && this.gen !== startGen && retries > 0) {
      return this.commitDraft(meta, fn, ifGeneration, retries - 1);
    }
    for (const m of toSay) this.onWarning?.(m);
    if (blocked) return { committed: false, reason: "blocked", generation: this.gen, ...(notes.length ? { notes } : {}) };
    // An agent never takes the human's edit back: it is told, and asks again.
    if (meta.actor !== "user" && this.gen !== startGen) {
      return { committed: false, reason: "documentMoved", generation: this.gen };
    }
    const agent = meta.actor.startsWith("agent:") ? meta.actor.slice("agent:".length) : null;
    this.mutate((d) => {
      d.parameters = draft.parameters;
      if (draft.paramDefs) d.paramDefs = draft.paramDefs;
      else delete d.paramDefs;
      d.features = draft.features;
      if (agent !== null) {
        const at = new Date().toISOString();
        for (const f of draft.features) {
          if (!preIds.has(f.id)) (d.agentProvenance ??= {})[f.id] = { client: agent, at };
        }
      }
    }, false, meta);
    const step = this.undoStack[this.undoStack.length - 1]!;
    for (const sid of issues) this.onParamSolveIssue?.(sid);
    this.onParamsApplied?.();
    return { committed: true, generation: this.gen, step, ...(notes.length ? { notes } : {}) };
  }

  /** Who made feature `id`, when an agent did (the "made by" badge). */
  featureProvenance(id: string): AgentProvenance | undefined {
    return this.doc.agentProvenance?.[id];
  }

  /** Resolves with the first settled build that INCLUDES document generation
   *  `minGeneration`: never one that was already under way when that edit was
   *  made, which settles first and builds the older document. Resolves at once
   *  when nothing is building and no rebuild is due, since then no later build
   *  is coming and the one on record is the model for this document (an edit
   *  that schedules no rebuild, like a ViewCube override, changes no geometry).
   *  "timeout" after `timeoutMs`, so a caller can answer "still building"
   *  instead of hanging. A cancelled or failed build still answers, with
   *  `cancelled` / the error fields saying so. */
  awaitSettled(minGeneration: number, timeoutMs: number): Promise<RebuildState | "timeout"> {
    return new Promise((resolve) => {
      let done = false;
      let off: (() => void) | null = null;
      const finish = (v: RebuildState | "timeout") => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        off?.();
        resolve(v);
      };
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      // onBuild replays the current state at once, before `off` is assigned
      off = this.onBuild((s) => {
        if (s.building) return;
        const idle = !this.rebuilding && this.rebuildTimer === null;
        if (s.generation >= minGeneration || idle) finish(s);
      });
      if (done) off();
    });
  }

  /** The dimConflictMsg wording for a sketch whose re-solve a parameter edit
   *  left unsatisfiable (report X-param-refuse): the constraint a paramDef
   *  targets in this sketch, and its value before the edit if it had one —
   *  the same two things dimConflictMsg already asks for an open-sketch
   *  dimension trial, so the wording (and which Fix it names) is identical. */
  private paramRefusalNote(
    sid: string,
    pre: Extract<Feature, { type: "sketch" }>,
    post: Extract<Feature, { type: "sketch" }>,
    draft: CadDocument,
    blamed: Set<number>,
  ): string {
    const targets = Object.values(draft.paramDefs ?? {})
      .map((p) => p.target)
      .filter((tg): tg is Extract<ParamTarget, { kind: "constraint" }> => tg?.kind === "constraint" && tg.sketch === sid);
    const constraints = post.constraints ?? [];
    // Two different paramDefs can each target a constraint in this SAME
    // sketch, but only one of them is the dimension the solver actually
    // failed on. `blamed` always includes the dimension it was trying to
    // satisfy (dimConflictMsg's doc comment above), so the right target is
    // the one whose constraint index is IN blamed — not merely the first
    // target that happens to resolve to a constraint here (that named the
    // wrong dimension kind, the wrong "held by" list and the wrong previous
    // value whenever a sketch had more than one bound paramDef).
    const resolved = targets
      .map((tg) => constraints.findIndex((k) => isDimConstraint(k) && k.id === tg.constraint))
      .filter((i) => i >= 0);
    const editedIndex = resolved.find((i) => blamed.has(i)) ?? resolved[0];
    const edited = editedIndex != null ? constraints[editedIndex] : undefined;
    if (!edited) {
      // Every affected sketch came from a bound dimension (recompute's
      // affectedSketches), so this is not expected — fall back to the generic
      // wording rather than say nothing.
      return t("sketch.dimConflict.changeConflicts", { what: t("sketch.dimConflict.kind.dimension") });
    }
    const editedId = isDimConstraint(edited) ? edited.id : undefined;
    const prevC = (pre.constraints ?? []).find((k) => isDimConstraint(k) && k.id === editedId);
    const prevValue = prevC && isDimConstraint(prevC) ? paramValueOfDim(prevC) : undefined;
    return dimConflictMsg(edited, blamed, constraints, prevValue);
  }

  // --- associative projection refresh (plan step 4) ---
  // A rebuild whose result carries projectionUpdates means an upstream feature
  // moved geometry that projected entities are linked to. The updates land in
  // the document via a DERIVED commit (no undo entry — undo should revert the
  // user edit that caused the refresh, never the refresh itself), which
  // triggers one more rebuild; the sidecar only emits beyond-tolerance diffs,
  // so the steady state after an upstream edit is exactly 2 rebuilds.

  /** consecutive doc-changing refreshes we applied (incremented in
   *  commitProjectionRefresh — open-sketch-only deliveries don't count, their
   *  doc copy lags until finish() so the sidecar re-emits them every rebuild). */
  private projStreak = 0;
  private projValveOpen = true;

  /** Re-arm the oscillation valve. Every explicit user gesture that changes the
   *  model state (mutate/undo/redo/load/new/Compute All) earns a fresh refresh
   *  budget — this is the "edit the model or Compute All to retry" the valve
   *  toast promises; without it a tripped valve could never recover (withheld
   *  updates keep the cached curves != fresh, so a quiet rebuild is unreachable). */
  private rearmProjectionValve() {
    this.projStreak = 0;
    this.projValveOpen = true;
  }

  /** A press/pull "up to" that has built clean once may later come level with
   *  its target (the user widened the sketch the target hangs off). On a rebuild
   *  that is the intent satisfied, so the sidecar keeps it amber; at creation
   *  it still refuses, because the flag is not there yet. The flag is stamped
   *  by a derived no-undo write, PER FEATURE: a press/pull that built without
   *  an error of its own and lies before the first red feature. A red feature
   *  elsewhere in a big document must not keep every up-to unstamped, or the
   *  first edit that brings one level turns it red. Stamping happens once per
   *  feature (the flag stays), so it costs one extra rebuild, not a loop.
   *  An error that names no feature stamps nothing. Extrude up-to is not
   *  stamped: level with its sketch it builds no body, so it stays a refusal.
   *  The caller skips a preview build and a reply overtaken by an edit (its
   *  "built clean" describes features the user has since replaced), and the
   *  write leaves a clean document clean.
   *
   *  The amber "already level" note is said once. A reply that carries it for a
   *  stamped feature (built clean, before the first red one) stamps
   *  `upToLevelSeen` too, and the sidecar sends every later level rebuild's
   *  note acknowledged, with no reason, so it lights nothing (an agent still
   *  reads it). A user edit of the target drops the stamp again
   *  (rearmUpToLevelNote). On Thomas's leatherman it lit the same chip on every widen of a
   *  correct model, which teaches you to ignore amber. That write queues no
   *  rebuild of its own (the flag changes nothing on screen, and the chip should
   *  stay up until the next build), adds no undo step and leaves a clean
   *  document clean. The next build, whatever starts it, carries the flag. */
  private maybeStampUpToLevelOk(result: {
    featureError?: unknown; featureErrors?: unknown[]; diagnostics?: { feature_id?: string; code?: string; acknowledged?: boolean }[];
  }) {
    if (this.hasPreview) return;
    const errs = (result.featureErrors?.length ? result.featureErrors : result.featureError ? [result.featureError] : []) as {
      feature_id?: string;
    }[];
    if (errs.some((e) => !e || typeof e.feature_id !== "string")) return;
    const feats = this.doc.features;
    const redIds = new Set(errs.map((e) => e.feature_id as string));
    let firstRed = feats.findIndex((f) => redIds.has(f.id));
    if (firstRed < 0) firstRed = feats.length;
    const level = new Set(
      // a note the user was shown, not one sent acknowledged for an older stamp
      (result.diagnostics ?? []).filter((d) => d?.code === "upToLevel" && !d.acknowledged && typeof d.feature_id === "string")
        .map((d) => d.feature_id as string),
    );
    const said = feats.filter(
      (f, i) => i < firstRed && f.type === "press-pull" && f.upToLevelOk && !f.upToLevelSeen && level.has(f.id),
    );
    if (said.length) {
      // dirty or clean, the document stays as it was (keepClean, like the stamp)
      for (const f of said) {
        const i = this.doc.features.indexOf(f);
        // replace the object: the delta wire protocol diffs features by reference
        if (i >= 0) this.doc.features[i] = { ...f, upToLevelSeen: true } as Feature;
      }
      this.emitDoc(true); // derived: a build follow-up, not an edit
    }
    const todo = feats.filter(
      (f, i) => i < firstRed && f.type === "press-pull" && (f.upTo || f.upToPlane) && !f.upToLevelOk,
    );
    if (!todo.length) return;
    this.applyDerived((d) => {
      for (const f of todo) {
        const i = d.features.findIndex((x) => x.id === f.id);
        // replace the object: the delta wire protocol diffs features by reference
        if (i >= 0 && d.features[i] === f) d.features[i] = { ...f, upToLevelOk: true } as Feature;
      }
    }, true, true, undefined, true);
  }

  /** Identity references for documents that still hold point picks. A clean
   *  build returns the by:"match" fingerprint of every by:"nearest" pick that
   *  bound unambiguously; they land here through a derived, no-undo write (undo
   *  should revert the user's edit, never this upgrade). A selector the user has
   *  re-picked since (its point differs) or that is no longer by:"nearest" is
   *  left alone. The sidecar offers a feature's picks only when it built clean
   *  and lies before the first red feature; a match pick that resolved
   *  marginally to one clear winner comes as a `refresh` of its fingerprint
   *  (the reply that offers it leaves that pick's lossy note out). Like the
   *  up-to stamp, the write leaves a clean document clean: opening an old
   *  document must not mark it unsaved. An extrude region point the ids alone
   *  decided comes as a RegionPointRefresh and is written the same way, over
   *  the point it was built from only; so does a datum plane's re-derived
   *  cache (PlaneCacheRefresh), over the cache it was built from only. A
   *  selector nested in a field (a plane's `hinge.edge`) comes with its `path`. */
  private maybeApplySelectorUpgrades(all: (SelectorUpgrade | RegionPointRefresh | PlaneCacheRefresh)[] | undefined) {
    // the caller skips a reply built before a queued edit (its fingerprints would
    // describe the OLD geometry)
    if (this.hasPreview || !all?.length) return;
    const regions = all.filter((u): u is RegionPointRefresh => u.kind === "region");
    const caches = all.filter((u): u is PlaneCacheRefresh => u.kind === "plane");
    const ups = all.filter((u): u is SelectorUpgrade => u.kind !== "region" && u.kind !== "plane");
    // one derived write (one rebuild) for all three
    const regionEdit = regions.length ? this.regionPointRefreshEdit(regions) : null;
    const cacheEdit = caches.length ? this.planeCacheRefreshEdit(caches) : null;
    const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
    // a nearest upgrade needs the selector still at the built point; a refresh
    // needs it still a match on the fingerprint it was built from
    const stillThere = (sel: { by?: string; point?: number[]; fp?: unknown } | undefined, u: SelectorUpgrade) =>
      !!sel && (u.refresh
        ? sel.by === "match" && !!u.old && sameValue(sel.fp, u.old)
        : sel.by === "nearest" && !!sel.point && !!u.point && same(sel.point, u.point));
    // the selector an offer names: at `path` when nested, else field[index]
    const selAt = (f: Record<string, unknown> | undefined, u: SelectorUpgrade) => {
      if (u.path) return u.path.reduce<unknown>((o, k) => (o as Record<string | number, unknown> | undefined)?.[k], f);
      const v = f?.[u.field];
      return u.index != null ? (v as unknown[] | undefined)?.[u.index] : v;
    };
    const live = (u: SelectorUpgrade) =>
      stillThere(selAt(this.doc.features.find((x) => x.id === u.feature) as unknown as Record<string, unknown> | undefined, u) as never, u);
    const upsLive = ups.some(live);
    if (!upsLive && !regionEdit && !cacheEdit) return;
    this.applyDerived((d) => {
      regionEdit?.(d);
      cacheEdit?.(d);
      if (!upsLive) return;
      const byFeature = new Map<string, SelectorUpgrade[]>();
      for (const u of ups) byFeature.set(u.feature, [...(byFeature.get(u.feature) ?? []), u]);
      for (const [id, list] of byFeature) {
        const i = d.features.findIndex((x) => x.id === id);
        if (i < 0) continue;
        // replace the object: the delta wire protocol diffs features by reference
        const nf = { ...d.features[i] } as unknown as Record<string, unknown>;
        let changed = false;
        for (const u of list) {
          const v = nf[u.field];
          const sel = selAt(nf, u) as { by?: string; point?: number[]; body?: string; fp?: unknown } | undefined;
          if (!stillThere(sel, u)) continue;
          const body = u.body ?? sel!.body;
          const next = u.refresh
            ? { ...sel, fp: u.fp } // keeps nth and body: only the fingerprint follows the geometry
            : { kind: u.kind, by: "match", fp: u.fp, ...(body ? { body } : {}) };
          if (u.path) {
            // copy every object on the way down: the delta wire protocol diffs by reference
            const put = (o: unknown, [key, ...rest]: (string | number)[]): unknown => {
              if (key === undefined) return next;
              // a list stays a list: spread as an object it would be saved as one
              if (Array.isArray(o)) return o.map((x, i) => (i === key ? put(x, rest) : x));
              return { ...(o as Record<string, unknown>), [key]: put((o as Record<string, unknown>)[key], rest) };
            };
            nf[u.field] = put(v, u.path.slice(1));
          } else if (u.index != null) {
            const arr = [...(v as unknown[])];
            arr[u.index] = next;
            nf[u.field] = arr;
          } else {
            nf[u.field] = next;
          }
          changed = true;
        }
        if (changed) d.features[i] = nf as unknown as Feature;
      }
    }, true, true, undefined, true);
  }

  /** maybeApplySelectorUpgrades' part for datum plane caches: `to` replaces
   *  the cached `plane` only while it is still exactly `old` (a plane re-made
   *  since is left alone). Returns the edit for the caller's derived write, or
   *  null when no cache is still the one built. */
  private planeCacheRefreshEdit(ups: PlaneCacheRefresh[]): ((d: CadDocument) => void) | null {
    const live = (d: CadDocument, u: PlaneCacheRefresh) => {
      const i = d.features.findIndex((x) => x.id === u.feature && x.type === "datumPlane");
      return i >= 0 && sameValue((d.features[i] as { plane?: unknown }).plane, u.old) ? i : -1;
    };
    if (!ups.some((u) => live(this.doc, u) >= 0)) return null;
    return (d) => {
      for (const u of ups) {
        const i = live(d, u);
        // replace the object: the delta wire protocol diffs features by reference
        if (i >= 0) d.features[i] = { ...d.features[i], plane: { origin: [...u.to.origin], normal: [...u.to.normal], xdir: [...u.to.xdir] } } as Feature;
      }
    };
  }

  /** maybeApplySelectorUpgrades' half for region points: `to` replaces the
   *  stored point only while it is still exactly `old` (an area re-picked since
   *  is left alone). Returns the edit for the caller's derived write, or null
   *  when no point is still the one built. */
  private regionPointRefreshEdit(ups: RegionPointRefresh[]): ((d: CadDocument) => void) | null {
    const same = (a: unknown, b: number[]) =>
      Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);
    const slot = (f: Record<string, unknown> | undefined, u: RegionPointRefresh): unknown =>
      u.field === "regions" ? (f?.regions as unknown[] | undefined)?.[u.index ?? -1] : f?.region;
    const find = (d: CadDocument, u: RegionPointRefresh) =>
      d.features.find((x) => x.id === u.feature && isAreaFeature(x)) as unknown as Record<string, unknown> | undefined;
    if (!ups.some((u) => same(slot(find(this.doc, u), u), u.old))) return null;
    return (d) => {
      for (const u of ups) {
        const i = d.features.findIndex((x) => x.id === u.feature && isAreaFeature(x));
        if (i < 0 || !same(slot(d.features[i] as unknown as Record<string, unknown>, u), u.old)) continue;
        // replace the objects: the delta wire protocol diffs features by reference
        const nf = { ...d.features[i] } as unknown as Record<string, unknown>;
        const to = [u.to[0], u.to[1], u.to[2]];
        if (u.field === "regions") {
          const arr = [...(nf.regions as unknown[])];
          arr[u.index!] = to;
          nf.regions = arr;
        } else {
          nf.region = to;
        }
        d.features[i] = nf as unknown as Feature;
      }
    };
  }

  /** Refresh-loop entry (rebuildNow's ok-branch). Preview/edit-preview rebuilds
   *  see transient timelines — never commit from those, and never touch the
   *  streak either way (checked FIRST: an edit-preview truncated before the
   *  projected sketch yields a quiet rebuild that must not re-arm a tripped
   *  valve). The valve stops a float oscillation (a source flapping just past
   *  the 1e-4 tolerance) from rebuilding forever: after 5 consecutive applied
   *  refreshes, stop applying + warn once; a quiet rebuild or any user gesture
   *  (rearmProjectionValve) re-arms it. */
  private maybeQueueProjectionRefresh(updates: ProjectionUpdate[] | undefined) {
    if (this.hasPreview) return;
    if (!updates?.length) {
      this.rearmProjectionValve();
      return;
    }
    if (this.projStreak >= 5) {
      if (this.projValveOpen) {
        this.projValveOpen = false;
        this.onWarning?.(t("sketch.projection.valveClosed"));
      }
      return;
    }
    this.queueProjectionRefresh(updates);
  }

  /** Chained on paramChain so refreshes and param commits serialize (both
   *  headless-solve sketches and land a whole-feature replacement). */
  private queueProjectionRefresh(updates: ProjectionUpdate[]) {
    this.paramChain = this.paramChain
      .then(() => this.commitProjectionRefresh(updates))
      .catch((e) => {
        console.error("projection refresh failed:", e);
        this.onWarning?.(t("sketch.projection.refreshFailed"));
      });
  }

  private async commitProjectionRefresh(updates: ProjectionUpdate[]) {
    // Re-validate against the LIVE doc: the rebuild that produced these ran on
    // an older snapshot, so a sketch/entity may have been deleted since — drop
    // dangling entries rather than resurrecting them.
    const sketchOf = new Map<string, Extract<Feature, { type: "sketch" }>>();
    for (const f of this.doc.features) if (f.type === "sketch") sketchOf.set(f.id, f);
    const valid = updates.filter((u) => {
      const f = sketchOf.get(u.sketch);
      return !!f && f.entities.some((e) => e.type === "projected" && e.id === u.entity);
    });
    if (!valid.length) return;

    // stale transitions warn once per sketch (the sidecar only emits stale:true
    // on the not-stale -> stale transition, so every entry here is news). The
    // warning names the sketch as the Browser does and says how to repair it:
    // nothing heals a lost source by itself (field report 66d7eb71's saved
    // plate edge had already been cached as a circle), so the user re-picks it.
    const staleCount = new Map<string, number>();
    for (const u of valid) if (u.stale) staleCount.set(u.sketch, (staleCount.get(u.sketch) ?? 0) + 1);
    const sketches = [...sketchOf.values()];
    for (const [sid, count] of staleCount) {
      const f = sketchOf.get(sid)!;
      this.onWarning?.(t("sketch.projection.lostSource", { name: sketchLabel(f, sketches.indexOf(f)), count }));
    }

    const open = this.openSketchId?.() ?? null;
    const openUpdates = valid.filter((u) => u.sketch === open);
    const closedUpdates = valid.filter((u) => u.sketch !== open);
    // the OPEN sketch's doc copy is never written — the live session owns it
    // and persists the patched entities itself on finish()
    if (openUpdates.length) this.onProjectionsApplied?.(openUpdates);
    if (!closedUpdates.length) return;

    const bySketch = new Map<string, ProjectionUpdate[]>();
    for (const u of closedUpdates) {
      let list = bySketch.get(u.sketch);
      if (!list) bySketch.set(u.sketch, (list = []));
      list.push(u);
    }
    // Build every replacement feature BEFORE the single applyDerived — the
    // headless solve is async, and curves + solved coordinates must land
    // together (constrained user geometry follows the moved projections).
    const replacements = new Map<string, Extract<Feature, { type: "sketch" }>>();
    for (const [sid, list] of bySketch) {
      const f = sketchOf.get(sid)!;
      const byEntity = new Map(list.map((u) => [u.entity, u]));
      replacements.set(sid, await this.solveRefreshedSketch(f, byEntity, this.doc.parameters));
    }
    // Drop sketches whose LIVE feature object changed while we awaited the
    // solves (plain mutate() is not serialized on paramChain — e.g. an entity
    // delete or SketchMode.finish() can land mid-solve): applying nf would
    // resurrect the pre-edit entities. Nothing is lost — that edit's rebuild
    // re-emits the diff against the new state.
    for (const sid of [...replacements.keys()]) {
      if (this.doc.features.find((x) => x.id === sid) !== sketchOf.get(sid)) replacements.delete(sid);
    }
    if (!replacements.size) return;
    this.projStreak++; // only doc-changing refreshes count toward the valve
    this.applyDerived((d) => {
      for (const [sid, nf] of replacements) {
        const i = d.features.findIndex((x) => x.id === sid);
        // REPLACE the feature object — the delta wire protocol diffs features
        // by reference, so an in-place patch would never ship to the sidecar.
        if (i >= 0) d.features[i] = nf;
      }
    }, true, false, undefined, true);
  }

  /** The refreshed copy of closed sketch `f`: its projected curves moved to
   *  `updates`, its constrained geometry re-solved to follow them.
   *
   *  The solve is WALKED first (projectionWalk.ts): one solve from the old
   *  coordinates against the new curves landed a rectangle 5 mm outside the
   *  square it was dimensioned inside (field report 6124e4a7), because the
   *  distances are unsigned and the far side was the nearer solution.
   *
   *  A walk is not rigid, though: an edge that turns shrinks part-way along, and
   *  geometry held to its ends can be unsolvable in the middle steps of a
   *  refresh whose end state is fine. So when the walk cannot finish on the
   *  right side, the single solve straight onto the new curves gets its turn, as
   *  it always had. Whichever lands is checked the same way: a point on the far
   *  side of its line is refused rather than written, because its numbers read
   *  "satisfied" over the wrong geometry. Refused or unsolvable keeps the
   *  coordinates (the curves still land) and reports the sketch, the param
   *  cascade's failure semantics. */
  private async solveRefreshedSketch(
    f: Extract<Feature, { type: "sketch" }>,
    updates: Map<string, ProjectionUpdate>,
    parameters: CadDocument["parameters"],
  ): Promise<Extract<Feature, { type: "sketch" }>> {
    const steps = refreshSteps(f, updates);
    if (steps > 1) {
      const walked = await this.walkSolve(f, (cur, t) => refreshStep(cur, f, updates, t), parameters, steps);
      if (walked && !p2lSideFlipped(f, walked, parameters)) return walked;
    }
    const unsolved = refreshStep(f, f, updates, 1);
    const solved = await this.solveConstrainedSketch(unsolved, parameters);
    // null is also "no constraints", where the curves alone are the whole job
    if (!solved) return unsolved;
    const once = { ...unsolved, entities: solved };
    if (p2lSideFlipped(f, once, parameters)) {
      this.onParamSolveIssue?.(f.id);
      return unsolved;
    }
    return once;
  }

  /** The closed sketch `post` after a parameter edit of `pre` (its dimension
   *  values changed), solved the way solveRefreshedSketch solves a refresh and
   *  for the same reason: the dimension values walk from old to new
   *  (projectionWalk.paramSteps), because one solve straight to a far value can
   *  land a point dimensioned off the moving geometry on its mirror side, every
   *  number reading "satisfied". The walk is judged step by step, so an angle
   *  that turns a line past a right angle is told from a mirror image. A walk
   *  that cannot finish on the right side hands over to the single solve,
   *  judged against `pre`'s geometry wherever a line kept its direction.
   *  Returns `solved` entities to write; `ok` for nothing to solve (true) or
   *  the walk/solve left the coordinates untouched for a reason the caller
   *  already reports elsewhere, same as before (unsolvable, no solver, or
   *  still on the far side — `issue`); or `refused` with the solver's own
   *  blamed constraints when a plain (non-walked) solve RAN and came back
   *  genuinely unsatisfiable — report X-param-refuse: that one, unlike the
   *  others, is a reason to reject the whole parameter edit rather than leave
   *  this one sketch behind it. */
  private async solveParamEdit(
    pre: Extract<Feature, { type: "sketch" }>,
    post: Extract<Feature, { type: "sketch" }>,
    parameters: CadDocument["parameters"],
  ): Promise<
    | { kind: "solved"; entities: Extract<Feature, { type: "sketch" }>["entities"] }
    | { kind: "ok" | "issue" }
    | { kind: "refused"; blamed: Set<number> }
  > {
    // the old geometry under the new constraint list, which is what the side
    // check compares index by index
    const before = { ...pre, constraints: post.constraints ?? [] };
    const steps = paramSteps(pre, post, parameters);
    if (steps > 1) {
      const keepsSide = (a: Extract<Feature, { type: "sketch" }>, b: Extract<Feature, { type: "sketch" }>) =>
        !p2lSideFlipped(a, b, parameters);
      const walked = await this.walkSolve(post, (cur, t) => paramStep(cur, pre, post, t), parameters, steps, keepsSide);
      if (walked) return { kind: "solved", entities: walked.entities };
    }
    const r = await this.solveSketchOutcome(post, parameters);
    if (r.status === "nothing") return { kind: "ok" };
    if (r.status === "unavailable") return { kind: "issue" };
    if (r.status === "failed") return { kind: "refused", blamed: r.blamed };
    if (p2lSideFlipped(before, { ...post, entities: r.entities }, parameters, "unknown")) return { kind: "issue" };
    return { kind: "solved", entities: r.entities };
  }

  /** `start` re-solved at each of `steps` fractions of a change in turn (`at`
   *  sets the sketch up for fraction t from the last solve's result), each
   *  solve starting from the last one's coordinates; null as soon as a step
   *  cannot be solved, or `keeps` (when given) rejects a step against the one
   *  before. Silent: a step the walk cannot take is not yet a failure to
   *  report, because the single solve still gets its turn. */
  private async walkSolve(
    start: Extract<Feature, { type: "sketch" }>,
    at: (cur: Extract<Feature, { type: "sketch" }>, t: number) => Extract<Feature, { type: "sketch" }>,
    parameters: CadDocument["parameters"],
    steps: number,
    keeps?: (prev: Extract<Feature, { type: "sketch" }>, next: Extract<Feature, { type: "sketch" }>) => boolean,
  ): Promise<Extract<Feature, { type: "sketch" }> | null> {
    let cur = start;
    for (let k = 1; k <= steps; k++) {
      const next = at(cur, k / steps);
      const r = await this.solveSketchOutcome(next, parameters);
      if (r.status !== "solved") return null;
      const solved = { ...next, entities: r.entities };
      if (keeps && !keeps(cur, solved)) return null;
      cur = solved;
    }
    return cur;
  }

  /** Headless re-solve of one CONSTRAINED closed sketch — the param cascade and
   *  the projection refresh share these exact semantics (keep them in lockstep):
   *  returns the solved entities, or null when there was nothing to solve (a
   *  sketch with no constraints has nothing to satisfy — the value/curve
   *  write-back alone was the whole job) or the solve failed (surfaced via
   *  onParamSolveIssue; the caller keeps the coordinates unchanged). */
  private async solveConstrainedSketch(
    f: Extract<Feature, { type: "sketch" }>,
    parameters: CadDocument["parameters"],
  ): Promise<Extract<Feature, { type: "sketch" }>["entities"] | null> {
    const r = await this.solveSketchOutcome(f, parameters);
    if (r.status === "failed" || r.status === "unavailable") this.onParamSolveIssue?.(f.id);
    return r.status === "solved" ? r.entities : null;
  }

  /** What to say when an inspector dimension edit on a closed sketch came back
   *  unsatisfiable (and was therefore not committed), and, with `offer`, the
   *  snap(s) made while drawing that are in the way (snapsInTheWay). `cur` is
   *  the sketch as it was, `next` the edited one that failed, `blamed` indexes
   *  into `next`'s constraints. A sketch that already failed to solve BEFORE
   *  the edit is the reason, not the new number: solved once more as it was,
   *  to name what it was already held by (the canvas does the same from its
   *  last solve). Named the way the sketch names its shapes ("Rectangle 2"),
   *  never by raw id: these are the entities as they were before the edit,
   *  in drawing order, which is where the canvas takes its numbers from. */
  private async refusedDim(
    cur: Extract<Feature, { type: "sketch" }>,
    next: Extract<Feature, { type: "sketch" }>,
    edited: SketchConstraint | undefined,
    blamed: Set<number>,
    prevValue: number | undefined,
    offer: boolean,
  ): Promise<{ msg: string; offer?: { msg: string; actions: { label: string; drop: SketchConstraint[] }[] } }> {
    const entities = resolveRealEntities(cur, this.doc.parameters);
    const was = await this.solveSketchOutcome(cur, this.doc.parameters);
    const solved = next.constraints ?? [];
    let msg: string;
    // what the already-red sentence says when an offer follows it (alreadyRedMsg's `offered`)
    let alreadyOffered: string | undefined;
    if (was.status === "failed") {
      const cs = cur.constraints ?? [];
      const held = [...was.blamed].map((i) => cs[i]).filter((k): k is SketchConstraint => !!k);
      msg = alreadyRedMsg(held, entities);
      alreadyOffered = alreadyRedMsg(held, entities, [], true);
    } else if (!edited) {
      msg = t("sketch.dimConflict.changeConflicts", { what: t("sketch.dimConflict.kind.dimension") });
    } else {
      msg = dimConflictMsg(edited, blamed, solved, prevValue, entities);
    }
    // A sketch that was red before the edit gets the offer too: a snap that
    // alone is in the way of the sketch AND the typed value is exactly what
    // turns it green (the widen report's own sketch).
    if (!offer || !edited) return { msg };
    let choices: SketchConstraint[][] = [];
    try {
      choices = await snapsInTheWay(solved, blamed, edited, async (list) =>
        (await this.solveSketchOutcome({ ...next, constraints: list }, this.doc.parameters)).status === "solved");
    } catch {
      choices = []; // an offer is a help, never a reason for the refusal not to be said
    }
    return choices.length ? { msg: alreadyOffered ?? msg, offer: snapOffer(choices, entities) } : { msg };
  }

  /** Say a refusal and its snap offer, if any: one button per way out, each
   *  making the same edit again through `retry` with those snaps removed. */
  private warnRefused(refused: Awaited<ReturnType<DocumentStore["refusedDim"]>>, retry: (drop: SketchConstraint[]) => void) {
    const offer = refused.offer;
    if (!offer) { this.onWarning?.(refused.msg); return; }
    const [first, second] = offer.actions.map((a) => ({ label: a.label, onClick: () => retry(a.drop) }));
    this.onWarning?.(`${refused.msg} ${offer.msg}`, first, second);
  }

  /** `drop` (snaps an offer named, taken off an earlier copy of the sketch)
   *  matched to the constraints of `cur` they stand for, or null when any is
   *  gone. By content, not by object: an unrelated edit elsewhere in the
   *  document between the refusal and the click can hand the sketch back as an
   *  equal copy, and the snap is still there to remove. */
  private matchDrop(cur: Extract<Feature, { type: "sketch" }>, drop: readonly SketchConstraint[]): SketchConstraint[] | null {
    const left = [...(cur.constraints ?? [])];
    const out: SketchConstraint[] = [];
    for (const k of drop) {
      const key = JSON.stringify(k);
      const i = left.findIndex((c) => c === k || JSON.stringify(c) === key);
      if (i < 0) return null;
      out.push(left.splice(i, 1)[0]!);
    }
    return out;
  }

  /** The same solve, with its two failure modes kept apart — they need opposite
   *  handling and a bare null cannot say which happened:
   *
   *  - `failed`: the solve RAN and could not satisfy the sketch. It says nothing
   *    about where the geometry should go, so the coordinates stay put.
   *  - `unavailable`: there is no solver on this machine (SolverUnavailable, or
   *    none injected). Nothing will EVER drive a constraint here, so a typed
   *    dimension has to be applied directly (directDims) or the user types a
   *    number and watches nothing happen — the 0.1.100 WebView2 reports.
   *
   *  Doing the direct write on `failed` too would be the mirror bug: geometry
   *  moved to a size the solver just said is inconsistent with everything else. */
  private async solveSketchOutcome(
    f: Extract<Feature, { type: "sketch" }>,
    parameters: CadDocument["parameters"],
  ): Promise<
    | { status: "solved"; entities: Extract<Feature, { type: "sketch" }>["entities"] }
    | { status: "nothing" }
    | { status: "unavailable" }
    | { status: "failed"; blamed: Set<number> }
  > {
    if (!(f.constraints ?? []).length) return { status: "nothing" };
    if (!this.headlessSolve) return { status: "unavailable" };
    try {
      let blamed = new Set<number>();
      // a polygon's or slot's number a parameter sets is held where it is
      const solved = await this.headlessSolve(f, parameters, boundShapeFields(this.doc, f.id), (b) => (blamed = b));
      return solved ? { status: "solved", entities: solved.entities } : { status: "failed", blamed };
    } catch (e) {
      // solveSketchFeature only lets SolverUnavailable out; anything else is a
      // bug on our side. Either way there is no solved geometry, and this must
      // not become an app-level error — the param cascade calls it in a loop.
      console.error("headless sketch solve unavailable:", e);
      return { status: "unavailable" };
    }
  }

  // --- sketch dimensions edited from OUTSIDE the sketch editor (inspector) ---

  /** Injected (main.ts): a dimension of the OPEN sketch was edited in the
   *  inspector — hand it to the live session (SketchMode.applyDimensionEdit),
   *  the mirror of onParamsApplied/onProjectionsApplied. The document copy of an
   *  open sketch is never written from here: the session copied the entities at
   *  enter() and writes its own back at finish(), so a doc-side edit would be
   *  invisible on canvas and then silently discarded. */
  onSketchDimEdit?: (sketchId: string, entityId: string, field: DimField, mm: number) => void;

  /** Edit one sketch entity's dimension (the inspector's sketch rows), with the
   *  same semantics as editing that dimension's label on the canvas: a line's
   *  length and a circle's diameter become DRIVING constraints (planDimEdit)
   *  and the sketch re-solves, so tangent/attached geometry follows. Writing the
   *  coordinates instead is not equivalent — a radius is a free variable to the
   *  solver, so the next solve takes the typed value straight back out.
   *
   *  A rectangle's W/H, a slot's length and a polygon's radius are written and
   *  then locked, exactly as on the canvas, and once locked it is that lock
   *  (a `distance` on the rectangle's edge or the slot's axis, a polygon's
   *  centre to a corner) that gets retyped. A slot's width has no constraint
   *  form and stays a coordinate write.
   *
   *  `entityIndex` indexes the sketch's own `entities` (which resolveRealEntities
   *  maps 1:1). Serialized on paramChain, and constraint + solved coordinates
   *  land in ONE mutate = one undo step = one rebuild. */
  setSketchDimension(sketchId: string, entityIndex: number, field: DimField, mm: number, drop?: SketchConstraint[]) {
    const f = this.doc.features.find((x): x is Extract<Feature, { type: "sketch" }> => x.type === "sketch" && x.id === sketchId);
    if (!f) return;
    if ((this.openSketchId?.() ?? null) === sketchId) {
      // The session addresses its entities by id (its array can have moved on
      // since enter()). A pre-id document entity has no stable id to name here,
      // so its inspector edit reaches nothing while the sketch is open — one
      // more reason not to write the copy Finish throws away.
      const id = f.entities[entityIndex]?.id;
      if (id) this.onSketchDimEdit?.(sketchId, id, field, mm);
      return;
    }
    this.paramChain = this.paramChain
      .then(() => this.commitSketchDimension(sketchId, entityIndex, field, mm, drop))
      .catch((e) => {
        console.error("sketch dimension edit failed:", e);
        this.onWarning?.(t("sketch.dimension.applyFailed"));
      });
  }

  private async commitSketchDimension(sketchId: string, entityIndex: number, field: DimField, mm: number, drop?: SketchConstraint[]): Promise<void> {
    const stored = this.doc.features.find((x): x is Extract<Feature, { type: "sketch" }> => x.type === "sketch" && x.id === sketchId);
    if (!stored) return;
    // The "remove the snap in the way" retry (g4-snap): the same edit on the
    // sketch without those snaps, committed in the one mutate below or not at
    // all. Offered on a refusal; by the time it is clicked the snaps have to
    // still be there, or the sketch moved on and nothing is removed.
    const matched = drop ? this.matchDrop(stored, drop) : [];
    if (!matched) {
      this.onWarning?.(t("sketch.dimConflict.snap.stale"));
      return;
    }
    const cur = drop ? { ...stored, constraints: (stored.constraints ?? []).filter((k) => !matched.includes(k)) } : stored;
    const resolved = resolveRealEntities(cur, this.doc.parameters);
    const e = resolved[entityIndex];
    if (!e) return;
    // A constraint names its entity by id, so an entity that has never been
    // given one (a pre-id saved file) keeps the coordinate write.
    const docId = cur.entities[entityIndex]?.id;
    // The same fork the in-canvas editor takes (see directDims.planDimEdit): a
    // field a driving constraint already governs must RETYPE that constraint —
    // writing the coordinate instead looks like it worked and is undone by the
    // next solve, which is report dff87040 one layer up.
    const plan = docId ? planDimEdit(cur.constraints ?? [], { type: e.type, id: docId }, field, mm) : null;
    const dim = plan?.kind === "upsert" ? plan.c : null;
    // Only the edited entity is ever re-serialized, and a shape an Offset made
    // it follow: the others keep their parameter references (resolve would
    // have baked them out to numbers).
    let followed = new Map<number, ResolvedEntity>();
    const withEdited = () => cur.entities.map((ent, j) => {
      const f = followed.get(j);
      return j === entityIndex ? toSketchEntity(e) : f ? toSketchEntity(f) : ent;
    });
    let next: Extract<Feature, { type: "sketch" }>;
    // The constraint the no-solver fallback below has to write into the
    // geometry: the new one on an upsert, the RETYPED one on a retype. A retype
    // is the only way a rectangle's extent ever reaches a constraint, so gating
    // this on `dim` alone left the locked rectangle — the case the rect decode
    // in applyDrivingDimsDirect exists for — silently doing nothing here.
    let direct: SketchConstraint | null = dim;
    if (dim) {
      if (plan?.kind === "upsert" && plan.writeFirst) {
        // This field was a direct write until a lock went on it (directDims'
        // planDimEdit) — it still has to behave like one first: land the
        // typed value in the geometry and carry any Offset tied to it along
        // (followOffsets), refusing exactly as a direct edit would if that
        // would collapse the offset. Only once that holds does the new lock
        // go on trial, so a free rectangle's badge keeps following its
        // offsets the same as it always did (sketchMode.ts's editDimension
        // takes the same two-step fork for the in-canvas editor).
        const was = { ...e };
        entityDims(e).find((x) => x.field === field)?.write(mm);
        if (docId) {
          const follow = followOffsets(resolved, cur.constraints ?? [], docId, was);
          if ("refused" in follow) {
            this.onWarning?.(followRefusal(follow.refused));
            return;
          }
          followed = new Map(follow.entities.flatMap((f, j) => (j !== entityIndex && f !== resolved[j] ? [[j, f] as const] : [])));
        }
      }
      next = { ...cur, constraints: upsertDrivingDim(cur.constraints ?? [], dim), entities: withEdited() };
    } else if (plan?.kind === "retype") {
      // plan.value, not mm: a signed X/Y dim keeps the sign it already had
      const constraints = (cur.constraints ?? []).map((c, i) =>
        i === plan.at && isDimConstraint(c) ? ({ ...c, value: plan.value } as SketchConstraint) : c);
      direct = constraints[plan.at] ?? null;
      next = { ...cur, constraints };
    } else {
      const d = listedDims(e).find((x) => x.field === field);
      if (!d) return;
      const was = { ...e };
      d.write(mm); // mutates the resolved copy
      // A rectangle or polygon an Offset ties to this one side for side is
      // re-made from it: the solve below cannot do that (followOffsets).
      if (docId) {
        const follow = followOffsets(resolved, cur.constraints ?? [], docId, was);
        if ("refused" in follow) {
          this.onWarning?.(followRefusal(follow.refused));
          return;
        }
        followed = new Map(follow.entities.flatMap((f, j) => (j !== entityIndex && f !== resolved[j] ? [[j, f] as const] : [])));
      }
      next = { ...cur, entities: withEdited() };
    }
    const r = await this.solveSketchOutcome(next, this.doc.parameters);
    if (r.status === "solved") next = { ...next, entities: r.entities };
    else if (r.status === "failed") {
      // Refused: nothing is committed (the written geometry and the new lock
      // go together or not at all), and the reason is said. See refusedDim.
      // the new dimension as it sits in the solved list (upsertDrivingDim
      // hands back a copy with its id), so it is never named as its own reason
      const edited = (dim ? (next.constraints ?? []).at(-1) : direct) ?? undefined;
      const prev = edited && isDimConstraint(edited)
        ? (cur.constraints ?? []).find((k) => isDimConstraint(k) && edited && k.id === (edited as { id?: string }).id)
        : undefined;
      // one offer per typed value: a retry that is still refused only says why
      const refused = await this.refusedDim(cur, next, edited, r.blamed, prev && isDimConstraint(prev) ? prev.value : undefined, !drop);
      if (this.doc.features.find((x) => x.id === sketchId) !== stored) delete refused.offer;
      this.warnRefused(refused, (d) => this.setSketchDimension(sketchId, entityIndex, field, mm, d));
      return;
    } else if (r.status === "unavailable" && direct && applyDrivingDimsDirect([e], [direct])) {
      // No solver on this machine (see directDims): the typed value has to go
      // into the geometry here, or it is recorded and never seen. The constraint
      // stays, so a working solver drives it properly later. Only when the
      // solver is ABSENT — after a solve that ran and failed, the same write
      // would move geometry to a size that solve just called inconsistent.
      next = { ...next, entities: withEdited() };
    }
    // The solve was awaited, so the document may have moved on: a plain mutate
    // (entity delete, undo) is not serialized on paramChain, and SketchMode can
    // have entered this very sketch. Same guard commitProjectionRefresh keeps —
    // applying `next` now would resurrect the pre-edit entities, or write the
    // document copy of a sketch that is open after all.
    if (this.doc.features.find((x) => x.id === sketchId) !== stored) return;
    if ((this.openSketchId?.() ?? null) === sketchId) return;
    this.mutate((d) => {
      const i = d.features.findIndex((x) => x.id === sketchId);
      // REPLACE the feature object — the delta wire protocol diffs by reference.
      if (i >= 0) d.features[i] = next;
    });
  }

  // --- a CLOSED sketch's dimensions, from the parameters panel's rows ---
  // (an open sketch's go to its session instead: SketchMode.commitPanelDim)

  /** A plain number typed into listed dimension `row` of closed sketch
   *  `sketchId`, canonical (mm, or degrees). A dimension a parameter holds
   *  keeps its parameter, now holding this number (setTargetValue's rule);
   *  any other is written the way its canvas label writes it. */
  setSketchDimValue(sketchId: string, row: SketchDimRow, value: number) {
    const f = this.closedSketch(sketchId);
    if (!f) return;
    const slot = this.sketchDimSlot(f, row, realEntitiesById(f, this.doc.parameters));
    const target = slot ? this.slotTarget(f, row, slot) : null;
    if (target && this.boundName(target)) {
      this.queueParamCommit((d) => params.commitFieldExpr(d, target, String(value), row.kind));
      return;
    }
    const ref = row.ref;
    if (ref.kind === "entity") {
      // by id, and by place for an entity saved before entities had ids
      const at = f.entities.findIndex((x) => x.id === ref.id);
      const i = at >= 0 ? at : f.entities[ref.index] && !f.entities[ref.index]!.id ? ref.index : -1;
      if (i >= 0) this.setSketchDimension(sketchId, i, ref.field, value);
      return;
    }
    this.paramChain = this.paramChain
      .then(() => this.commitSketchConstraintDim(sketchId, ref, value))
      .catch((e) => {
        console.error("sketch dimension edit failed:", e);
        this.onWarning?.(t("sketch.dimension.applyFailed"));
      });
  }

  /** A formula, or `name=formula`, typed into listed dimension `row` of
   *  closed sketch `sketchId`, spelled as units.storedDimExpr stores it. It
   *  binds where directDims.dimBindingFor says, a dimension nothing holds yet
   *  being locked in the same undo step as the re-solve. `accept` is the
   *  dimension's own rule about the value (units.dimValueOk: a length is
   *  positive), asked once the formula is evaluated. Returns an error or null. */
  setSketchDimExpr(sketchId: string, row: SketchDimRow, expr: string, accept: (value: number) => string | null): string | null {
    const f = this.closedSketch(sketchId);
    if (!f) return null;
    if (row.driven) return t("sketch.dimension.error.notEditable");
    const slot = this.sketchDimSlot(f, row, realEntitiesById(f, this.doc.parameters));
    if (!slot) return t("sketch.dimension.error.noExpression");
    const target = this.slotTarget(f, row, slot);
    const c = params.classifyExprInput(this.doc, expr, row.kind, target ? this.boundName(target) : null);
    if (!c.ok) return c.error;
    const refused = accept(c.value);
    if (refused) return refused;
    this.queueParamCommit((d) => {
      const tg = this.claimSketchSlot(d, sketchId, row);
      if (!tg) return;
      if (c.name) params.commitNamedFieldExpr(d, tg, c.name, c.expr, row.kind);
      else params.commitFieldExpr(d, tg, c.expr, row.kind);
    });
    return null;
  }

  /** Name listed dimension `row` of closed sketch `sketchId` (the panel's
   *  double-click on its label): it becomes a parameter by that name holding
   *  the value it has now, so nothing moves, or the parameter it has already
   *  is renamed. Only a dimension the user names becomes a parameter (decision
   *  B10); one nothing holds yet is locked in the same step. */
  nameSketchDim(sketchId: string, row: SketchDimRow, name: string): string | null {
    const f = this.closedSketch(sketchId);
    if (!f) return null;
    if (row.driven) return t("sketch.dimension.error.notEditable");
    const slot = this.sketchDimSlot(f, row, realEntitiesById(f, this.doc.parameters));
    if (!slot) return t("sketch.dimension.error.noExpression");
    const target = this.slotTarget(f, row, slot);
    const bound = target ? this.boundName(target) : null;
    if (bound === name) return null;
    if (bound) return this.renameParam(bound, name);
    // not defsOf, which would CREATE an empty table on the document to read it
    const bad = params.validateName(this.doc.paramDefs ?? {}, name);
    if (bad) return bad;
    // the constraint's own number when there is one: an X/Y distance keeps its
    // sign, and an unsolved sketch is not quietly moved to what it measures
    const held = slot.kind === "constraint" ? f.constraints?.[slot.at] : undefined;
    const expr = String(held && isDimConstraint(held) ? paramValueOfDim(held) : row.valueMm);
    this.queueParamCommit((d) => {
      const tg = this.claimSketchSlot(d, sketchId, row);
      if (tg) params.commitNamedFieldExpr(d, tg, name, expr, row.kind);
    });
    return null;
  }

  /** The parameter behind each listed dimension of closed sketch `sketchId`:
   *  asked once per listing, then of every row. A sketch no parameter drives,
   *  which is most of them, answers null for every row without looking; one
   *  that has some resolves its entities once, not once a row (a sketch of a
   *  few thousand lines lists as many rows). */
  sketchDimBindings(sketchId: string): (row: SketchDimRow) => { name: string; expr: string; value: number } | null {
    const f = this.closedSketch(sketchId);
    if (!f || !this.hasSketchParams(sketchId)) return () => null;
    const byId = realEntitiesById(f, this.doc.parameters);
    return (row) => {
      const slot = this.sketchDimSlot(f, row, byId);
      const target = slot ? this.slotTarget(f, row, slot) : null;
      return target && this.boundName(target) ? this.boundExpr(target) : null;
    };
  }

  /** Does any parameter drive a number of sketch `sketchId`? Asked without
   *  creating the table (see boundName). */
  hasSketchParams(sketchId: string): boolean {
    const defs = this.doc.paramDefs;
    return !!defs && Object.values(defs).some((d) => d.target !== undefined && d.target.kind !== "feature" && d.target.sketch === sketchId);
  }

  /** The parameter bound to `target`, asked without CREATING the table
   *  (params.defsOf adds an empty one to read it, and a document that has
   *  none must not gain one because a sketch was selected: migrate drops an
   *  empty table, so the file would change bytes for nothing). */
  private boundName(target: ParamTarget): string | null {
    return this.doc.paramDefs ? params.boundParam(this.doc, target) : null;
  }

  private closedSketch(id: string): Extract<Feature, { type: "sketch" }> | null {
    const f = this.doc.features.find((x): x is Extract<Feature, { type: "sketch" }> => x.type === "sketch" && x.id === id);
    return f ?? null;
  }

  /** Where listed dimension `row` of sketch `f` keeps a parameter: a
   *  constraint row is its own constraint, an entity badge is asked of
   *  directDims.dimBindingFor. Null when it cannot hold one: a reference
   *  dimension, a slot's length, an entity saved without an id to bind by.
   *  `byId` is the sketch's entities (realEntitiesById). */
  private sketchDimSlot(f: Extract<Feature, { type: "sketch" }>, row: SketchDimRow, byId: ReadonlyMap<string, ResolvedEntity>): DimBinding | null {
    const cons = f.constraints ?? [];
    const ref = row.ref;
    if (ref.kind === "constraint") {
      const at = rowConstraintAt(cons, ref);
      const c = cons[at];
      return c && !isDriven(c) ? { kind: "constraint", at } : null;
    }
    const e = byId.get(ref.id);
    // a lock holds what the entity measures NOW, which a queued commit may
    // find different from the number the row was drawn with
    const mm = e && listedDims(e).find((d) => d.field === ref.field)?.valueMm;
    return e && mm !== undefined ? dimBindingFor(cons, e, ref.field, mm) : null;
  }

  /** The target a slot is bound by today; null where nothing holds the
   *  dimension yet (a lock to add) or its constraint has no id to name. */
  private slotTarget(f: Extract<Feature, { type: "sketch" }>, row: SketchDimRow, slot: DimBinding): ParamTarget | null {
    if (slot.kind === "entity") return row.ref.kind === "entity" ? { kind: "entity", sketch: f.id, entity: row.ref.id, field: slot.field } : null;
    if (slot.kind === "lock") return null;
    const c = f.constraints?.[slot.at];
    return c && isDimConstraint(c) && c.id ? { kind: "constraint", sketch: f.id, constraint: c.id } : null;
  }

  /** The slot made real in draft `d`, inside a parameter commit, asked again of
   *  the draft (the document can have moved on while the commit queued): a
   *  lock's constraint added at the value the dimension measures, a constraint
   *  given an id. Returns the target to bind, or null when it is gone. */
  private claimSketchSlot(d: CadDocument, sketchId: string, row: SketchDimRow): ParamTarget | null {
    const f = d.features.find((x): x is Extract<Feature, { type: "sketch" }> => x.type === "sketch" && x.id === sketchId);
    const slot = f ? this.sketchDimSlot(f, row, realEntitiesById(f, d.parameters)) : null;
    if (!f || !slot) return null;
    if (slot.kind === "entity") return this.slotTarget(f, row, slot);
    if (slot.kind === "lock") {
      const id = newConstraintId();
      f.constraints = upsertDrivingDim(f.constraints ?? [], { ...slot.c, id } as SketchConstraint);
      return { kind: "constraint", sketch: sketchId, constraint: id };
    }
    let c = f.constraints?.[slot.at];
    // a Horizontal/Vertical on two points is the X/Y distance it holds at 0
    if (c?.type === "pointsHorizontal" || c?.type === "pointsVertical") c = f.constraints![slot.at] = alignmentAsDistance(c);
    if (!c || !isDimConstraint(c)) return null;
    c.id ??= newConstraintId();
    return { kind: "constraint", sketch: sketchId, constraint: c.id };
  }

  /** A number typed into a CONSTRAINT dimension of a closed sketch (a radius,
   *  an angle, a distance between two entities): retyped and re-solved the way
   *  commitSketchDimension does a badge, in one mutate. An offset keeps its
   *  side (numFields.dimValueFromParam). */
  private async commitSketchConstraintDim(sketchId: string, ref: Extract<SketchDimRow["ref"], { kind: "constraint" }>, value: number, drop?: SketchConstraint[]): Promise<void> {
    const stored = this.closedSketch(sketchId);
    if (!stored) return;
    // the snap offer's retry, as commitSketchDimension takes it
    const matched = drop ? this.matchDrop(stored, drop) : [];
    if (!matched) {
      this.onWarning?.(t("sketch.dimConflict.snap.stale"));
      return;
    }
    const cur = drop ? { ...stored, constraints: (stored.constraints ?? []).filter((k) => !matched.includes(k)) } : stored;
    const at = rowConstraintAt(cur.constraints ?? [], ref);
    const held = cur.constraints?.[at];
    // a Horizontal/Vertical on two points becomes the X/Y distance it held at 0
    const old = held?.type === "pointsHorizontal" || held?.type === "pointsVertical" ? alignmentAsDistance(held) : held;
    if (!old || !isDimConstraint(old) || isDriven(old)) return;
    const retyped = { ...old, value: dimValueFromParam(old, value) } as SketchConstraint;
    // a zero distance shown as an alignment (types.ts) is a distance now
    if ("alignment" in retyped) delete retyped.alignment;
    const constraints = (cur.constraints ?? []).map((c, i) => (i === at ? retyped : c));
    let next: Extract<Feature, { type: "sketch" }> = { ...cur, constraints };
    const r = await this.solveSketchOutcome(next, this.doc.parameters);
    if (r.status === "solved") next = { ...next, entities: r.entities };
    else if (r.status === "failed") {
      // one offer per typed value: a retry that is still refused only says why
      const refused = await this.refusedDim(cur, next, retyped, r.blamed, isDimConstraint(old) ? old.value : undefined, !drop);
      if (this.doc.features.find((x) => x.id === sketchId) !== stored) delete refused.offer;
      this.warnRefused(refused, (d) => {
        this.paramChain = this.paramChain
          .then(() => this.commitSketchConstraintDim(sketchId, ref, value, d))
          .catch((e) => {
            console.error("sketch dimension edit failed:", e);
            this.onWarning?.(t("sketch.dimension.applyFailed"));
          });
      });
      return;
    } else if (r.status === "unavailable") {
      // No solver (directDims): the one-entity dimensions are written into
      // the geometry, and only the entity that moved is re-serialized.
      const resolved = resolveRealEntities(cur, this.doc.parameters);
      const was = resolved.map((e) => JSON.stringify(e));
      if (applyDrivingDimsDirect(resolved, [retyped])) {
        next = { ...next, entities: cur.entities.map((e, j) => (JSON.stringify(resolved[j]) === was[j] ? e : toSketchEntity(resolved[j]!))) };
      }
    }
    // the same guard as commitSketchDimension: the solve was awaited
    if (this.doc.features.find((x) => x.id === sketchId) !== stored) return;
    if ((this.openSketchId?.() ?? null) === sketchId) return;
    this.mutate((d) => {
      const i = d.features.findIndex((x) => x.id === sketchId);
      if (i >= 0) d.features[i] = next;
    });
  }

  /** The shared commit tail: apply `fn`, keep the parameter invariant (bound
   *  field number == cached param value, but for an offset, which takes the
   *  value's magnitude and keeps its side: numFields.dimValueFromParam) across
   *  EVERY document edit — this also GCs model params whose dim or feature was
   *  just deleted and refreshes the derived `parameters` cache — then
   *  dirty/emit/rebuild. mutate() prepends the undo entry + redo clear + valve
   *  re-arm; a DERIVED commit (projection refresh) calls this directly because
   *  machine-derived state must never occupy an undo step, and its immediate
   *  rebuild is what closes the refresh loop (steady state: a quiet rebuild). */
  private applyDerived(fn: (doc: CadDocument) => void, immediate = true, keepClean = false, before?: CadDocument, derived = false) {
    // `keepClean`: a write that only re-expresses what the user already has (a
    // selector hardened from a point to a fingerprint, a fingerprint refreshed,
    // the up-to stamp) leaves a clean document clean. Opening an old document
    // used to mark it unsaved before the user touched anything. Unsaved, it is
    // simply offered again on the next open.
    // `derived`: the store's own follow-up to a build (a projection refresh, a
    // hardened selector, the up-to stamp), not anyone's edit: see emitDoc.
    const wasClean = !this.isDirty;
    fn(this.doc);
    pruneProvenance(this.doc);
    if (this.doc.paramDefs) this.applyRecompute(params.recompute(this.doc));
    restOnGrid(this.doc);
    // a user edit (mutate passes the undo snapshot): after the recompute, so an
    // offset driven by a parameter you changed counts as a changed target
    if (before) rearmUpToLevelNote(before, this.doc);
    if (!(keepClean && wasClean)) this.markDirty();
    this.emitDoc(derived);
    this.scheduleRebuild(immediate);
  }

  setParam(name: string, value: number) {
    void this.setParamExpr(name, String(value));
  }

  /** Set (or create) a parameter from an expression. Returns an error message
   *  to surface at the input, or null — the commit itself lands async via the
   *  cascade queue (validation is synchronous against the current document). */
  setParamExpr(name: string, expr: string, unit?: "mm" | "deg" | "count"): string | null {
    // validated as the kind the parameter IS, so a count refuses "5 mm" here
    // as it does over the agent's param.set
    const kind = unitKind(unit ?? params.defsOf(this.doc)[name]?.unit);
    const v = params.validateExpr(this.doc, name, expr, kind);
    if (!v.ok) return v.error;
    this.queueParamCommit((d) => params.commitParamExpr(d, name, expr, unit));
    return null;
  }

  /** Create a NEW user parameter (validates the name too). */
  addParam(name: string, expr: string, unit?: "mm" | "deg" | "count"): string | null {
    const bad = params.validateName(params.defsOf(this.doc), name);
    if (bad) return bad;
    return this.setParamExpr(name, expr, unit);
  }

  /** Classify raw dim expression input (incl. `name=expr`) for a (possibly
   *  not-yet-committed) binding without mutating anything — the sketch dim
   *  editor's pre-check. */
  classifyTargetExpr(boundName: string | null, pendingName: string | null, raw: string, kind: FieldKind): params.ExprInput {
    return params.classifyExprInput(this.doc, raw, kind, boundName, pendingName);
  }

  renameParam(from: string, to: string): string | null {
    const defs = params.defsOf(this.doc);
    if (!(from in defs)) return `no parameter "${from}"`;
    const bad = params.validateName(defs, to);
    if (bad) return bad;
    this.mutate((d) => void params.commitRenameParam(d, from, to));
    return null;
  }

  deleteParam(name: string): string | null {
    const blocked = params.deleteBlockers(this.doc, name);
    if (blocked) return blocked;
    this.mutate((d) => void params.commitDeleteParam(d, name));
    return null;
  }

  setParamComment(name: string, comment: string) {
    const def = params.defsOf(this.doc)[name];
    if (!def) return;
    this.mutate((d) => {
      const target = params.defsOf(d)[name];
      if (!target) return;
      if (comment) target.comment = comment;
      else delete target.comment;
    });
  }

  /** Commit raw user input into a parameter-drivable field as an EXPRESSION
   *  (canonical units — mm/deg; the edit surface converts plain display-unit
   *  numbers itself and uses setTargetValue). Supports Fusion's on-the-fly
   *  `name=expr` form, which names the field's model parameter. Returns an
   *  error or null. */
  setTargetExpr(target: ParamTarget, raw: string, kind: FieldKind): string | null {
    const bound = params.boundParam(this.doc, target);
    const c = params.classifyExprInput(this.doc, raw, kind, bound);
    if (!c.ok) return c.error;
    const range = fieldRangeError(this.doc, target, c.value) ?? refusesWrite(this.doc, target, c.value);
    if (range) return range;
    this.queueParamCommit((d) => {
      releaseFromGrid(d, target);
      if (c.name) params.commitNamedFieldExpr(d, target, c.name, c.expr, kind);
      else params.commitFieldExpr(d, target, c.expr, kind);
    });
    return null;
  }

  /** Commit a plain CANONICAL number into a field. A bound field keeps its
   *  model param (the expression becomes the literal — Fusion behavior); an
   *  unbound field is written directly, no param is created. A number that
   *  would only do harm (refusesWrite) is not written. */
  setTargetValue(target: ParamTarget, canonical: number, kind: FieldKind): void {
    if (refusesWrite(this.doc, target, canonical)) return;
    if (params.boundParam(this.doc, target)) {
      void this.setTargetExpr(target, String(canonical), kind);
    } else {
      this.mutate((d) => {
        releaseFromGrid(d, target);
        writeTarget(d, target, canonical);
      });
    }
  }

  /** The expression driving `target`, when a model param is bound to it. */
  boundExpr(target: ParamTarget): { name: string; expr: string; value: number; unit: ParamDef["unit"] } | null {
    const name = params.boundParam(this.doc, target);
    if (!name) return null;
    const def = params.defsOf(this.doc)[name]!;
    return { name, expr: def.expr, value: def.value, unit: def.unit };
  }

  /** True when `target` is driven by a non-literal expression (fx: fields —
   *  drag tools must not overwrite them). */
  isParamBound(target: ParamTarget): boolean {
    return params.isBound(this.doc, target);
  }

  /** Bindings recorded while a sketch was open (expression typed on a dim);
   *  applied in the SAME mutate as the feature commit so undo stays atomic.
   *  A binding that stopped validating (its param was deleted mid-edit) is
   *  dropped LOUDLY — the dim keeps its last value. */
  private applyBindings(d: CadDocument, bindings?: SketchBinding[]) {
    const applied: SketchBinding[] = [];
    for (const b of bindings ?? []) {
      // re-validate against the final doc — the dim/entity now exists in it
      const bound = params.boundParam(d, b.target);
      const nameBad = b.name && b.name !== bound ? params.validateName(params.defsOf(d), b.name) : null;
      const v = params.validateExpr(d, bound, b.expr, b.kind);
      if (!v.ok || nameBad) {
        this.onWarning?.(t("sketch.dimension.expressionDropped", { expr: `${b.name ? `${b.name}=` : ""}${b.expr}`, reason: nameBad ?? (v.ok ? "" : v.error) }));
        continue;
      }
      if (b.name) params.commitNamedFieldExpr(d, b.target, b.name, b.expr, b.kind);
      else params.commitFieldExpr(d, b.target, b.expr, b.kind);
      applied.push(b);
    }
    // Every binding is in, so every dN is: point the references at them. A
    // reference whose target has no parameter (the copy was deleted) keeps
    // naming the source's.
    for (const b of applied) {
      const own = b.refs?.length ? params.boundParam(d, b.target) : null;
      if (!own) continue;
      const def = params.defsOf(d)[own]!;
      for (const r of b.refs!) {
        const to = params.boundParam(d, r.target);
        if (to) def.expr = renameRefs(def.expr, r.name, to);
      }
    }
  }

  addFeature(feature: Feature, atIndex?: number, bindings?: SketchBinding[]) {
    // new features land at the rollback marker (mainstream MCAD), which then advances past it
    const at = atIndex ?? this.rollbackIndex;
    const made = this.withCapturedHidden(feature);
    this.mutate((d) => {
      // Inside the step, here and in the three below: mutate has taken its undo
      // snapshot by now, so that holds the timeline from BEFORE the step, and
      // the rebuild it starts after this reads the marker where it belongs.
      if (this.rollback !== null && at <= this.rollback) this.rollback += 1;
      d.features.splice(at, 0, made);
      this.applyBindings(d, bindings);
    }, true);
  }

  /** Copy sketch `srcId` onto `target` as a new sketch (right-click a sketch >
   *  Copy sketch to plane…). It lands where every new feature lands, at the
   *  rollback marker, which is also where the picked face exists. One undo
   *  step. Returns the new sketch's id, or null when there is no such sketch. */
  copySketchToPlane(srcId: string, target: SketchTarget): string | null {
    if (!this.doc.features.some((f) => f.id === srcId && f.type === "sketch")) return null;
    const id = this.nextId();
    const at = this.rollbackIndex;
    this.mutate((d) => {
      if (this.rollback !== null && at <= this.rollback) this.rollback += 1;
      copySketch(d, srcId, id, target, at);
    }, true);
    return id;
  }

  /** Move sketch `sketchId` `delta` mm along the normal of `from`, the plane it
   *  sits on now (right-click a sketch > Move sketch plane…). One undo step;
   *  see sketchPlaneEdits.moveSketchPlane for what it writes. The caller checks
   *  moveSketchPlaneBlocker first. */
  moveSketchPlane(sketchId: string, delta: number, from: PlaneDef): SketchPlaneMove | null {
    const at = this.doc.features.findIndex((f) => f.id === sketchId && f.type === "sketch");
    if (at < 0) return null;
    const datumId = this.nextId();
    // Decided before the edit, like addFeature: the rebuild the mutate starts
    // reads the marker, and a datum spliced in below it shifts the sketch up one.
    const shifts = !ownDatumOf(this.doc.features, sketchId) && this.rollback !== null && at < this.rollback;
    let out: SketchPlaneMove | null = null;
    this.mutate((d) => {
      if (shifts && this.rollback !== null) this.rollback += 1;
      out = moveSketchPlane(d, sketchId, delta, from, datumId);
    }, true);
    return out;
  }

  /** NOTE: a numeric field bound to a parameter is re-asserted by the recompute
   *  in mutate() — a patch that writes such a field simply won't stick. Route
   *  numeric edits through setTargetValue/setTargetExpr (drag-tool isBound
   *  guards land in the polish step of Tier 3.1). */
  updateFeature(id: string, patch: Partial<Feature>) {
    this.mutate((d) => {
      const i = d.features.findIndex((f) => f.id === id);
      if (i >= 0) d.features[i] = { ...d.features[i], ...patch } as Feature;
    });
  }

  /** Turn a feature's on/off flag (a helix sweep's `leftHand` or `flip`) on or
   *  off. Off DELETES the key rather than writing false: these flags are
   *  omitted when false, so a feature switched on and off again saves exactly
   *  as it did before. */
  setFeatureFlag(id: string, flag: "leftHand" | "flip", on: boolean) {
    this.mutate((d) => {
      const i = d.features.findIndex((f) => f.id === id);
      if (i < 0) return;
      const next = { ...d.features[i] } as Record<string, unknown>;
      if (on) next[flag] = true;
      else delete next[flag];
      d.features[i] = next as unknown as Feature;
    }, true); // a structural feature change, like clearUpToTarget — rebuild now
  }

  /** Drop an extrude / press-pull's up-to target and go back to a plain
   *  distance. Nothing else in the app could delete `upTo`/`upToPlane`, so a
   *  feature committed with "up to that face" was stuck with it — and taper,
   *  which the inspector hides while a target exists, was stuck out of reach
   *  with it (GH #41).
   *
   *  The keys are DELETED, not set to undefined: `hasUpToTarget` and the sidecar
   *  both read presence, and a key holding undefined is still a key to every
   *  `in`/Object.keys reader on the way to the wire.
   *
   *  A parameter bound to `upToOffset` is deleted along with the target. That
   *  removes a binding the USER authored, deliberately: the offset is illegal
   *  the moment the target goes (the sidecar refuses an offset with nothing to
   *  offset from), and leaving the def in place means the recompute inside this
   *  very mutate writes the orphan straight back. */
  clearUpToTarget(id: string) {
    const f = this.doc.features.find((x) => x.id === id);
    if (!f || !hasUpToTarget(f)) return;
    this.mutate((d) => {
      const i = d.features.findIndex((x) => x.id === id);
      if (i < 0) return;
      const next = { ...d.features[i] } as Feature & { upTo?: unknown; upToPlane?: unknown; upToRef?: unknown; upToOffset?: unknown; distance?: unknown };
      delete next.upTo;
      delete next.upToPlane;
      delete next.upToRef; // a point or line target (GH #41), the third kind
      delete next.upToOffset;
      // An up-to feature never read its distance, so it can legitimately be 0 —
      // and a plain extrude of 0 is refused by the sidecar. Give the user the
      // same depth a fresh extrude starts at rather than a red timeline chip.
      if (next.distance === undefined || next.distance === 0) next.distance = DEFAULT_EXTRUDE_DISTANCE;
      d.features[i] = next as Feature;
      const defs = d.paramDefs;
      if (!defs) return;
      for (const [name, def] of Object.entries(defs)) {
        const t = def.target;
        if (t?.kind === "feature" && t.feature === id && t.field === "upToOffset") delete defs[name];
      }
    }, true); // a structural feature change, like replaceFeature — rebuild now
  }

  /** Turn an extrude's Symmetric on or off. Off REMOVES the key rather than
   *  writing false, so an extrude that was never symmetric keeps its exact
   *  bytes (types.ts). Refused on an extrude with an up-to target, which the
   *  sidecar refuses alongside it. */
  setExtrudeSymmetric(id: string, on: boolean) {
    const f = this.doc.features.find((x) => x.id === id);
    if (f?.type !== "extrude" || hasUpToTarget(f)) return;
    if ((f.symmetric === true) === on) return;
    this.mutate((d) => {
      const i = d.features.findIndex((x) => x.id === id);
      if (i < 0) return;
      const next = { ...d.features[i] } as Extract<Feature, { type: "extrude" }>;
      if (on) next.symmetric = true;
      else delete next.symmetric;
      d.features[i] = next;
    }, true);
  }

  /** Start an extrude on its sketch plane again: drop the object it starts from
   *  (GH #41). The start offset stays, measured from the sketch from now on,
   *  which is what it meant before an object was picked. The key is DELETED,
   *  like an up-to target's, so the feature goes back to its exact bytes. */
  clearExtrudeStart(id: string) {
    const f = this.doc.features.find((x) => x.id === id);
    if (f?.type !== "extrude" || f.startFrom === undefined) return;
    this.mutate((d) => {
      const i = d.features.findIndex((x) => x.id === id);
      if (i < 0) return;
      const next = { ...d.features[i] } as Extract<Feature, { type: "extrude" }>;
      delete next.startFrom;
      d.features[i] = next;
    }, true);
  }

  /** `regionCarry`, from a sketch edit: the area references of the extrudes
  /** `regionCarry`, from a sketch edit: the area references of the extrudes
   *  on that sketch it had to re-point (applyRegionCarry). `pointCarry`: what
   *  it renamed (a shape exploded or trimmed, a polygon's sides renumbered),
   *  for the extrudes anywhere that start from or run up to one of its points
   *  or lines (applyPointCarry). `trimmed`: the curves it trimmed, for the
   *  projections of them (applyTrimmedProjections). */
  replaceFeature(id: string, feature: Feature, bindings?: SketchBinding[], regionCarry?: RegionCarry, pointCarry?: PointCarry, trimmed?: readonly string[]) {
    if (!this.doc.features.some((f) => f.id === id)) {
      // The feature was deleted while its tool was open (the timeline and the
      // browser still allow that). There is nothing to write the edit to, and
      // it used to vanish without a word, behind an undo step that undid
      // nothing. The rebuild is the one the tool left to this commit: it has
      // ended its preview without one.
      this.onWarning?.(t("status.editTargetGone"));
      this.scheduleRebuild(true);
      return;
    }
    this.mutate((d) => {
      const i = d.features.findIndex((f) => f.id === id);
      if (i >= 0) d.features[i] = feature;
      this.applyBindings(d, bindings);
      if (regionCarry) applyRegionCarry(d, id, regionCarry);
      if (pointCarry) applyPointCarry(d, id, pointCarry);
      if (trimmed?.length) applyTrimmedProjections(d, id, trimmed);
    }, true);
  }

  /** next unused feature id (f1, f2, ...), never one this document has used
   *  since it was opened or made (see `idFloor`) */
  nextId(): string {
    return nextFeatureId(this.doc.features, this.idFloor);
  }

  /** The highest fN this document has held since it was opened or made, the
   *  undo and redo history included: a deleted or undone feature's id is never
   *  handed to a different feature in the same session. Not saved, so the file
   *  format is unchanged: after a reopen the ids of features that are gone can
   *  come back. An agent's draft allocates past it too (OpContext.idFloor). */
  private idFloor = 0;
  get featureIdFloor(): number {
    return this.idFloor;
  }

  removeFeature(id: string) {
    const planes = this.buildState.result?.planes;
    this.mutate((d) => {
      const idx = d.features.findIndex((f) => f.id === id);
      if (this.rollback !== null && idx >= 0 && idx < this.rollback) this.rollback -= 1;
      this.suppressed.delete(id);
      deleteKeepingSketches(d, id, planes);
    }, true);
  }

  // --- timeline: rollback marker, suppress, reorder ---
  /** number of features built (features[0..rollbackIndex-1] are active). */
  get rollbackIndex(): number {
    return this.rollback ?? this.doc.features.length;
  }
  isSuppressed(id: string): boolean {
    return this.suppressed.has(id);
  }
  /** roll the model back/forward to build only the first `i` features. */
  setRollback(i: number) {
    const n = this.doc.features.length;
    const next = i >= n ? null : Math.max(0, i);
    // the marker is saved in the file (toObject), so a move is an unsaved change
    if (next !== this.rollback) {
      this.rollback = next;
      this.carryRollback();
      this.markDirty();
    }
    this.emitDoc();
    this.scheduleRebuild(true);
  }
  /** A marker move is not an undo step, so it is not an undo's to take back:
   *  the move is made in every undo and redo snapshot too, each in its own
   *  numbering. The marker stays between the same two features, and a feature
   *  a snapshot holds that is gone from the document keeps the side it had. */
  private carryRollback() {
    const at = this.rollback;
    const now = new Map(this.doc.features.map((f, i) => [f.id, i]));
    for (const e of [...this.undoStack, ...this.redoStack]) {
      if (at === null) {
        e.timeline.rollback = null;
        continue;
      }
      // as the snapshot numbers them: one past the last feature still built,
      // and the first feature rolled past
      let lo = 0;
      let hi = e.doc.features.length;
      e.doc.features.forEach((f, i) => {
        const j = now.get(f.id);
        if (j === undefined) return;
        if (j < at) lo = Math.max(lo, i + 1);
        else hi = Math.min(hi, i);
      });
      const had = e.timeline.rollback ?? e.doc.features.length;
      // (a reorder between the two can put them the other way round)
      e.timeline.rollback = lo > hi ? hi : Math.min(Math.max(had, lo), hi);
    }
  }
  /** skip/unskip a feature on rebuild without deleting it. */
  toggleSuppress(id: string) {
    const on = !this.suppressed.has(id);
    if (on) this.suppressed.add(id);
    else this.suppressed.delete(id);
    // Not an undo step either: it holds in every snapshot that has the feature.
    for (const e of [...this.undoStack, ...this.redoStack]) {
      if (!e.doc.features.some((f) => f.id === id)) continue;
      if (on) e.timeline.suppressed.add(id);
      else e.timeline.suppressed.delete(id);
    }
    this.markDirty();
    this.emitDoc();
    this.scheduleRebuild(true);
  }

  // --- live preview (un-committed feature, e.g. a fillet being dragged) ---
  /** Show `feature` appended to the built tree without recording undo or marking
   *  dirty. Pass null to clear it (reverts to the committed model). Rebuilds
   *  immediately and coalesces in-flight requests so a drag stays live (no
   *  debounce wait) without flooding OCCT. */
  setPreview(feature: Feature | null) {
    // stamped like the commit will be, or a loft's or thicken's preview would
    // join a hidden body the committed feature then leaves alone
    this.preview = feature && this.withCapturedHidden(feature);
    this.scheduleRebuild(true);
  }

  /** `feature` with the bodies hidden right now stamped on it, when it is a
   *  revolve, loft, sweep or thicken without them: those leave alone the bodies
   *  hidden when they are made, like an extrude (whose tool stamps its own,
   *  edits included). Stamped in the store, which every tool's preview and
   *  commit reach, so no tool can forget it; a set already there is kept. */
  private withCapturedHidden(feature: Feature): Feature {
    if (!CAPTURES_HIDDEN.has(feature.type) || "hiddenBodies" in feature) return feature;
    return { ...feature, hiddenBodies: this.hiddenBodyIds() } as Feature;
  }
  /** true while an un-committed live-preview feature is appended to rebuilds
   *  (its transient failures must not toast). */
  get hasPreview(): boolean {
    return this.preview !== null || this.editPreview !== null;
  }

  // --- roll-to-position edit preview (re-opening a committed feature) ---
  /** While editing feature `id`, rebuilds see the timeline truncated to just
   *  BEFORE that feature plus the live edited version — the committed mesh has
   *  already consumed e.g. a fillet's member edges, so only the rolled-back
   *  model exposes them for highlighting/toggling. Later features are
   *  temporarily hidden for the duration of the edit (the tool's prompt says
   *  so). Never recorded in undo; commit goes through replaceFeature. */
  private editPreview: { id: string; feature: Feature | null } | null = null;
  beginEditPreview(id: string) {
    this.editPreview = { id, feature: null };
    this.scheduleRebuild(true);
  }
  setEditPreview(feature: Feature | null) {
    if (!this.editPreview) return;
    this.editPreview = { id: this.editPreview.id, feature };
    this.scheduleRebuild(true);
  }
  endEditPreview(rebuild = true) {
    if (!this.editPreview) return;
    this.editPreview = null;
    if (rebuild) this.scheduleRebuild(true);
  }
  get editPreviewId(): string | null {
    return this.editPreview?.id ?? null;
  }
  /** reorder: move feature `id` to position `toIndex` in the timeline. */
  moveFeature(id: string, toIndex: number) {
    this.mutate((d) => {
      const from = d.features.findIndex((f) => f.id === id);
      if (from < 0) return;
      const [f] = d.features.splice(from, 1);
      if (!f) return;
      d.features.splice(Math.max(0, Math.min(d.features.length, toIndex)), 0, f);
    }, true);
  }

  // --- canvases (reference images; document/canvas.ts) ---
  /** The document's canvases, in the order they were inserted. */
  get canvases(): readonly CanvasRef[] {
    return this.doc.canvases ?? [];
  }
  canvas(id: string): CanvasRef | undefined {
    return this.doc.canvases?.find((c) => c.id === id);
  }
  /** A canvas edit is an undo step like any other, and NEVER a rebuild: a
   *  canvas is display only, it is not in what is built (effectiveDoc), so
   *  rebuilding for one would spend a sidecar round trip to get back exactly the
   *  model already on screen. */
  private mutateCanvases(fn: (list: CanvasRef[]) => CanvasRef[] | void) {
    this.pushUndo();
    this.redoStack = [];
    const list = this.doc.canvases ? [...this.doc.canvases] : [];
    const next = fn(list) ?? list;
    if (next.length) this.doc.canvases = next;
    else delete this.doc.canvases;
    this.markDirty();
    this.emitDoc();
  }
  /** Add a canvas as an undo step. The handle it returns is what
   *  withdrawCanvas needs to take the insert back without a trace. */
  addCanvas(c: CanvasRef): CanvasInsert {
    const wasDirty = this.isDirty;
    this.mutateCanvases((list) => void list.push(structuredClone(c)));
    return { addedAt: this.undoStack[this.undoStack.length - 1]!, wasDirty };
  }
  /** Take back a canvas this session just inserted (its editor was
   *  cancelled), as if it had never been inserted: out of the document with no
   *  undo step of its own, and out of every undo and redo snapshot taken since,
   *  the way withdrawFeature takes back a cancelled feature. A document that
   *  was clean before the insert, with nothing done since, is clean again.
   *  False when the insert's snapshot has left the undo stack (the cap), and
   *  the caller then removes the canvas as an ordinary step. */
  withdrawCanvas(id: string, ins: CanvasInsert): boolean {
    const at = this.undoStack.indexOf(ins.addedAt);
    if (at < 0 || !this.canvas(id)) return false;
    const strip = (d: CadDocument) => {
      if (!d.canvases) return;
      d.canvases = d.canvases.filter((c) => c.id !== id);
      if (!d.canvases.length) delete d.canvases;
    };
    const last = at === this.undoStack.length - 1;
    this.undoStack.splice(at, 1);
    for (const e of this.undoStack.slice(at)) strip(e.doc);
    for (const e of this.redoStack) strip(e.doc);
    strip(this.doc);
    if (last && !ins.wasDirty) {
      this.isDirty = false;
      this.emitMeta();
    } else this.markDirty();
    this.emitDoc();
    return true;
  }
  /** Patch canvas `id`. A key set to undefined in `patch` is removed (a flag
   *  turned off is absent, never `false`, so files stay clean). A patch that
   *  changes nothing records nothing. */
  updateCanvas(id: string, patch: CanvasPatch) {
    const cur = this.canvas(id);
    if (!cur) return;
    const next = { ...cur, ...structuredClone(patch) } as Record<string, unknown>;
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    if (sameValue(next, cur)) return;
    this.mutateCanvases((list) => list.map((c) => (c.id === id ? (next as unknown as CanvasRef) : c)));
  }
  removeCanvas(id: string) {
    if (!this.canvas(id)) return;
    this.mutateCanvases((list) => list.filter((c) => c.id !== id));
  }

  /** Write where face canvases' faces were last found into their cached
   *  `plane` (canvasTool.refreshFacePlanes). Derived from the build, like a
   *  selector refresh: no undo step, no rebuild, and a clean document stays
   *  clean, so opening a file never marks it unsaved by itself. What it buys is
   *  a reopened document drawing the canvas in the right place before its
   *  first build, and a face that later goes missing leaving the canvas where
   *  it last was rather than where it was inserted. */
  setCanvasPlaneCaches(planes: ReadonlyMap<string, PlaneDef>) {
    const list = this.doc.canvases;
    if (!list) return;
    let changed = false;
    const next = list.map((c) => {
      const p = planes.get(c.id);
      if (!p || !c.face || sameValue(c.plane, p)) return c;
      changed = true;
      return { ...c, plane: structuredClone(p) };
    });
    if (!changed) return;
    this.doc.canvases = next;
    // derived: the document brought up to date with its own build, not an
    // edit, so an agent holding this generation is not made stale by it
    this.emitDoc(true);
  }

  /** True when two documents differ in nothing the build reads, so stepping
   *  between them (an undo of a canvas edit) needs no rebuild. Compared on the
   *  build's own inputs rather than tracked per step, because a derived commit
   *  (a selector upgrade) can land between a canvas edit and its undo without
   *  an undo step of its own. */
  private sameBuildInputs(a: CadDocument, b: CadDocument): boolean {
    return sameValue(a.features, b.features) && sameValue(a.parameters, b.parameters) && sameValue(a.paramDefs ?? null, b.paramDefs ?? null);
  }

  // --- undo / redo ---
  undo() {
    const prev = this.undoStack.pop();
    if (!prev) return;
    const was = this.doc;
    this.redoStack.push({ doc: clone(this.doc), meta: prev.meta, timeline: this.timelineNow() });
    this.doc = prev.doc;
    const retimed = this.restoreTimeline(prev.timeline);
    this.rearmProjectionValve();
    this.markDirty();
    this.emitDoc();
    if (retimed || !this.sameBuildInputs(was, prev.doc)) this.scheduleRebuild(true);
  }
  redo() {
    const next = this.redoStack.pop();
    if (!next) return;
    const was = this.doc;
    this.pushUndo(next.meta);
    this.doc = next.doc;
    const retimed = this.restoreTimeline(next.timeline);
    this.rearmProjectionValve();
    this.markDirty();
    this.emitDoc();
    if (retimed || !this.sameBuildInputs(was, next.doc)) this.scheduleRebuild(true);
  }
  get canUndo() {
    return this.undoStack.length > 0;
  }
  get canRedo() {
    return this.redoStack.length > 0;
  }
  /** What the next undo would take back, or null when there is nothing. */
  peekUndo(): UndoMeta | null {
    return this.undoStack[this.undoStack.length - 1]?.meta ?? null;
  }
  /** What the next redo would put back, or null when there is nothing. */
  peekRedo(): UndoMeta | null {
    return this.redoStack[this.redoStack.length - 1]?.meta ?? null;
  }
  /** The next `n` undo steps, the one an undo takes back first. Fewer when the
   *  history is shorter. */
  undoHistory(n: number): UndoMeta[] {
    return this.undoStack.slice(-n).reverse().map((e) => e.meta);
  }
  /** The next `n` redo steps, the one a redo puts back first. */
  redoHistory(n: number): UndoMeta[] {
    return this.redoStack.slice(-n).reverse().map((e) => e.meta);
  }

  /** Take back `step`, a transaction's own commit, as if it had never been
   *  offered: undone, and NOT left on the redo stack (an agent batch reverted
   *  because it broke a feature is not something to redo). Only while `step`
   *  is still the latest undo step; once anything has been done on top of it,
   *  undoing would take that back instead, so this refuses and returns false. */
  undoAndForget(step: UndoStep): boolean {
    if (this.undoStack[this.undoStack.length - 1] !== step) return false;
    this.undo();
    this.redoStack.pop();
    return true;
  }

  // --- ViewCube side redefinitions (don't affect geometry, so no rebuild) ---
  /** the current per-side overrides (live object on the document; treat as read-only). */
  get viewOverrides(): Partial<Record<ViewCubeSide, ViewOverride>> {
    return this.doc.viewOverrides ?? {};
  }
  /** redefine a cube side from a model face (null clears it). Records undo, marks
   *  dirty + emits doc-change so the titlebar and listeners update. No rebuild:
   *  overrides don't affect geometry (effectiveDoc ignores them). */
  setViewOverride(side: ViewCubeSide, override: ViewOverride | null) {
    this.pushUndo();
    this.redoStack = [];
    if (override) {
      (this.doc.viewOverrides ??= {})[side] = override;
    } else if (this.doc.viewOverrides) {
      delete this.doc.viewOverrides[side];
      if (Object.keys(this.doc.viewOverrides).length === 0) delete this.doc.viewOverrides;
    }
    this.markDirty();
    this.emitDoc();
  }

  // --- sketch visibility overrides (explicit show/hide; no geometry effect) ---
  /** explicit show/hide override for a sketch, or undefined if the user hasn't set one. */
  sketchVisibilityOverride(id: string): boolean | undefined {
    return this.sketchVis.get(id);
  }
  /** set an explicit show/hide override for a sketch (persisted with the document). */
  setSketchVisibility(id: string, visible: boolean) {
    this.sketchVis.set(id, visible);
    this.markDirty();
  }

  /** Show/hide several sketches in one step (the Browser's Sketches-folder
   *  header eye toggle): apply every change, then mark dirty once. Unlike
   *  setBodiesVisibility there's no rebuild to consider — sketch visibility
   *  is display-only and nothing reads it as a geometry input. */
  setSketchesVisibility(vis: Map<string, boolean>) {
    let changed = false;
    for (const [id, visible] of vis) {
      if (this.sketchVis.get(id) === visible) continue;
      this.sketchVis.set(id, visible);
      changed = true;
    }
    if (changed) this.markDirty();
  }

  // --- body visibility overrides (explicit show/hide; no geometry effect — just a
  // re-render that filters the hidden body's faces out of the mesh, MCAD-style) ---
  /** explicit show/hide override for a body, or undefined if unset. */
  bodyVisibilityOverride(id: string): boolean | undefined {
    return this.bodyVis.get(id);
  }
  /** true unless the user has hidden this body (bodies default to visible). */
  isBodyVisible(id: string): boolean {
    return this.bodyVis.get(id) ?? true;
  }
  /** show/hide a body; re-emits the build so the viewport re-renders (no rebuild). */
  setBodyVisibility(id: string, visible: boolean) {
    this.setBodiesVisibility(new Map([[id, visible]]));
  }

  /** Show/hide several bodies in one step (Isolate / Show all): apply every
   *  change, then re-emit ONCE — per-body emits would re-render the whole model
   *  N times (each emit runs setModel's visibility-only fast path, which
   *  re-runs the flush-seam pass only when a body went HIDDEN -> VISIBLE, so a
   *  body shown again gets its own seams recomputed, but a hide-only batch
   *  like Isolate stays a flag flip — see viewport.ts's setModel). No-op
   *  entries are skipped; a call that changes nothing doesn't emit or dirty
   *  the document. */
  setBodiesVisibility(vis: Map<string, boolean>) {
    let changed = false;
    for (const [id, visible] of vis) {
      if ((this.bodyVis.get(id) ?? true) === visible) continue;
      this.bodyVis.set(id, visible);
      changed = true;
    }
    if (!changed) return;
    this.markDirty();
    this.emitBuild();
    // With captured-visibility semantics (every extrude carries hiddenBodies),
    // an eye toggle is PURE DISPLAY — no rebuild. Only a legacy feature still
    // gated by the live map (loaded before stamping existed, in-memory) makes
    // visibility a geometry input worth a rebuild.
    const legacy = this.doc.features.some(
      (f) => f.type === "extrude" && !("hiddenBodies" in f),
    );
    if (legacy) this.scheduleRebuild(true);
  }

  /** Body ids currently hidden by the user — captured into new boolean
   *  features so later eye toggles can't rewrite what a cut touched. */
  hiddenBodyIds(): string[] {
    return [...this.bodyVis.entries()].filter(([, v]) => v === false).map(([k]) => k);
  }

  // --- construction-plane visibility overrides (display-only; datum planes are
  // synced to the viewport client-side, so a toggle just re-syncs the quads — no
  // rebuild and no emitBuild, the caller re-syncs the planes + refreshes the tree) ---
  /** true unless the user has hidden this construction plane (planes default to visible). */
  isPlaneVisible(id: string): boolean {
    return this.planeVis.get(id) ?? true;
  }
  /** show/hide a construction plane (persisted with the document). */
  setPlaneVisibility(id: string, visible: boolean) {
    this.planeVis.set(id, visible);
    this.markDirty();
  }

  // --- body name overrides (display-only; no geometry effect) -----------------
  /** The name a body is shown by when it is not its built name, or undefined
   *  (→ use the rebuilt name). The user's own rename wins. Failing that, a
   *  piece a split made of a body the user renamed is shown as "<that rename>
   *  (n)": the build says which body each piece came from (`pieceOf`), so the
   *  name is derived afresh every build. The split tool used to WRITE those
   *  names as renames, and a rename is keyed on a positional id: an edit that
   *  made fewer pieces, or an undo, left "Skjermdeksel (2)" on whatever body
   *  took the id next, a redo lost them, and after a reopen nothing knew to
   *  take them off. */
  bodyName(id: string): string | undefined {
    const pieces = this.pieceIndex();
    return displayBodyName(id, (b) => this.bodyNames.get(b), (b) => pieces.get(b));
  }
  private pieceMemo: { result: RebuildResult | null; map: Map<string, [string, number]> } = { result: null, map: new Map() };
  /** id → pieceOf for the last build, rebuilt only when the result changes:
   *  bodyName runs once per Browser row. */
  private pieceIndex(): Map<string, [string, number]> {
    const result = this.build.result ?? null;
    if (this.pieceMemo.result !== result) {
      const map = new Map<string, [string, number]>();
      for (const b of result?.bodies ?? []) if (b.pieceOf) map.set(b.id, b.pieceOf);
      this.pieceMemo = { result, map };
    }
    return this.pieceMemo.map;
  }
  /** `bodies` under the names the Browser shows them by, for filling an error's
   *  `{body}` slot (featureErrorText). The sidecar only knows a body's BUILT
   *  name — an import's product name — so an error about "Skjermdeksel" used to
   *  name the body by a string that appears nowhere on screen. */
  namedBodies(bodies: readonly { id: string; name: string }[] | undefined): { id: string; name: string }[] {
    return (bodies ?? []).map((b) => ({ id: b.id, name: this.bodyName(b.id) ?? b.name }));
  }
  /** rename a body (display-only override; blank clears it). Re-emits the build so
   *  the tree updates without a geometry rebuild — names don't affect geometry. */
  setBodyName(id: string, name: string) {
    const n = name.trim();
    if (n) this.bodyNames.set(id, n);
    else this.bodyNames.delete(id);
    this.markDirty();
    this.emitBuild();
  }
  /** delete a body by appending a removeBody feature at the END of the timeline
   *  (so it operates on the final body list). Undoable like any feature. */
  removeBody(bodyId: string) {
    const feat: Feature = { id: this.nextId(), type: "removeBody", bodies: [bodyId] };
    this.addFeature(feat, this.doc.features.length);
  }

  /** split a body into one body per disjoint solid, as a `separate` feature at
   *  the END of the timeline (like removeBody, so it acts on the final body list
   *  and appends its new bodies after every existing one). Undoable. */
  separateBody(bodyId: string) {
    const feat: Feature = { id: this.nextId(), type: "separate", body: bodyId };
    this.addFeature(feat, this.doc.features.length);
  }

  /** fuse each body's solids into one, as one `mergeSolids` feature per body
   *  at the END of the timeline, in the order given (like separateBody, so
   *  they act on the final body list). Each body keeps its id and its place,
   *  so no body id moves; the merges are ONE undo step, as they were one
   *  click. Appended past every feature, so the rollback marker (null, or
   *  before the end) never moves, which is all addFeature would add here. */
  mergeSolids(bodyIds: readonly string[]) {
    if (bodyIds.length === 0) return;
    this.mutate((d) => {
      for (const body of bodyIds) d.features.push({ id: this.nextId(), type: "mergeSolids", body });
    }, true);
  }

  // --- color palette + per-body color (multi-color; display + export metadata) -
  /** the project's filament palette (≤4 slots map to U1 toolheads). */
  get colorPalette(): { name: string; color: string; material?: string }[] {
    return this.palette;
  }
  /** true when the palette is still the untouched default — lets the printer-sync
   *  UI skip its "overwrite?" confirmation when there's nothing to lose. */
  paletteIsDefault(): boolean {
    return (
      this.palette.length === DEFAULT_PALETTE.length &&
      this.palette.every((s, i) => {
        const d = DEFAULT_PALETTE[i];
        return d !== undefined && s.name === d.name && s.color === d.color && !s.material;
      })
    );
  }
  /** edit a palette slot's name and/or hex color; re-emits for a live repaint. */
  setPaletteSlot(i: number, patch: { name?: string; color?: string; material?: string }) {
    if (i < 0 || i >= this.palette.length) return;
    const cur = this.palette[i];
    if (!cur) return;
    this.palette[i] = { ...cur, ...patch };
    this.markDirty();
    this.emitBuild();
  }
  /** Replace slots from the printer's loaded filaments (name/color/material),
   *  by index, in ONE emit. Empty entries (undefined) leave that slot untouched
   *  — an unloaded toolhead shouldn't blank a slot. */
  applyFilamentSync(slots: ({ name: string; color: string; material?: string } | undefined)[]) {
    let changed = false;
    slots.forEach((s, i) => {
      if (!s || i >= this.palette.length) return;
      this.palette[i] = { ...this.palette[i], ...s };
      changed = true;
    });
    if (!changed) return;
    this.markDirty();
    this.emitBuild();
  }
  // --- body appearance (display and render only; appearance/presets.ts) ---
  /** a body's appearance, or undefined (→ its print colour, default plastic) */
  bodyAppearance(id: string): BodyAppearance | undefined {
    return this.doc.bodyAppearance?.[id];
  }
  /** every body's appearance (body id → appearance); empty when none is set */
  get bodyAppearances(): Readonly<Record<string, BodyAppearance>> {
    return this.doc.bodyAppearance ?? {};
  }
  /** Give `ids` one appearance (null clears it) as ONE undo step, and never a
   *  rebuild: appearance is not in what is built (effectiveDoc), so undo of it
   *  only emits the document change, as it does for a canvas. A change that
   *  changes nothing records nothing. */
  setBodyAppearance(ids: readonly string[], a: BodyAppearance | null) {
    const cur = this.doc.bodyAppearance ?? {};
    if (!ids.length || ids.every((id) => sameValue(cur[id] ?? null, a))) return;
    this.pushUndo();
    this.redoStack = [];
    const next = { ...cur };
    for (const id of ids) {
      if (a) next[id] = structuredClone(a);
      else delete next[id];
    }
    if (Object.keys(next).length) this.doc.bodyAppearance = next;
    else delete this.doc.bodyAppearance;
    this.markDirty();
    this.emitDoc();
  }

  /** the palette slot assigned to a body, or undefined (→ default shade). */
  bodyColorSlot(id: string): number | undefined {
    return this.bodyColors.get(id);
  }
  /** assign a body to a palette slot (null clears it); display-only re-emit. */
  setBodyColorSlot(id: string, slot: number | null) {
    if (slot == null) this.bodyColors.delete(id);
    else this.bodyColors.set(id, slot);
    this.markDirty();
    this.emitBuild();
  }
  /** Give the bodies an inserted part builds the colours it brought: `slots`
   *  is tree node → palette slot, for the `import` feature `featureId` with
   *  geometry `geom`. Placed at once on the build on screen, in ONE emit, and
   *  kept in line with every build after; see `carried`. */
  carryBodyColors(featureId: string, geom: string, slots: ReadonlyMap<number, number>) {
    if (!slots.size) return;
    this.carried.set(featureId, { geom, slots: new Map(slots), placed: new Map() });
    if (!this.placeCarriedColors()) return;
    this.markDirty();
    this.emitBuild();
  }
  /** Colours an inserted part brought (Insert > Part from File), held by the
   *  feature that brought them instead of written once and left behind. Body
   *  ids are positional, so a slot written on "body2" stays on whatever body is
   *  body2 next: undoing an insert put its colours on the next bodies the user
   *  made, on screen and in a colored 3MF. These go on the bodies the feature
   *  builds, found by tree node (a body's nodeRef), and come off whenever it no
   *  longer builds them (undone, deleted, suppressed, rolled past, or its bodies
   *  renumbered). Coming off keeps whatever the user had changed each one to,
   *  None included, so a redo brings that back. Matched on the feature's
   *  geometry as well as its id, because a freed feature id is handed out again.
   *
   *  Session state: a reopened document holds them as ordinary colours, and
   *  load() and newDocument() forget them before the overlay is replaced. */
  private carried = new Map<string, { geom: string; slots: Map<number, number>; placed: Map<string, number> }>();
  /** Bring every carried colour in line with the build on screen (placed: body
   *  id → node). True when the overlay changed. Runs on every document change
   *  (emitDoc), so an undo takes them off before anything can save them, and on
   *  every settled build, which is when renumbered or returning bodies are
   *  known. Everything is taken off before anything is put down, so two bodies
   *  that traded ids cannot overwrite each other. */
  private placeCarriedColors(): boolean {
    if (!this.carried.size) return false;
    let changed = false;
    const wanted = new Map<string, Map<string, number>>();
    for (const [featureId, c] of this.carried) {
      const want = new Map<string, number>();
      const f = this.doc.features.find((x) => x.id === featureId);
      if (f?.type === "import" && f.geom === c.geom) {
        const prefix = `${featureId}/`;
        for (const b of this.build.result?.bodies ?? []) {
          if (!b.nodeRef?.startsWith(prefix)) continue;
          const node = Number(b.nodeRef.slice(prefix.length));
          if (c.slots.has(node)) want.set(b.id, node);
        }
      }
      wanted.set(featureId, want);
      for (const [body, node] of c.placed) {
        if (want.get(body) === node) continue;
        const now = this.bodyColors.get(body);
        if (now === undefined) c.slots.delete(node);
        else c.slots.set(node, now);
        this.bodyColors.delete(body);
        c.placed.delete(body);
        changed = true;
      }
    }
    for (const [featureId, c] of this.carried) {
      for (const [body, node] of wanted.get(featureId) ?? []) {
        const slot = c.slots.get(node);
        if (c.placed.has(body) || slot === undefined) continue;
        this.bodyColors.set(body, slot);
        c.placed.set(body, node);
        changed = true;
      }
    }
    return changed;
  }
  /** body id → palette-slot index, as a plain object. For the colored-3MF export
   *  call, which must thread these side-maps explicitly (they never travel inside
   *  `document`). */
  bodyColorsMap(): Record<string, number> {
    return Object.fromEntries(this.bodyColors.entries());
  }
  /** body id → the name the Browser shows, for every built body shown under
   *  something other than its built name. Exports thread this through so files,
   *  products and objects carry the names on screen, a split piece's derived
   *  "Bracket (2)" included, which bodyNamesMap (the user's own renames) lacks. */
  shownBodyNames(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const b of this.build.result?.bodies ?? []) {
      const name = this.bodyName(b.id);
      if (name !== undefined) out[b.id] = name;
    }
    return out;
  }
  /** body id → the user's own display-name override, as a plain object. */
  bodyNamesMap(): Record<string, string> {
    return Object.fromEntries(this.bodyNames.entries());
  }

  // --- serialization ---
  /** The full persistable session as a plain object — everything toJSON()
   *  writes (geometry doc + suppress set, rollback, overlays, palette).
   *  Autosave embeds this directly in its envelope so the multi-MB document
   *  is stringified ONCE, not pretty-printed/re-parsed/re-stringified. */
  toObject(): CadDocument {
    // Persist the geometry doc PLUS the non-geometry project state that lives in
    // the store (suppress set, rollback marker, sketch visibility) so reopening
    // restores the full session. Empty state is omitted to keep files clean.
    // v6 only when it uses what v6 adds, so an older build opens the rest
    // without a warning (migrate.ts, v5 → v6)
    const appearances = Object.keys(this.doc.bodyAppearance ?? {}).length;
    const out: CadDocument = { ...this.doc, version: savedVersion(this.doc.features, this.doc.canvases?.length ?? 0, appearances) };
    if (this.suppressed.size) out.suppressed = [...this.suppressed];
    if (this.rollback !== null) out.rollback = this.rollback;
    for (const { overlay } of this.overlays) overlay.writeJSON(out as unknown as Record<string, unknown>);
    // Persist the palette whenever it carries information: body assignments
    // reference it, and a synced/customized palette is project state in its own
    // right (the "design in loaded colors" premise) even with zero assignments.
    if (this.bodyColors.size || !this.paletteIsDefault()) out.palette = this.palette;
    return out;
  }
  toJSON(): string {
    return JSON.stringify(this.toObject(), null, 2);
  }
  load(json: string) {
    let parsed: CadDocument;
    try {
      parsed = JSON.parse(json) as CadDocument;
    } catch (e) {
      throw new Error(t("file.error.couldNotRead", { reason: e instanceof Error ? e.message : String(e) }));
    }
    for (const w of migrateDocument(parsed)) this.onWarning?.(w);
    // An Open (or Recover) starts a fresh history, as New does. undo() swaps
    // only `doc`, so a step back across a load put the previous document under
    // the new file's name, path and overlays, and the next Save wrote it there.
    this.undoStack = [];
    this.redoStack = [];
    this.rearmProjectionValve(); // valve state must never cross documents
    // split persisted project state back out of the document; keep `this.doc`
    // pure geometry (+ viewOverrides) so undo/rebuild stay unaffected by it.
    // Only ids of features the file has: an id nothing has yet goes to the next
    // feature made, which was then born suppressed.
    const live = new Set((parsed.features ?? []).map((f) => f.id));
    this.suppressed = new Set([...(parsed.suppressed ?? [])].filter((id) => live.has(id)));
    this.rollback = parsed.rollback ?? null;
    this.carried.clear(); // before the overlay is replaced: see `carried`
    for (const { overlay, mapValue } of this.overlays) overlay.loadFrom(parsed as unknown as Record<string, unknown>, mapValue);
    this.palette = savedPalette(parsed);
    this.idFloor = 0; // an opened document starts from its own ids (emitDoc)
    this.doc = {
      parameters: parsed.parameters ?? {},
      ...(parsed.paramDefs ? { paramDefs: parsed.paramDefs } : {}),
      features: parsed.features ?? [],
      ...(parsed.viewOverrides ? { viewOverrides: parsed.viewOverrides } : {}),
      ...(parsed.agentProvenance ? { agentProvenance: parsed.agentProvenance } : {}),
    };
    // A file from someone else is untrusted: only well-formed canvases survive.
    const canvases = sanitizeCanvases(parsed.canvases);
    if (canvases.length) this.doc.canvases = canvases;
    const appearance = sanitizeBodyAppearance(parsed.bodyAppearance);
    if (Object.keys(appearance).length) this.doc.bodyAppearance = appearance;
    pruneProvenance(this.doc);
    stampCapturedVisibility(this.doc.features);
    // An opened document's own features are not "added": its consumed
    // sketches stay hidden while it builds, as they always have.
    this.accountFor(this.doc.features);
    this.markDirty(); // openDocument clears this via markSaved() once the path is known
    this.discardModelForReplacement();
    for (const fn of this.replaceListeners) fn("load");
    this.emitDoc();
    this.scheduleRebuild(true);
  }
  loadDocument(doc: CadDocument) {
    this.load(JSON.stringify(doc));
  }

  // --- rebuild pipeline ---
  private scheduleRebuild(immediate: boolean) {
    if (this.rebuildTimer != null) {
      clearTimeout(this.rebuildTimer);
      this.rebuildTimer = null;
    }
    const run = () => {
      this.rebuildTimer = null;
      void this.rebuildNow();
    };
    if (immediate) run();
    else this.rebuildTimer = window.setTimeout(run, 120);
  }

  /** the document actually sent to build: features up to the rollback marker,
   *  minus suppressed ones. The full document is what we save/serialize. */
  private effectiveDoc(): CadDocument {
    let features = prefixFeatures(this.doc.features, this.rollbackIndex, this.suppressed);
    if (this.editPreview) {
      // roll to the edited feature's position (never past the rollback marker),
      // then append the live edited version if the tool has produced one.
      const idx = features.findIndex((f) => f.id === this.editPreview!.id);
      if (idx >= 0) features = features.slice(0, idx);
      if (this.editPreview.feature) features.push(this.editPreview.feature);
    }
    if (this.preview) features.push(this.preview);
    // Body visibility travels with the rebuild so the sidecar can keep hidden
    // bodies out of extrude booleans (a hidden body is protected from edits).
    const bodyVisibility = this.bodyVis.size ? Object.fromEntries(this.bodyVis.entries()) : undefined;
    return { parameters: this.doc.parameters, features, ...(bodyVisibility ? { bodyVisibility } : {}) };
  }

  /** Project 3D sources onto a sketch plane against the PREFIX document for the
   *  sketch being drawn: `editingId` = the open sketch's feature id when editing
   *  an existing sketch (sources must live strictly before it), null for a new
   *  sketch (which lands at the rollback marker, so everything up to it counts).
   *  Transport failure resolves to []. */
  projectGeometry(plane: PlaneSpec, sources: ProjectionRequest[], editingId: string | null): Promise<ProjectionResult[]> {
    const doc: CadDocument = {
      parameters: this.doc.parameters,
      features: prefixFeatures(this.doc.features, this.rollbackIndex, this.suppressed, editingId),
    };
    return this.geometry.projectGeometry(doc, plane, sources);
  }

  /** Turn picks on the model into STORABLE references (by:"match" fingerprints
   *  authored by the sidecar off the real kernel entity), against the timeline
   *  a feature at `editingId` sees, or the whole model for a new one. Without
   *  this a pick could only be stored as a point, and a point re-binds to the
   *  wrong edge in silence (selector corpus: 26 of 187). Resolves to null when
   *  this backend cannot author references at all, so the caller can say so;
   *  to [] when the sidecar could not be reached. */
  queryReferences(
    items: { kind: "edge" | "face"; body: string; sel: Selector }[],
    editingId: string | null,
  ): Promise<QueryResult[]> | null {
    if (!this.geometry.query) return null;
    // Visibility rides along as it does on every rebuild (effectiveDoc): an
    // older extrude reads it to decide what it joined, so leaving it out could
    // fingerprint a model other than the one on screen.
    const bodyVisibility = this.bodyVis.size ? Object.fromEntries(this.bodyVis.entries()) : undefined;
    const doc: CadDocument = {
      parameters: this.doc.parameters,
      features: prefixFeatures(this.doc.features, this.rollbackIndex, this.suppressed, editingId),
      ...(bodyVisibility ? { bodyVisibility } : {}),
    };
    return this.geometry.query(doc, items, true);
  }

  /** Publish "a rebuild round-trip has started": keep whatever is on screen,
   *  clear every progress field so a stale fraction can't linger under the new
   *  build's label. */
  private emitBuildStarted() {
    // A new rebuild invalidates any stream still in flight for the old one.
    this.epoch++;
    this.lastBuildLanded = false;
    this.build = {
      ...this.build, building: true,
      progress: null, meshed: null, meshTotal: null, stalled: null, streamed: null, streamTotal: null,
    };
    this.emitBuild();
  }

  /** Tell the viewport to drop a partial model. Called when a build settles
   *  without the stream having completed — the reply failed, was cancelled, or
   *  came back by some path that never produced a final chunk. */
  private emitBuildAbort() {
    for (const fn of this.abortListeners) fn(this.buildEpoch);
  }

  private accountFor(features: readonly Feature[]) {
    this.accounted = new Set(features.map((f) => f.id));
  }

  /** `id` was added after the model on screen was built, so nothing it makes
   *  is drawn yet: true from the edit that adds it until a build that was sent
   *  it finishes. A build that fails outright keeps it true, since the screen
   *  still shows the model from before it. */
  awaitsBuild(id: string): boolean {
    return !this.accounted.has(id);
  }

  /** The state a FINISHED rebuild round-trip publishes. A partial build carries
   *  its failing feature inside the result, so the surviving geometry renders
   *  AND the error surfaces; an outright failure keeps the last good mesh on
   *  screen instead of blanking the viewport. A Compute All settles the same. */
  private settledBuild(reply: RebuildReply, generation: number): RebuildState {
    this.lastBuildLanded = reply.ok;
    const done = {
      building: false, progress: null, meshed: null, meshTotal: null, stalled: null,
      streamed: null, streamTotal: null, cancelled: false, generation,
    };
    if (!reply.ok && reply.error.code === "cancelled") {
      // The user stopped it. Settled as a failure, this replaced what was said
      // about the model on screen with an error whose whole text was
      // "cancelled", and the status bar went red (field reports 464987ad,
      // 8c510bd3) for a stop the user asked for.
      return {
        ...done, cancelled: true, result: this.build.result,
        errorFeatureId: this.build.errorFeatureId, errorMessage: this.build.errorMessage,
      };
    }
    if (!reply.ok) {
      // The bodies of the LAST good build: a fatal reply carries none of its
      // own, and a failure is usually about a body that was there a moment
      // ago. `subject` covers the case where it wasn't.
      const text = featureErrorText(reply.error, this.namedBodies(this.build.result?.bodies), this.doc.features);
      return {
        ...done,
        result: this.build.result,
        errorFeatureId: reply.error.feature_id ?? null,
        // This reply carries no model, so the screen keeps the previous build:
        // say so, or the model on screen reads as the result of this edit.
        errorMessage: this.build.result ? t("status.buildErrorKept", { message: asSentence(text) }) : text,
      };
    }
    const fe = reply.result.featureError;
    return {
      ...done,
      result: reply.result,
      errorFeatureId: fe?.feature_id ?? null,
      errorMessage: fe ? featureErrorText(fe, this.namedBodies(reply.result.bodies), this.doc.features) : null,
    };
  }

  async rebuildNow() {
    // Serialize rebuilds: if one is already in flight, just mark that another is
    // wanted. When the current one finishes it drains to the LATEST effectiveDoc.
    // This keeps live previews (fillet drag) responsive without overlapping or
    // out-of-order sidecar round-trips.
    if (this.rebuilding) {
      this.rebuildQueued = true;
      return;
    }
    this.rebuilding = true;
    try {
      // Wrap the whole drain in runBusy so a LONG rebuild gets the Cancel button
      // and busy label. Without this, busy.active stayed false for every rebuild
      // and timeline.ts — which gates both on it — offered no way to stop a build
      // that runs for minutes on a large assembly (measured 138.7 s on the
      // reference file). Short rebuilds are unaffected: the button only appears
      // after CANCEL_DELAY_MS (700 ms).
      await this.runBusy(this.buildLabel ?? t("status.rebuilding"), async () => {
        try {
          do {
            this.rebuildQueued = false;
            // taken by THIS build; one asked for while it runs queues the next
            const computeAll = this.bypassCaches ? this.geometry.computeAll?.bind(this.geometry) : undefined;
            this.bypassCaches = false;
            this.emitBuildStarted();
            this.relabelBusy(computeAll ? t("tool.computeAll") : this.buildLabel ?? t("status.rebuilding"));
            // a build of a preview / edit-preview timeline describes a document that
            // is not the saved one: it never hardens or refreshes a selector
            const previewBuild = this.hasPreview;
            // what this build describes: an edit while it runs replaces feature
            // objects (the delta wire protocol diffs them by reference)
            const sentFeatures = this.doc.features.slice();
            const sent = this.gen;
            const building = this.effectiveDoc();
            const reply = await (computeAll ? computeAll(building) : this.geometry.rebuild(building));
            // A stream that was in flight but never completed has left a PARTIAL
            // model on screen. Tell the viewport to drop it before this result —
            // which on a failure is the PREVIOUS document — renders over the top.
            if (this.build.streamed !== null && !reply.ok) this.emitBuildAbort();
            // A failed or stopped build keeps the previous model, and so what it accounts for.
            if (reply.ok) this.accountFor(sentFeatures);
            this.build = this.settledBuild(reply, sent);
            if (this.placeCarriedColors()) this.markDirty();
            this.emitBuild();
            // associative projection refresh: decide AFTER the result is published
            // (a queued commit lands via paramChain and triggers its own rebuild).
            // A FAILED rebuild says nothing about projections — it must neither
            // apply nor reset the streak, so only ok results reach the valve.
            if (reply.ok) {
              // read BEFORE the derived writes below, which queue rebuilds themselves
              // A reply is stale when the document moved on while it was built: a
              // rebuild is queued behind it, an edit's debounced rebuild is still
              // pending (rebuildTimer), or the features are no longer the ones
              // sent. Its "built clean" and its fingerprints describe the OLD
              // features, so it neither stamps nor hardens anything.
              const staleReply = this.rebuildQueued || this.rebuildTimer != null
                || sentFeatures.length !== this.doc.features.length
                || sentFeatures.some((f, i) => f !== this.doc.features[i]);
              // Compute All is the explicit retry gesture the valve toast promises:
              // re-arm the valve, so its freshly recomputed projection updates go
              // through the normal refresh path below instead of being dropped.
              if (computeAll) this.rearmProjectionValve();
              this.maybeQueueProjectionRefresh(reply.result.projectionUpdates);
              if (!staleReply && !previewBuild) this.maybeStampUpToLevelOk(reply.result);
              if (!staleReply && !previewBuild) this.maybeApplySelectorUpgrades(reply.result.selectorUpgrades);
            }
          } while (this.rebuildQueued);
        } finally {
          // Release the serialization flag HERE, not in the outer finally.
          // runBusy's teardown adds await points after this callback returns,
          // and a projection refresh chained on paramChain can run in that
          // window: it would see rebuilding === true, set rebuildQueued on a
          // loop that has already exited, and be dropped. That silently broke
          // the derived-commit refresh loop (2 rebuilds became 1).
          this.rebuilding = false;
        }
      });
    } finally {
      this.rebuilding = false; // belt and braces if runBusy throws before the callback
    }
  }

  /** MCAD-style "Compute All": bypass and rebuild EVERY cache layer (worker
   *  RAM prefix, mesh cache, this document's disk checkpoints) — the escape
   *  hatch when a cached result is suspected stale. A plain immediate rebuild
   *  on backends without the op.
   *
   *  It is one turn of the rebuild loop, not a round trip of its own. On its
   *  own it took the `rebuilding` flag and never drained: an edit made while
   *  it ran was queued behind it and then not built until the NEXT edit, so
   *  the screen showed a model without the latest change. It also had no busy
   *  op, and so no Cancel, for the longest build there is; and asked for
   *  during a rebuild, it became an ordinary cached one. */
  async computeAllNow() {
    this.bypassCaches = true;
    // a debounced rebuild still waiting is this one
    if (this.rebuildTimer != null) {
      clearTimeout(this.rebuildTimer);
      this.rebuildTimer = null;
    }
    await this.rebuildNow();
  }
}
