// Tool-starter functions: the ~20 "start a modeling tool" entry points (Sketch,
// Extrude, Fillet, Chamfer, Split, Combine, Revolve, Loft, Sweep, Primitive,
// Shell, Draft, Pattern, Scale, Move, Press/Pull…) plus the interactive
// plane/face pickers they share. Each closes over the same large set of
// singletons/state owned by main.ts, passed in once via createFeatureStarters.
import type { DocumentStore } from "../document/store";
import type { Viewport } from "../viewport/viewport";
import * as THREE from "three";
import type { SketchOverlay, WorldRegion } from "../sketch/overlay";
import type { SketchMode, SketchTool } from "../sketch/sketchMode";
import { SketchPlane } from "../sketch/plane";
import type { ExtrudeTool } from "./extrudeTool";
import type { EdgeFeatureTool } from "./edgeFeatureTool";
import type { PressPullTool } from "./pressPullTool";
import type { LoftTool } from "./loftTool";
import type { MoveTool } from "./moveTool";
import type { PlaneOffsetTool } from "./planeOffsetTool";
import type { TextureTool } from "./textureTool";
import type { TextOnFaceTool } from "./textOnFaceTool";
import type { ThreadTool } from "./threadTool";
import type { SplitTool } from "./splitTool";
import type { SplitSeed } from "./splitState";
import { choose } from "../ui/choice";
import { setPrompt } from "../ui/prompt";
import { toast } from "../ui/toast";
import { DimInput } from "../sketch/dimInput";
import type { Axis3, BodyPick, EdgeFingerprint, Feature, MidplaneRef, PlaneDef, PlaneHinge, PlaneLine, PlanePath, PlanePoint, PlaneSpec, ProfileAreas, Selector } from "../types";
import { profileAreas } from "../document/profileAreas";
import { selectedBodyPick } from "../document/bodyLineage";
import { findSelectorAt, picksByPosition, replaceSelectorAt } from "./repickReference";
import { authorMatches } from "./authorMatch";
import { datumPlaneDef, planeDefOf, planeOf } from "../document/planeOf";
import { midplaneBetween } from "../document/midplane";
import { AXIS_DIR, orientLikeFingerprint, planeAtAngle, planeNormalTo, planeThroughLines, planeThroughPoints, THROUGH_TOL, unit3, type Line3, type V3 } from "../document/planeAngle";
import { lineUnderCursor } from "./extrudeTool";
import type { EdgeRef } from "../viewport/edgeLines";
import { edgeSelectorFrom } from "../viewport/edgeMatch";
import { regionUnderCursor } from "../sketch/regionUnderCursor";
import { EDGE_HOVER } from "../viewport/colors3d";
import { moveSketchPlaneBlocker } from "../document/sketchPlaneEdits";
import { resolveEntities, resolveNum } from "../sketch/resolve";
import { entityPolyline } from "../sketch/region";
import { paramOnSeg } from "../sketch/geom2d";
import { t } from "../i18n";
import { FEATURE_META, planeLabel } from "../ui/featureMeta";
import { fieldText, getUnit } from "../ui/units";

/** Said out loud whenever a plane is picked off a curved face. The plane itself
 *  is real and usable (pickFacePlane returns the tangent), but nothing anchors
 *  it, so it will NOT follow later edits the way a planar-face pick does — and
 *  the two are indistinguishable on screen. Shared with contextMenus, which
 *  offers the same two entries from the right-click menu.
 *
 *  Two nouns, because the picker is shared by three flows: warning about "this
 *  sketch" while the user is placing a Datum Plane names a feature that is not
 *  being created. (Split Body no longer uses this picker: its panel refuses a
 *  curved face outright, because a split needs a plane.) */
export const CURVED_FACE_NOTE = t("feature.starters.curvedFaceSketch");
export const CURVED_FACE_NOTE_PLANE = t("feature.starters.curvedFacePlane");

/** The one wording for "another tool owns the app right now", shared by every
 *  surface that can refuse for that reason — the starters below, the ribbon
 *  paths that live in main.ts, and contextMenus' unlessBusy. There used to be
 *  two: right-clicking an edge and picking Fillet said one thing, clicking the
 *  Fillet button beside it said another, for the identical state. */
export const TOOL_BUSY_MESSAGE = t("feature.starters.toolBusy");

/** What a plane pick knows beyond the plane itself: the sketch it was picked
 *  off (only when the caller asked for sketches), or that it landed on a body
 *  face nothing can anchor (a curved one), which a caller that needs a flat
 *  reference has to refuse rather than freeze. */
export interface PickedPlaneMore {
  sketchId?: string;
  unanchoredFace?: boolean;
  /** where on the picked plane or face the click landed (world mm), for a
   *  caller that asks (`clickPoint`): a canvas is centred there */
  at?: [number, number, number];
}

/** How near a sketch curve the cursor has to be to pick that sketch's plane:
 *  the committed-curve pick's own default. */
const SKETCH_CURVE_PX = 9;
/** How near a corner or a sketch point the cursor has to be to pick it: what
 *  Extrude's start and end picks use (extrudeTool POINT_PX). */
const POINT_PX = 8;
/** The least length on screen at which a line's middle can be told from its
 *  ends (onMiddleThird). Shorter than this, seen end on for one, it is a spot,
 *  and the corner there is what a click means. */
const SHORT_LINE_PX = 6;

export interface FeatureStartersDeps {
  store: DocumentStore;
  viewport: Viewport;
  overlay: SketchOverlay;
  sketch: SketchMode;
  extrude: ExtrudeTool;
  edgeFeature: EdgeFeatureTool;
  pressPull: PressPullTool;
  loftTool: LoftTool;
  moveTool: MoveTool;
  planeOffset: PlaneOffsetTool;
  texture: TextureTool;
  textOnFace: TextOnFaceTool;
  thread: ThreadTool;
  split: SplitTool;
  canvas: HTMLCanvasElement;
  toolBusy: () => boolean;
  hasBody: () => boolean;
  setStatus: (text: string, cls: "" | "connected" | "error") => void;
  selectFeature: (id: string | null) => void;
  /** Draw the inspector again without changing what it shows: a tool stopped,
   *  so it is no longer read-only (Inspector.lockReason). */
  refreshInspector: () => void;
  /** Put the caret in the selected feature's first Inspector field, its text
   *  selected so typing replaces it. For a feature that is made with defaults
   *  and then edited in the Inspector (a body pattern): Doug had to highlight
   *  the 4 before he could type his own count. */
  focusInspector?: () => void;
  noteCommitted: (id: string | null) => void;
  isSketchConsumed: (id: string) => boolean;
  getSelectedFeature: () => string | null;
  setPlanePick: (v: boolean) => void;
}

export function createFeatureStarters(deps: FeatureStartersDeps) {
  // Report 3ff3dc1b: "can't move primitives, just resize them" — Move already
  // works on any body regardless of what feature made it (moveTool.ts has no
  // feature-type gating at all); the gap is purely that nothing on screen
  // after placing one points there (the inspector only ever shows its
  // Length/Width/Height resize fields). One toast, once per session, closes
  // that gap without touching where primitives rest.
  let primitiveMoveHintShown = false;
  const {
    store,
    viewport,
    overlay,
    sketch,
    extrude,
    edgeFeature,
    pressPull,
    loftTool,
    moveTool,
    planeOffset,
    texture,
    textOnFace,
    thread,
    split,
    canvas,
    toolBusy,
    hasBody,
    setStatus,
    selectFeature,
    refreshInspector,
    focusInspector,
    noteCommitted,
    getSelectedFeature,
    setPlanePick,
  } = deps;

  /** The busy guard every entry point below opens with. It used to be a bare
   *  `if (toolBusy()) return;` at 22 sites, and that silence is the outage the
   *  cancelPlanePick comment records: a planePick flag left set made extrude,
   *  fillet, shell, press/pull, measure and section ALL dead — no message, no
   *  clue, until the app was restarted. A tool that refuses has to say so, even
   *  when refusing is correct.
   *
   *  Not an "error" class: this is a normal modal refusal, and setStatus
   *  breadcrumbs every error, which repeated clicks would flood. */
  /** "you need a body for this" — the companion to busy(), and one wording.
   *
   *  Eleven starters spelled this guard out by hand and the copies had already
   *  drifted into three phrasings of one sentence ("create or import", "import
   *  or create", and one with no tool name at all). Same reasoning as
   *  TOOL_BUSY_MESSAGE: a refusal the user reads should not depend on which
   *  button they happened to press. */
  /** `tool` is the DISPLAYED tool name, already translated (a `tool.*` key
   *  rendered by the caller), so the sentence never glues two languages. */
  const needsBody = (tool: string) => {
    if (hasBody()) return false;
    setStatus(t("feature.starters.needsBody", { tool }), "");
    return true;
  };

  const busy = () => {
    if (!toolBusy()) return false;
    setStatus(TOOL_BUSY_MESSAGE, "");
    return true;
  };

  /** The done callback of every tool below that CREATES a feature: remember
   *  the commit and select what it made. A cancel selects nothing, but the
   *  inspector still has to be drawn again, out of the read-only state the
   *  running tool put it in. */
  const created = (id: string | null) => {
    noteCommitted(id);
    if (id) selectFeature(id);
    else refreshInspector();
  };

  /** Add a feature a starter makes outright, with no tool of its own to hand it
   *  to (Shell, Mirror, Combine, Revolve...). It is the user's own commit like
   *  any tool's: selected, and a failure stays on screen until dismissed. These
   *  used to call store.addFeature alone, so a Shell too thick for its body
   *  said so in a toast that went away on its own, with nothing selected. */
  const commitNew = (feature: Feature) => {
    store.addFeature(feature);
    created(feature.id);
  };

  /** A create tool has just started, so the inspector stops offering whatever
   *  feature was selected before. Field 637278a9: a click on a side face selects
   *  the extrude that made it, that extrude stayed in the panel through Extrude,
   *  and its Start offset was the only one on screen, so typing one rewrote the
   *  OLD extrude. Called after start(): the one render this triggers then
   *  already sees the tool running, and draws the panel read-only. */
  const clearSelectionForCreate = () => selectFeature(null);

  // Interactive Fillet / Chamfer: pick an edge (or use a Ctrl-click pre-selection),
  // then drag an arrow to scrub the radius/distance with a live sidecar preview.
  const startFillet = () => {
    if (busy()) return;
    edgeFeature.start("fillet", created);
    clearSelectionForCreate();
  };
  const startChamfer = () => {
    if (busy()) return;
    edgeFeature.start("chamfer", created);
    clearSelectionForCreate();
  };
  // Interactive Press/Pull: pick a solid face, then drag an arrow along its normal
  // to add/cut material (planar) or offset a curved face — with a live preview.
  //
  // It is also a DISPATCHER, the mirror of startExtrude below: in Fusion, Press
  // Pull sends a profile to Extrude, a face to Offset Face and an edge to
  // Fillet. A field reporter asked for exactly that ("press/pull just the bolt
  // hole"), which was impossible while the tool only understood faces. The
  // dispatch lives HERE, before any tool is active — a tool that is already
  // `active` cannot start another, since every start() self-guards on it.
  const startPressPull = () => {
    if (busy()) return;
    // A selected FACE is Press/Pull's own job and wins. The right-click
    // "Press/Pull face" menu selects a face and then dispatches through here,
    // and viewport.selectOnlyFace clears only the highlighter — NOT the
    // overlay's region selection — so checking regions first would break it
    // for anyone with a sketch profile still selected.
    if (!viewport.selectedFacesForPressPull()) {
      if (viewport.selectedEdgeSelectors().length) {
        edgeFeature.start("fillet", created);
        clearSelectionForCreate();
        return;
      }
      if (overlay.selectedRegions().length) {
        extrude.start(created);
        clearSelectionForCreate();
        return;
      }
    }
    // Nothing pre-selected: arm the face tool, but let it hand the click back
    // if what the user clicks turns out to be an edge or a sketch profile.
    // Region picking cannot cover for this — viewport.regionPickAt bails on
    // toolBusy(), which includes pressPull.active.
    pressPull.start(created, (h) => {
      if (h.kind === "region") {
        overlay.toggleRegionSelection(h.region, false);
        extrude.start(created);
      } else {
        viewport.selectOnlyEdge(h.edge);
        edgeFeature.start("fillet", created);
      }
    });
    clearSelectionForCreate();
  };

  /** Abort an in-flight interactive plane pick, if any.
   *
   *  `planePick` is part of toolBusy(), and pickPlaneInteractive only clears it
   *  from its own canvas click or Escape. Choosing the plane in the BROWSER
   *  instead (tree.onSketchOnPlane) enters the sketch by a different route and
   *  left the flag set forever, so from then on every tool guarded by toolBusy()
   *  — extrude, fillet, shell, press/pull, measure, section — returned silently
   *  and did nothing at all, with no message, until the app was restarted. */
  function cancelPlanePick() {
    pendingPickCleanup?.();
  }

  let pendingPickCleanup: (() => void) | null = null;

  /** `onPick` receives the plane AND, when the click landed on a planar body
   *  face, the selector that names that face. The plane alone is a frozen
   *  placement: the sketch or datum built from it never moves again, which is
   *  GH #52 ("sketch on a face does not follow the face"). The selector is what
   *  lets the sidecar re-derive the plane every rebuild. Absent for the base
   *  planes (nothing to follow) and for curved faces (nothing to follow it
   *  BY — see viewport.faceAnchor), and the curved case says so out loud.
   *
   *  `datums` also offers the construction planes, for the flows that want
   *  them (Sketch, Copy sketch to plane); `onPick` then gets the datum's id as
   *  the link to keep. Datum Plane and Offset Plane stay as they were: a datum
   *  picked there would be copied as a frozen plane, not followed. A body face
   *  still wins over a datum quad in front of it, the rule every pick that
   *  reads construction planes follows (viewport.pickDatumAt). Between a datum
   *  and a base plane the NEARER one wins: a datum's quad is sized to the
   *  model and floored at 80 mm, so "datum first" covered the 60 mm base
   *  planes from most views and left them unpickable. */
  function pickPlaneInteractive(
    promptText: string,
    onPick: (spec: PlaneSpec, face?: Selector, planeId?: string, more?: PickedPlaneMore) => void,
    unanchoredNote: string | null = CURVED_FACE_NOTE,
    { datums = false, sketches = false, clickPoint = false }: { datums?: boolean; sketches?: boolean; clickPoint?: boolean } = {},
  ) {
    if (busy()) return;
    setPlanePick(true);
    viewport.showAllPlanes(true);
    viewport.suspendPicking = true;
    setPrompt(promptText);
    const datumAt = (x: number, y: number): string | null => {
      const hit = datums ? viewport.datumHitAt(x, y) : null;
      if (!hit) return null;
      const base = viewport.basePlaneHitAt(x, y);
      return base && base.distance < hit.distance ? null : hit.id;
    };
    // `sketches`: a committed sketch's curve or area under the cursor is the
    // pick, by the model view's own order (a curve like an edge, then an area,
    // then a body face; neither counts where the body hides it). Its plane is
    // where the sketch sits NOW (planeOf), not its cached `plane`.
    const sketchAt = (x: number, y: number): Extract<Feature, { type: "sketch" }> | null => {
      if (!sketches) return null;
      const hidden = viewport.behindSurfaceAt(x, y);
      const curve = overlay.committedCurveAt(x, y, (w) => viewport.projectToScreen(w), SKETCH_CURVE_PX, undefined, hidden);
      const id = curve?.sketchId ?? regionUnderCursor(overlay, viewport, x, y)?.sketchId;
      const f = id ? store.document.features.find((g) => g.id === id) : undefined;
      return f?.type === "sketch" ? f : null;
    };
    let litSketch: string | null = null;
    const lightSketch = (s: Extract<Feature, { type: "sketch" }> | null) => {
      if ((s?.id ?? null) === litSketch) return;
      litSketch = s?.id ?? null;
      if (s) overlay.linkSketchEntities(store.document, s.id, s.entities.map((e) => e.id).filter((id): id is string => !!id), EDGE_HOVER);
      else overlay.setLinkHighlight([]);
    };
    const onMove = (e: PointerEvent) => {
      const sk = sketchAt(e.clientX, e.clientY);
      if (sketches) lightSketch(sk);
      if (sk) {
        viewport.clearHover();
        viewport.hoverPlane(null);
        if (datums) viewport.hoverDatum(null);
        return;
      }
      // a face of the body takes priority over the base-plane quads behind it;
      // highlight whichever the click would select so the target is obvious.
      const face = viewport.pickFacePlane(e.clientX, e.clientY);
      const datumId = face ? null : datumAt(e.clientX, e.clientY);
      if (datums) viewport.hoverDatum(datumId);
      if (face) {
        viewport.hoverFaceAt(e.clientX, e.clientY); // highlight a selectable body face
        viewport.hoverPlane(null);
      } else {
        viewport.clearHover();
        viewport.hoverPlane(datumId ? null : viewport.pickPlane(e.clientX, e.clientY));
      }
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const sk = sketchAt(e.clientX, e.clientY);
      if (sk) {
        const at = planeDefOf(planeOf(sk, store.buildState.result?.planes, store.document.features));
        e.preventDefault();
        e.stopImmediatePropagation();
        cleanup();
        requestAnimationFrame(() => onPick(at, undefined, undefined, { sketchId: sk.id }));
        return;
      }
      // a face of the body takes priority over the base-plane quads behind it
      const facePlane = viewport.pickFacePlane(e.clientX, e.clientY);
      const datumId = facePlane ? null : datumAt(e.clientX, e.clientY);
      const datum = datumId
        ? store.document.features.find((f): f is Extract<Feature, { type: "datumPlane" }> => f.id === datumId && f.type === "datumPlane")
        : undefined;
      const spec = facePlane ?? (datum ? datumPlaneDef(datum, store.buildState.result?.planes) : viewport.pickPlane(e.clientX, e.clientY));
      if (!spec) return;
      const anchor = facePlane ? viewport.faceAnchor(e.clientX, e.clientY, facePlane) : null;
      if (facePlane && !anchor && unanchoredNote) toast(unanchoredNote, { kind: "warning" });
      // consume this click fully and run on the NEXT frame, so it can't bleed
      // into the sketch's own first-corner placement.
      e.preventDefault();
      e.stopImmediatePropagation();
      cleanup();
      const unanchoredFace = !!facePlane && !anchor;
      let at: [number, number, number] | undefined;
      if (clickPoint) {
        const sp = new SketchPlane(spec);
        const ray = viewport.rayFrom(e.clientX, e.clientY).ray;
        const dist = ray.distanceToPlane(sp.plane);
        if (dist !== null && Number.isFinite(dist)) {
          const p = ray.origin.clone().addScaledVector(ray.direction, dist);
          at = [p.x, p.y, p.z];
        }
      }
      const more: PickedPlaneMore | undefined = unanchoredFace || at ? { ...(unanchoredFace ? { unanchoredFace } : {}), ...(at ? { at } : {}) } : undefined;
      requestAnimationFrame(() => onPick(spec, anchor ?? undefined, datum?.id, more));
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") cleanup();
    };
    const cleanup = () => {
      pendingPickCleanup = null;
      setPlanePick(false);
      viewport.showAllPlanes(false);
      viewport.suspendPicking = false;
      viewport.clearHover();
      if (datums) viewport.hoverDatum(null);
      if (sketches) lightSketch(null);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onEsc, true);
      setPrompt(null);
    };
    pendingPickCleanup = cleanup;
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onEsc, true);
  }

  /** Sketch. A face the user has ALREADY selected IS the pick — the same rule
   *  startPressPull follows above, and the reason the two felt inconsistent:
   *  selecting a face and pressing Sketch used to throw the selection away and
   *  ask for the same face again.
   *
   *  Only when the selection names one plane unambiguously; anything else (no
   *  selection, several faces, a curved face, an unknown body — see
   *  viewport.selectedFaceSketchPlane) falls through to the interactive pick,
   *  which prompts for what it wants. */
  function startSketch(tool?: SketchTool) {
    if (busy()) return;
    const pre = viewport.selectedFaceSketchPlane();
    if (pre) {
      // the face has been consumed; leaving it painted would also leave it
      // armed for whichever tool is pressed after the sketch is closed.
      viewport.clearSelection();
      sketch.enter(pre.plane, store, undefined, undefined, pre.face);
      if (tool) sketch.setTool(tool);
      return;
    }
    // A construction plane is offered too, and entered BY ID like the plane's
    // own right-click "Sketch on plane", so the sketch follows its Offset.
    // Without it the click went through the quad to the base plane behind it
    // and opened a sketch on XY with no word said (Doug, 82e8d565).
    pickPlaneInteractive(t("feature.starters.pickSketchPlane"), (spec, face, planeId) => {
      sketch.enter(spec, store, undefined, planeId, face);
      if (tool) sketch.setTool(tool);
    }, CURVED_FACE_NOTE, { datums: true });
  }

  // Offset Plane: pick a plane/face, then drag an arrow (or type) to set the
  // offset, with a live ghost of the resulting plane; then sketch on it.
  //
  // It used to BAKE the distance into the resulting plane's origin — the scalar
  // was discarded, the source plane identity was lost, and nothing landed in the
  // timeline, so an offset plane could never be adjusted after the fact. It now
  // creates the same parametric `datumPlane` that the Datum Plane button and the
  // right-click "Offset plane from face" already created (source plane + an
  // editable scalar offset), and enters the sketch BY ID, so changing the offset
  // in the inspector moves the sketch with it.
  function offsetPlane() {
    pickPlaneInteractive(t("feature.starters.pickOffsetSource"), (spec, face) => {
      const src = new SketchPlane(spec);
      planeOffset.start(src, (def) => {
        if (!def) { refreshInspector(); return; }
        const id = store.nextId();
        // `face` rides on the DATUM, not the sketch: the datum is what owns the
        // source plane here, and the sketch follows it by id.
        store.addFeature({ id, type: "datumPlane", plane: spec, ...(face ? { face } : {}), offset: offsetAlong(def, src) });
        sketch.enter(def, store, undefined, id);
      });
      clearSelectionForCreate();
    });
  }

  // Datum Plane: pick a plane/face, position it (offset), then save a persistent
  // datum plane feature — it lands in the timeline + Planes folder and can be
  // reused as a sketch / split reference. We store the SOURCE plane + a scalar
  // offset (not a baked plane) so the offset stays editable in the inspector.
  function createDatumPlane() {
    pickPlaneInteractive(t("feature.starters.pickDatumSource"), (spec, face) => {
      const src = new SketchPlane(spec);
      planeOffset.start(src, (def) => {
        if (!def) { refreshInspector(); return; }
        commitNew({ id: store.nextId(), type: "datumPlane", plane: spec, ...(face ? { face } : {}), offset: offsetAlong(def, src) });
      });
      clearSelectionForCreate();
    }, CURVED_FACE_NOTE_PLANE);
  }

  /** A plane pick (pickPlaneInteractive with datums and sketches) as the
   *  reference a re-derived plane stores, so it is followed: a sketch by id, a
   *  construction plane by id, a flat face by its anchor with its plane as the
   *  fallback, a base plane as itself. Null for a curved face, which has no
   *  single plane to follow; the caller says so in its own words. */
  type PlaneRefPick = { ref: MidplaneRef; at: PlaneDef };
  const planeRefOf = (spec: PlaneSpec, face?: Selector, planeId?: string, more?: PickedPlaneMore): PlaneRefPick | null => {
    if (more?.unanchoredFace) return null;
    const at = planeDefOf(spec);
    if (more?.sketchId) return { ref: { sketch: more.sketchId }, at };
    if (planeId) return { ref: { planeId }, at };
    return { ref: face ? { plane: spec, face } : { plane: spec }, at };
  };

  // Midplane (Doug 81d6a239: "a datum plane between sketch 17 and sketch 18"):
  // pick two parallel references, and a datum plane lands halfway between them.
  // Each pick may be an origin plane, a construction plane, a flat body face or
  // a sketch, and the datum stores what was CLICKED (`between`), so the sidecar
  // re-derives the middle every rebuild and it follows both. `plane` is the
  // cache of where it sits now.
  //
  // A second pick that cannot make a midplane (not parallel, the same plane, a
  // curved face) says why and asks again, rather than ending the tool: the
  // first pick was fine, and making the user redo it is the wrong punishment.
  function createMidplane() {
    type Pick = PlaneRefPick;
    const asPick = (spec: PlaneSpec, face?: Selector, planeId?: string, more?: PickedPlaneMore): Pick | null => {
      const p = planeRefOf(spec, face, planeId, more);
      if (!p) toast(t("feature.starters.midplane.curved"), { kind: "warning" });
      return p;
    };
    const pick = (prompt: string, onRef: (p: Pick) => void) =>
      pickPlaneInteractive(prompt, (spec, face, planeId, more) => {
        const p = asPick(spec, face, planeId, more);
        if (p) onRef(p);
        else pick(prompt, onRef);
      }, null, { datums: true, sketches: true });
    const second = (a: Pick) =>
      pick(t("feature.starters.midplane.pickSecond"), (b) => {
        const mid = midplaneBetween(a.at, b.at);
        if (!mid) {
          toast(t("feature.starters.midplane.notParallel"), { kind: "warning" });
          second(a);
          return;
        }
        const n = mid.normal;
        const gap = (b.at.origin[0] - a.at.origin[0]) * n[0] + (b.at.origin[1] - a.at.origin[1]) * n[1] + (b.at.origin[2] - a.at.origin[2]) * n[2];
        if (Math.abs(gap) < 1e-6) {
          toast(t("feature.starters.midplane.samePlane"), { kind: "warning" });
          second(a);
          return;
        }
        commitNew({ id: store.nextId(), type: "datumPlane", plane: mid, between: [a.ref, b.ref] });
      });
    pick(t("feature.starters.midplane.pickFirst"), second);
    clearSelectionForCreate();
  }

  // --- Plane at Angle and Plane Normal to Edge -------------------------------
  // Doug: "I have a surface at an angle that I want to create a sketch
  // perpendicular to", and GH #64's angle and normal-to-path planes. Both
  // store what was CLICKED (a line or curve by its sketch and entity id, a body
  // edge by its by:"match" fingerprint, an origin axis by name) and the
  // sidecar re-derives the plane every rebuild, so it follows upstream edits;
  // `plane` is the cache of where it was made (document/planeAngle.ts).

  /** What a curve pick found: a sketch curve (its world polyline and its
   *  sketch's normal), a body edge, or an origin axis; and, where the pick takes
   *  points, a sketch point or a body corner (an end of `edge`). */
  type PickedCurve =
    | { kind: "sketch"; sketch: string; entity: string; points: V3[]; up: V3 }
    | { kind: "edge"; edge: EdgeRef; selector: Selector }
    | { kind: "axis"; axis: Axis3 }
    | PickedPoint;
  type PickedPoint =
    | { kind: "sketchPoint"; ref: PlanePoint & { kind: "sketchPoint" }; at: V3; up: V3 }
    | { kind: "corner"; edge: EdgeRef; at: V3 };
  const isPoint = (c: PickedCurve): c is PickedPoint => c.kind === "sketchPoint" || c.kind === "corner";

  const v3 = (w: { x: number; y: number; z: number }): V3 => [w.x, w.y, w.z];
  const SIDED = new Set(["rectangle", "polygon", "slot"]);

  /** Pick a sketch curve or a body edge on the canvas (`straight`: only a
   *  straight one), or, with `axes`, an origin axis by pressing X, Y or Z. A
   *  click on something that cannot be the pick says why and keeps waiting.
   *  A sketch curve wins over the body edge behind it, as in every pick that
   *  reads both (the model view's order); a side of a rectangle, polygon or
   *  slot is a line on its own (`<shapeId>~<k>`, lineUnderCursor).
   *
   *  `points`: a sketch point or a body corner is a pick too ("also"), or the
   *  only one ("only"). A point wins over the curve it is on, the nearer of the
   *  two kinds wins, and none is taken through a body in front of it: Extrude's
   *  order (extrudeTool.objectAt). Except on the middle third of a straight line
   *  whose end that point is: a line short on screen lies within reach of its
   *  ends all along, and could not be picked at all. `notStraight` replaces
   *  Plane at Angle's words for a curve that is not a line. */
  function pickCurveInteractive(
    promptText: string,
    opts: { straight: boolean; axes: boolean; points?: "also" | "only"; notStraight?: string },
    onPick: (c: PickedCurve) => void,
  ) {
    if (busy()) return;
    setPlanePick(true);
    viewport.suspendPicking = true;
    setPrompt(promptText);
    const project = (w: THREE.Vector3) => viewport.projectToScreen(w);
    const pointAt = (x: number, y: number, hidden: (w: THREE.Vector3) => boolean): PickedPoint | string | null => {
      const px = (w: THREE.Vector3) => {
        const s = project(w);
        return Math.hypot(s.x - x, s.y - y);
      };
      const sp = overlay.committedPointAt(x, y, project, POINT_PX, undefined, hidden);
      const vx = viewport.pickVertexAt(x, y, POINT_PX, hidden);
      if (sp && (!vx || px(sp.world) <= px(vx.point))) {
        const on = overlay.sketchEntity(store.document, sp.sketchId, sp.entityId);
        if (on) {
          const ref = { kind: "sketchPoint" as const, sketch: sp.sketchId, entity: sp.entityId, pointIndex: sp.point };
          return { kind: "sketchPoint", ref, at: v3(sp.world), up: v3(on.plane.n) };
        }
      }
      const edge = vx?.edges[0];
      if (!vx || !edge) return null;
      return edge.body ? { kind: "corner", edge, at: v3(vx.point) } : t("feature.starters.planeAngle.noBody");
    };
    /** Whether the cursor is on the middle third, as seen on screen, of the
     *  straight line `c` that ends at point `p`. From 24 px up no point reaches
     *  that far in (a third is POINT_PX), so only shorter lines are affected. */
    const onMiddleThird = (c: PickedCurve, p: PickedPoint, x: number, y: number): boolean => {
      const ends = c.kind === "sketch" ? c.points : c.kind === "edge" ? c.edge.points : [];
      if (ends.length !== 2 || !ends.some((e) => samePlace(e as V3, p.at))) return false;
      const [a, b] = ends.map((e) => project(new THREE.Vector3(...(e as V3)))) as [{ x: number; y: number }, { x: number; y: number }];
      if (Math.hypot(b.x - a.x, b.y - a.y) < SHORT_LINE_PX) return false;
      return Math.abs(paramOnSeg(a, b, { x, y }) - 0.5) <= 1 / 6;
    };
    const pickAt = (x: number, y: number): PickedCurve | string | null => {
      const hidden = viewport.behindSurfaceAt(x, y);
      const p = opts.points ? pointAt(x, y, hidden) : null;
      if (opts.points === "only") {
        if (p) return p;
        const other = overlay.committedCurveAt(x, y, project, SKETCH_CURVE_PX, undefined, hidden) || viewport.pickEntity(x, y)?.kind === "edge";
        return other ? t("feature.starters.planePoint.notAPoint") : null;
      }
      if (typeof p === "string") return p;
      const c = curveAt(x, y, hidden);
      return p && !(c && typeof c !== "string" && onMiddleThird(c, p, x, y)) ? p : c;
    };
    const curveAt = (x: number, y: number, hidden: (w: THREE.Vector3) => boolean): PickedCurve | string | null => {
      const c = overlay.committedCurveAt(x, y, project, SKETCH_CURVE_PX, undefined, hidden);
      const found = c ? overlay.sketchEntity(store.document, c.sketchId, c.entityId) : null;
      if (c && found) {
        const up = v3(found.plane.n);
        const line = lineUnderCursor(found.entity, found.plane, x, y, project, SKETCH_CURVE_PX, hidden);
        if (line) return { kind: "sketch", sketch: c.sketchId, entity: line.entity, points: [v3(line.a), v3(line.b)], up };
        if (opts.straight) return opts.notStraight ?? t("feature.starters.planeAngle.notStraight");
        if (SIDED.has(found.entity.type)) return t("feature.starters.planeNormal.pickASide");
        const points = entityPolyline(found.entity).map((q) => v3(found.plane.to3D(q.x, q.y)));
        if (points.length < 2) return t("feature.starters.planeNormal.notACurve");
        return { kind: "sketch", sketch: c.sketchId, entity: c.entityId, points, up };
      }
      const hit = viewport.pickEntity(x, y);
      if (hit?.kind !== "edge") return null;
      if (!hit.edge.body) return t("feature.starters.planeAngle.noBody");
      if (opts.straight && hit.edge.points.length !== 2) return opts.notStraight ?? t("feature.starters.planeAngle.edgeNotStraight");
      return { kind: "edge", edge: hit.edge, selector: hit.selector };
    };
    const onMove = (e: PointerEvent) => {
      const c = pickAt(e.clientX, e.clientY);
      if (opts.points) {
        const lit = c && typeof c !== "string" && isPoint(c) ? new THREE.Vector3(...c.at) : null;
        overlay.setSnap(lit, "endpoint", viewport.camera);
        if (lit) overlay.setSnapScale(viewport.pixelWorldSize(lit) * 6);
      }
      if (c && typeof c !== "string" && c.kind === "sketch") {
        overlay.linkSketchEntities(store.document, c.sketch, [c.entity.split("~")[0]!], EDGE_HOVER);
        viewport.hoverEdge(null);
      } else {
        overlay.setLinkHighlight([]);
        viewport.hoverEdge(c && typeof c !== "string" && c.kind === "edge" ? c.edge : null);
      }
    };
    const finish = (e: Event, c: PickedCurve) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      cleanup();
      // the next frame, so this click cannot bleed into what the pick starts
      requestAnimationFrame(() => onPick(c));
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const c = pickAt(e.clientX, e.clientY);
      if (c === null) return; // empty space: the camera keeps the click
      if (typeof c === "string") {
        e.preventDefault();
        e.stopImmediatePropagation();
        toast(c, { kind: "warning" });
        return;
      }
      finish(e, c);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        cleanup();
        return;
      }
      const axis = e.key.toUpperCase();
      if (opts.axes && !e.ctrlKey && !e.metaKey && !e.altKey && (axis === "X" || axis === "Y" || axis === "Z")) {
        finish(e, { kind: "axis", axis });
      }
    };
    const cleanup = () => {
      pendingPickCleanup = null;
      setPlanePick(false);
      viewport.suspendPicking = false;
      viewport.hoverEdge(null);
      overlay.setLinkHighlight([]);
      if (opts.points) overlay.setSnap(null);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      setPrompt(null);
    };
    pendingPickCleanup = cleanup;
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
  }

  /** A picked body edge as the by:"match" fingerprint the sidecar authors off
   *  the real kernel edge (store.queryReferences), or why it could not be
   *  read. A point pick is never what is stored: it re-binds to the wrong edge
   *  in silence once an upstream size moves it. Tools stay locked while the
   *  sidecar answers, so nothing else starts on a half-made pick. */
  async function storedEdge(edge: EdgeRef, selector: Selector): Promise<(Selector & { fp?: EdgeFingerprint }) | string> {
    const ask = store.queryReferences([{ kind: "edge", body: edge.body!, sel: selector }], null);
    if (!ask) return t("feature.starters.planeAngle.cannotRead");
    setPlanePick(true);
    setPrompt(t("feature.starters.planeAngle.reading"));
    try {
      const r = (await ask)[0];
      const ent = r?.ok ? r.entities[0] : undefined;
      return ent ? ({ ...ent.sel, body: ent.body } as Selector & { fp?: EdgeFingerprint }) : t("feature.starters.planeAngle.cannotRead");
    } catch {
      return t("feature.starters.planeAngle.cannotRead");
    } finally {
      setPlanePick(false);
      setPrompt(null);
    }
  }

  /** A picked point as what a plane stores: a sketch point as it is, a body
   *  corner as the end of its edge, by that edge's fingerprint (storedEdge).
   *  WHICH end is read against the fingerprint's own direction, as the sidecar
   *  reads it back (_edge_corner). Or why it could not be read. */
  async function storedPoint(c: PickedPoint): Promise<PlanePoint | string> {
    if (c.kind === "sketchPoint") return c.ref;
    const edge = await storedEdge(c.edge, edgeSelectorFrom({ points: c.edge.points, body: c.edge.body })!);
    if (typeof edge === "string") return edge;
    if (!edge.fp) return t("feature.starters.planeAngle.cannotRead");
    const { mid, dir } = edge.fp;
    const along = (c.at[0] - mid[0]) * dir[0] + (c.at[1] - mid[1]) * dir[1] + (c.at[2] - mid[2]) * dir[2];
    return { kind: "vertex", edge, end: along > 0 ? 1 : 0 };
  }

  /** A picked straight line as what a plane stores, with where it is now, or why
   *  it cannot be used (`notStraight` for an edge that turns out curved). */
  async function storedLine(c: PickedCurve, notStraight: string): Promise<{ ref: PlaneLine; line: Line3 } | string> {
    if (c.kind === "sketch") {
      const [a, b] = c.points as [V3, V3];
      return { ref: { kind: "sketchLine", sketch: c.sketch, entity: c.entity }, line: lineBetween(a, b) };
    }
    if (c.kind !== "edge") return notStraight;
    const edge = await storedEdge(c.edge, c.selector);
    if (typeof edge === "string") return edge;
    if (edge.fp?.curve !== "line") return notStraight;
    return { ref: { kind: "edge", edge }, line: { p: [...edge.fp.mid], d: [...edge.fp.dir] } };
  }

  const lineBetween = (a: V3, b: V3): Line3 => ({
    p: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2],
    d: unit3([b[0] - a[0], b[1] - a[1], b[2] - a[2]]),
  });
  const samePlace = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < THROUGH_TOL;

  /** Plane at Angle: pick a straight line to turn about (a sketch line, a
   *  straight body edge, X/Y/Z for an origin axis, or two points: corners or
   *  sketch points, the line from the first to the second). A sketch line, or
   *  two points of one sketch, measures
   *  from its own sketch, so that is one click; an edge or an axis then asks
   *  for the face or plane to measure from, which has to lie along the line.
   *  The plane is made at 90 degrees, square to the reference, and selected so
   *  the inspector offers its Angle, Flip and Offset. */
  function createPlaneAtAngle() {
    const make = (hinge: PlaneHinge, p: V3, d: V3, ref: MidplaneRef, n: V3): boolean => {
      const plane = planeAtAngle(p, d, n, 90);
      if (!plane) return false;
      commitNew({ id: store.nextId(), type: "datumPlane", plane, hinge, angleFrom: ref, angle: 90 });
      setStatus(t("feature.starters.planeAngle.made"), "");
      return true;
    };
    const pickReference = (hinge: PlaneHinge, p: V3, d: V3) =>
      pickPlaneInteractive(t("feature.starters.planeAngle.pickReference"), (spec, face, planeId, more) => {
        const r = planeRefOf(spec, face, planeId, more);
        if (!r) toast(t("feature.starters.planeAngle.curved"), { kind: "warning" });
        else if (!make(hinge, p, d, r.ref, r.at.normal)) toast(t("feature.starters.planeAngle.pierces"), { kind: "warning" });
        else return;
        pickReference(hinge, p, d);
      }, null, { datums: true, sketches: true });
    const pickSecondPoint = (first: PickedPoint, a: PlanePoint) =>
      pickCurveInteractive(t("feature.starters.planeAngle.pickSecondPoint"), { straight: true, axes: false, points: "only" }, (c) => {
        if (!isPoint(c)) return;
        if (samePlace(first.at, c.at)) {
          toast(t("feature.starters.planePoint.samePoint"), { kind: "warning" });
          pickSecondPoint(first, a);
          return;
        }
        void storedPoint(c).then((b) => {
          if (typeof b === "string") {
            toast(b, { kind: "warning" });
            pickSecondPoint(first, a);
            return;
          }
          const { p, d } = lineBetween(first.at, c.at);
          const hinge: PlaneHinge = { kind: "points", points: [a, b] };
          if (c.kind === "sketchPoint" && a.kind === "sketchPoint" && a.sketch === c.ref.sketch) make(hinge, p, d, { sketch: a.sketch }, c.up);
          else pickReference(hinge, p, d);
        });
      });
    pickCurveInteractive(t("feature.starters.planeAngle.pickLine"), { straight: true, axes: true, points: "also" }, (c) => {
      if (isPoint(c)) {
        void storedPoint(c).then((a) => {
          if (typeof a === "string") toast(a, { kind: "warning" });
          else pickSecondPoint(c, a);
        });
        return;
      }
      if (c.kind === "sketch") {
        const { p, d } = lineBetween(...(c.points as [V3, V3]));
        make({ kind: "sketchLine", sketch: c.sketch, entity: c.entity }, p, d, { sketch: c.sketch }, c.up);
        return;
      }
      if (c.kind === "axis") {
        pickReference({ kind: "axis", axis: c.axis }, [0, 0, 0], AXIS_DIR[c.axis]);
        return;
      }
      void storedEdge(c.edge, c.selector).then((sel) => {
        if (typeof sel === "string") {
          toast(sel, { kind: "warning" });
          return;
        }
        if (sel.fp?.curve !== "line") {
          toast(t("feature.starters.planeAngle.edgeNotStraight"), { kind: "warning" });
          return;
        }
        pickReference({ kind: "edge", edge: sel }, [...sel.fp.mid], [...sel.fp.dir]);
      });
    });
    clearSelectionForCreate();
  }

  /** Plane Normal to Edge: pick a sketch curve or a body edge, and a plane
   *  lands square to it at its start, the plane a sweep profile is drawn on.
   *  Selected, so the inspector offers its Position along (0 the start, 1 the
   *  end) and its Offset. */
  function createPlaneNormal() {
    const make = (path: PlanePath, points: V3[], up: V3 | null) => {
      const plane = planeNormalTo(points, 0, up);
      if (!plane) {
        toast(t("feature.starters.planeNormal.notACurve"), { kind: "warning" });
        return;
      }
      commitNew({ id: store.nextId(), type: "datumPlane", plane, normalTo: path, along: 0 });
      setStatus(t("feature.starters.planeNormal.made"), "");
    };
    pickCurveInteractive(t("feature.starters.planeNormal.pickPath"), { straight: false, axes: false }, (c) => {
      if (c.kind === "sketch") {
        make({ kind: "sketchCurve", sketch: c.sketch, entity: c.entity }, c.points, c.up);
        return;
      }
      if (c.kind !== "edge") return;
      const points = c.edge.points.map((q) => [...q] as V3);
      void storedEdge(c.edge, c.selector).then((sel) => {
        if (typeof sel === "string") {
          toast(sel, { kind: "warning" });
          return;
        }
        make({ kind: "edge", edge: sel }, sel.fp ? orientLikeFingerprint(points, [...sel.fp.mid], [...sel.fp.dir]) : points, null);
      });
    });
    clearSelectionForCreate();
  }

  /** A plane made and selected, so the inspector offers its Offset. */
  const addPlane = (f: Omit<Extract<Feature, { type: "datumPlane" }>, "id" | "type">, made: string) => {
    const id = store.nextId();
    store.addFeature({ id, type: "datumPlane", ...f });
    selectFeature(id);
    setStatus(made, "");
  };

  /** Plane Through 3 Points: three corners or sketch points. The first is the
   *  plane's origin and its X runs toward the second. A pick that cannot be used
   *  (the same place again, a third point on the line of the first two, a corner
   *  that cannot be read) says why and asks for that point again. */
  function createPlaneThreePoints() {
    const prompts = [
      t("feature.starters.planeThreePoints.pick1"),
      t("feature.starters.planeThreePoints.pick2"),
      t("feature.starters.planeThreePoints.pick3"),
    ] as const;
    const pick = (got: { ref: PlanePoint; at: V3 }[]) =>
      pickCurveInteractive(prompts[got.length]!, { straight: false, axes: false, points: "only" }, (c) => {
        if (!isPoint(c)) return;
        const again = (why: string) => {
          toast(why, { kind: "warning" });
          pick(got);
        };
        const [a, b] = got;
        if (got.some((g) => samePlace(g.at, c.at))) {
          again(t("feature.starters.planePoint.samePoint"));
          return;
        }
        const plane = a && b ? planeThroughPoints(a.at, b.at, c.at) : undefined;
        if (plane === null) {
          again(t("feature.starters.planeThreePoints.inLine"));
          return;
        }
        void storedPoint(c).then((ref) => {
          if (typeof ref === "string") again(ref);
          else if (a && b && plane) addPlane({ plane, throughPoints: [a.ref, b.ref, ref] }, t("feature.starters.planeThreePoints.made"));
          else pick([...got, { ref, at: c.at }]);
        });
      });
    pick([]);
    clearSelectionForCreate();
  }

  /** Plane Through 2 Edges: two straight edges or sketch lines, parallel or
   *  meeting. Two that are skew, or on one line, say so and the second is asked
   *  for again: the first was fine. */
  function createPlaneTwoEdges() {
    const notStraight = t("feature.starters.planeTwoEdges.notStraight");
    type Picked = { ref: PlaneLine; line: Line3 };
    const pick = (first: Picked | null) =>
      pickCurveInteractive(
        t(first ? "feature.starters.planeTwoEdges.pickSecond" : "feature.starters.planeTwoEdges.pickFirst"),
        { straight: true, axes: false, notStraight },
        (c) =>
          void storedLine(c, notStraight).then((r) => {
            const plane = typeof r !== "string" && first ? planeThroughLines(first.line, r.line) : null;
            if (typeof r === "string") toast(r, { kind: "warning" });
            else if (!first) first = r;
            else if (plane === "skew") toast(t("feature.starters.planeTwoEdges.skew"), { kind: "warning" });
            else if (plane === "sameLine") toast(t("feature.starters.planeTwoEdges.sameLine"), { kind: "warning" });
            else if (plane) {
              addPlane({ plane, throughLines: [first.ref, r.ref] }, t("feature.starters.planeTwoEdges.made"));
              return;
            }
            pick(first);
          }),
      );
    pick(null);
    clearSelectionForCreate();
  }

  // Right-click → "Offset plane from face": same as Datum Plane but the source is
  // the right-clicked face (no separate pick step) — so the caller, not a pick
  // here, supplies the face anchor.
  function offsetPlaneFromFace(face: PlaneDef, anchor?: Selector) {
    if (busy()) return;
    const src = new SketchPlane(face);
    planeOffset.start(src, (def) => {
      if (!def) { refreshInspector(); return; }
      commitNew({ id: store.nextId(), type: "datumPlane", plane: face, ...(anchor ? { face: anchor } : {}), offset: offsetAlong(def, src) });
    });
    clearSelectionForCreate();
  }

  /** Sketch `id`, or null after saying it no longer exists: an entry point
   *  that refuses has to say why (see busy() above). */
  function sketchById(id: string): Extract<Feature, { type: "sketch" }> | null {
    const f = store.document.features.find((x) => x.id === id);
    if (f?.type === "sketch") return f;
    setStatus(t("feature.starters.sketchGone"), "");
    return null;
  }

  // Copy sketch to plane (right-click a sketch, Doug 27): pick a base plane, a
  // construction plane or a flat face, and a copy of the sketch lands on it with
  // its constraints, dimensions and parameter expressions. Projected geometry
  // comes across as plain curves (sketchPlaneEdits.copySketch).
  function copySketchToPlane(sketchId: string) {
    if (busy()) return;
    if (!sketchById(sketchId)) return;
    pickPlaneInteractive(t("feature.starters.pickCopyTarget"), (spec, face, planeId) => {
      const id = store.copySketchToPlane(sketchId, { plane: spec, ...(planeId ? { planeId } : {}), ...(face ? { face } : {}) });
      if (!id) { setStatus(t("feature.starters.sketchGone"), ""); return; }
      created(id);
    }, CURVED_FACE_NOTE, { datums: true });
  }

  // Move sketch plane (right-click a sketch, Doug L3): the Offset Plane arrow,
  // seated on the plane the sketch sits on now. Committing parks the sketch on
  // a datum plane (sketchPlaneEdits.moveSketchPlane) and selects it, so the
  // inspector shows the Offset that moves it from then on.
  function moveSketchPlane(sketchId: string) {
    if (busy()) return;
    const s = sketchById(sketchId);
    if (!s) return;
    // the same two refusals as opening the sketch to edit it (main.ts editFeature)
    if (store.isSuppressed(sketchId)) { setStatus(t("status.unsuppressToEdit"), ""); return; }
    if (store.document.features.indexOf(s) >= store.rollbackIndex) { setStatus(t("status.rollForwardToEdit"), ""); return; }
    const blocked = moveSketchPlaneBlocker(store.document, sketchId);
    if (blocked) { setStatus(blocked, ""); return; }
    // Where the sketch IS, not its cached `plane`: a face-anchored sketch has
    // moved with its face, and a datum's Offset may have been edited, since the
    // cache was written (planeOf).
    const from = planeDefOf(planeOf(s, store.buildState.result?.planes, store.document.features));
    const src = new SketchPlane(onSketchCurves(s, from));
    planeOffset.start(src, (def) => {
      const delta = def ? offsetAlong(def, src) : 0;
      // nothing moved: no datum to add and no undo step to leave behind
      if (!delta) { refreshInspector(); return; }
      const moved = store.moveSketchPlane(sketchId, delta, from);
      if (!moved) { setStatus(t("feature.starters.sketchGone"), ""); refreshInspector(); return; }
      if (moved.leftShared) toast(t("feature.starters.sketchPlaneDetached"));
      if (picksAfter(sketchId)) toast(t("feature.starters.sketchPlaneMovedPicks"), { kind: "warning" });
      created(moved.datumId);
    }, t("feature.planeOffset.moveSketchPrompt"));
    clearSelectionForCreate();
  }

  /** `plane` with its origin slid, within the plane, to the middle of sketch
   *  `s`'s curves: where Move sketch plane's arrow and Offset box stand. On a
   *  face the plane's own origin is the WORLD origin projected onto the face,
   *  which on a part away from the origin is off screen. The offset is
   *  measured along the normal, so this changes where the arrow is drawn and
   *  nothing about the value. A sketch with no curves (empty, or text only)
   *  keeps the plane's origin. */
  function onSketchCurves(s: Extract<Feature, { type: "sketch" }>, plane: PlaneDef): PlaneDef {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of resolveEntities(s, store.document.parameters).flatMap(entityPolyline)) {
      minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
    }
    if (![minX, minY, maxX, maxY].every(Number.isFinite)) return plane;
    const c = new SketchPlane(plane).to3D((minX + maxX) / 2, (minY + maxY) / 2);
    return { ...plane, origin: [c.x, c.y, c.z] };
  }

  /** True when a feature after sketch `sketchId` finds its edges or faces by
   *  position (a fillet, chamfer, press/pull...). Moving the sketch moves its
   *  bodies, and such a pick can then land on a different edge or face with no
   *  error. A sketch, datum plane or split on a face is left out: the builder
   *  re-finds that face along its own normal (_face_anchored_plane), so it
   *  follows. Shifting the picks along with the body needs to know which
   *  bodies the sketch built, which nothing records yet. */
  function picksAfter(sketchId: string): boolean {
    const feats = store.document.features;
    return feats
      .slice(feats.findIndex((f) => f.id === sketchId) + 1)
      .some((f) => f.type !== "sketch" && f.type !== "datumPlane" && f.type !== "split" && picksByPosition(f));
  }

  // signed distance of an offset-tool result from its source plane, along the
  // source normal (mm) — the editable `offset` we store on the datum.
  function offsetAlong(def: PlaneDef, src: SketchPlane): number {
    return (
      (def.origin[0] - src.origin.x) * src.n.x +
      (def.origin[1] - src.origin.y) * src.n.y +
      (def.origin[2] - src.origin.z) * src.n.z
    );
  }

  // Split Body: a docked panel with two fields, Body to split and Splitting
  // tool, filled by clicking the model or the Browser (splitTool.ts).
  //
  // It replaced three modal steps: "keep which side?", a list of every body by
  // name (340 near-identical names on an imported assembly), then a plane
  // pick. It also retires a trap: a selected datum plane used to switch this
  // command to "cut every visible body" there and then, with no way to say
  // which. A selected datum now just fills the Tool field, and "All visible
  // bodies" is a choice the user makes on purpose.
  //
  // `seed` is what a right-click already named: the Browser row a body menu
  // was opened on, or the datum a plane menu was opened on.
  function startSplit(seed?: SplitSeed) {
    if (busy()) return;
    if (needsBody(t("tool.split"))) return;
    const selId = getSelectedFeature();
    const sel = selId ? store.document.features.find((f) => f.id === selId) : null;
    split.start({ seed, selectedDatum: sel?.type === "datumPlane" ? sel.id : null }, created);
    clearSelectionForCreate();
  }

  /** Bodies a boolean tool can act on: every body except imported scans, which
   *  have no B-rep and would only come back from the sidecar as a refusal. */
  function solidBodies() {
    return (store.buildState.result?.bodies ?? []).filter((b) => !b.meshOnly);
  }

  // Combine: boolean-join/cut/intersect bodies. With exactly two bodies the first
  // is the (kept) target and the second the tool; with more, you pick the target
  // and the tool body so cut/intersect direction is unambiguous.
  async function startCombine() {
    if (busy()) return;
    const bodies = solidBodies();
    if (bodies.length < 2) {
      setStatus(t("feature.starters.combine.needsTwo"), "");
      return;
    }
    const op = await choose<"join" | "cut" | "intersect">(t("feature.starters.combine.title"), [
      { value: "join", label: t("feature.op.join"), hint: t("feature.starters.combine.joinHint") },
      { value: "cut", label: t("feature.op.cut"), hint: t("feature.starters.combine.cutHint") },
      { value: "intersect", label: t("feature.op.intersect"), hint: t("feature.starters.combine.intersectHint") },
    ]);
    if (!op) return;

    // If the user already multi-selected bodies (Ctrl+click in the tree/viewport),
    // combine those directly: the first is the kept target, the rest are tools —
    // no dialogs. Otherwise fall back to picking a target (when ambiguous) and a
    // multi-select checklist of tool bodies.
    const pre = viewport.getSelectedBodies().filter((id) => bodies.some((b) => b.id === id));
    let target: string;
    let tools: string[];
    if (pre.length >= 2) {
      const first = pre[0];
      if (first === undefined) return;
      target = first;
      tools = pre.slice(1);
    } else {
      // ONE selected body (e.g. right-click → "Combine with…") is the kept target;
      // with none, pick a target when ambiguous. Tools come from the checklist.
      const t0 = pre[0] ?? bodies[0]?.id;
      if (t0 === undefined) return;
      target = t0;
      if (!pre.length && bodies.length > 2) {
        const picked = await chooseBody(t("feature.starters.combine.target"), bodies);
        if (!picked) return;
        target = picked;
      }
      const candidates = bodies.filter((b) => b.id !== target);
      if (candidates.length > 1) {
        const { chooseMulti } = await import("../ui/choice");
        const picked = await chooseMulti<string>(
          t("feature.starters.combine.tools"),
          candidates.map((b) => ({ value: b.id, label: store.bodyName(b.id) ?? b.name })),
          { min: 1, confirmLabel: t("tool.combine") },
        );
        if (!picked) return;
        tools = picked;
      } else {
        tools = candidates.map((b) => b.id);
      }
    }
    viewport.setSelectedBodies([]); // consumed tools would dangle; clear the selection
    // joinTouchingOnly: a new Combine keeps every piece it joins (types.ts).
    commitNew({ id: store.nextId(), type: "combine", operation: op, target, tools, joinTouchingOnly: true });
  }

  /** Pick one body by name from the rebuild's body list (returns its id). Labels use
   *  the sidebar rename override (store.bodyName) so the picker matches the browser
   *  tree — otherwise a renamed "Bracket" shows as the default "Body1" here. */
  function chooseBody(title: string, bodies: { id: string; name: string }[]): Promise<string | null> {
    return choose<string>(title, bodies.map((b) => ({ value: b.id, label: store.bodyName(b.id) ?? b.name })));
  }

  // Simplify Mesh: merge near-coplanar facets of the active (imported) body into
  // fewer, larger faces. Tune the angular tolerance in the inspector (higher =
  // fewer faces, but coarsens curved regions).
  async function startSimplifyMesh() {
    if (busy()) return;
    if (needsBody(t("tool.simplifyMesh"))) return;
    const on = await targetBody(t("tool.simplifyMesh"));
    if (!on) return;
    commitNew({ id: store.nextId(), type: "simplifyMesh", tolerance: 1, ...on });
  }

  /** The bodies the selection names: the selected bodies, or, with none, the
   *  bodies that own the selected faces and edges (a click on a body in the
   *  model selects a face of it, not the body). Only bodies of the model as
   *  built now. */
  function selectedBodyIds(): string[] {
    const live = new Set((store.buildState.result?.bodies ?? []).map((b) => b.id));
    const picked = viewport.getSelectedBodies().filter((id) => live.has(id));
    if (picked.length) return picked;
    const owners = new Set<string>();
    for (const faceId of viewport.getSelectedFaceIds()) {
      const id = viewport.faceIdToBodyId(faceId);
      if (id) owners.add(id);
    }
    for (const sel of viewport.selectedEdgeSelectors()) if (sel.body) owners.add(sel.body);
    return [...owners].filter((id) => live.has(id));
  }

  /** What a whole-body tool (Mirror, Pattern, Scale, Simplify Mesh) is made
   *  on, as the fields to spread into its feature (`selectedBodyPick`): the ONE body
   *  the selection names, by its id and by where it comes from. Nothing when
   *  nothing is selected, or when the selected body is the newest one, which
   *  the tool takes anyway (the Inspector's Body row says so): the feature is
   *  then exactly what these tools always wrote. With several bodies selected
   *  it asks which; null when that is cancelled.
   *
   *  These tools wrote no body at all, so the sidecar could only ever reach
   *  the newest one: Body1 selected, Mirror pressed, and Body2 was mirrored
   *  without a word. Move has always read the selection (startMove). */
  async function targetBody(tool: string): Promise<BodyPick | null> {
    const built = store.buildState.result?.bodies ?? [];
    const ids = selectedBodyIds();
    if (ids.length <= 1) return ids[0] ? selectedBodyPick(built, ids[0]) : {};
    const body = await chooseBody(t("feature.starters.whichBody", { tool }), built.filter((b) => ids.includes(b.id)));
    return body ? selectedBodyPick(built, body) : null;
  }

  // Clean Up: repair boolean rot on all bodies at this point in the timeline —
  // unify glued/overlapping solids, then collapse facet debris (slivers +
  // near-coplanar staircases). Booleans on ragged imports re-manufacture debris,
  // so run it again after a heavy Press/Pull / Combine session to keep Delete
  // Face and downstream booleans reliable. Best-effort in the sidecar: a body it
  // can't confidently clean passes through unchanged.
  function startCleanUp() {
    if (busy()) return;
    if (needsBody(t("tool.cleanUp"))) return;
    commitNew({ id: store.nextId(), type: "cleanUp", fit: 2 });
    setStatus(t("feature.starters.cleanUpAdded"), "");
  }

  // Scale: resize the selected body (the newest one when none is selected, see
  // targetBody) about the origin (handy for fixing the units of an import).
  // Default factor 1 — set it in the inspector.
  async function startScale() {
    if (busy()) return;
    if (needsBody(t("tool.scale"))) return;
    const on = await targetBody(t("tool.scale"));
    if (!on) return;
    commitNew({ id: store.nextId(), type: "scale", factor: 1, ...on });
  }

  // Move: translate / rotate the selected bodies (or the active one), typed in
  // the Move panel or dragged on the arrows.
  function startMove() {
    if (busy()) return;
    if (needsBody(t("tool.move"))) return;
    const bodies = store.buildState.result?.bodies ?? [];
    let ids = viewport.getSelectedBodies();
    // A datum plane is a FEATURE, never a body, so it can never be in
    // getSelectedBodies() — and the "none selected → active body" convenience
    // below then silently started dragging an unrelated body instead. Selecting
    // an offset plane and reaching for Move is an obvious gesture (there is no
    // other way to move one), and it moved the wrong thing without a word.
    // Related: field report df10c0b3, "then move the offset plane and expect the
    // surface to move with the offset plane... does not visibly do this".
    if (!ids.length) {
      const sel = getSelectedFeature();
      const f = sel ? store.document.features.find((x) => x.id === sel) : null;
      if (f?.type === "datumPlane") {
        setStatus(t("feature.starters.move.datumPlane"), "");
        return;
      }
    }
    if (!ids.length && bodies.length) {
      const lastBody = bodies[bodies.length - 1];
      if (lastBody) ids = [lastBody.id]; // none selected → active body
    }
    if (!ids.length) {
      setStatus(t("feature.starters.move.selectBody"), "");
      return;
    }
    moveTool.start(ids, created);
    clearSelectionForCreate();
  }

  // Mirror: choose the symmetry plane, XY/XZ/YZ or a construction plane by id
  // (GH #64; the sidecar resolves the id where the mirror runs, so the mirror
  // follows the plane). Mirrors the selected body (the newest one when none is
  // selected, see targetBody) and unions the reflection.
  // `planeId` (a construction plane's right-click entry) skips the chooser.
  async function startMirror(planeId?: string) {
    if (busy()) return;
    if (needsBody(t("tool.mirror"))) return;
    // Read before the plane is asked for: the selection is what the user had
    // when they pressed Mirror.
    const on = await targetBody(t("tool.mirror"));
    if (!on) return;
    // Only the planes that exist where the mirror lands: it is inserted at the
    // rollback marker, and a suppressed plane is not built.
    const datums = store.document.features
      .filter((f, i) => i < store.rollbackIndex && !store.isSuppressed(f.id) && f.type === "datumPlane")
      .map((f) => ({ value: f.id, label: planeLabel(store.document.features, f.id) }));
    // XY / XZ / YZ are plane names, not prose — they stay as written.
    const plane = planeId ?? await choose<string>(t("feature.starters.mirror.title"), [
      { value: "XY", label: "XY" },
      { value: "XZ", label: "XZ" },
      { value: "YZ", label: "YZ" },
      ...datums,
    ]);
    if (!plane) return;
    commitNew({ id: store.nextId(), type: "mirror", plane, ...on });
  }

  // Revolve/Loft boolean into the active body (New/Join/Cut) the same way extrude
  // does, instead of the old silent overwrite of the active body's shape — so ask
  // upfront, same as the extrude op modal, just without the no-op-guess sorting.
  async function chooseSolidOperation(title: string): Promise<"new" | "join" | "cut" | null> {
    return choose<"new" | "join" | "cut">(title, [
      { value: "new", label: t("feature.op.newBody"), hint: t("feature.starters.solidOp.newHint") },
      { value: "join", label: t("feature.op.join"), hint: t("feature.starters.solidOp.joinHint") },
      { value: "cut", label: t("feature.op.cut"), hint: t("feature.starters.solidOp.cutHint") },
    ]);
  }

  /** The profile a Revolve or a Sweep is made from: the selected areas of ONE
   *  sketch, as the fields the feature stores them in (`areas`, exactly an
   *  Extrude's), or, with nothing selected and a single area in sight, that
   *  area's whole sketch with no fields at all, which is what both always
   *  wrote. Null when there is nothing to take.
   *
   *  Both tools read the selection only for its sketch id: every profile of
   *  that sketch was revolved or swept, and the hole of the one clicked was
   *  filled (a ring swept to a solid rod), with no message. Areas selected in
   *  a second sketch cannot join the first's, so they are left out in words. */
  function pickedProfile(tool: string): { wr: WorldRegion; areas: Partial<ProfileAreas> } | null {
    const selected = overlay.selectedRegions();
    const wr = selected[0] ?? (overlay.regions.length === 1 ? overlay.regions[0] : null);
    if (!wr) return null;
    if (!selected.length) return { wr, areas: {} };
    const mine = selected.filter((r) => r.sketchId === wr.sketchId);
    if (mine.length < selected.length) toast(t("feature.starters.profileOneSketch", { tool }), { kind: "warning" });
    return { wr, areas: profileAreas(mine) };
  }

  // Revolve: spin a sketch profile around the X/Y/Z axis (defaults to a full 360°;
  // edit the angle in the inspector for a partial revolve). Uses the selected
  // profile areas (pickedProfile), or the only one if the sketch has just a
  // single profile.
  async function startRevolve() {
    if (busy()) return;
    const picked = pickedProfile(t("tool.revolve"));
    if (!picked) {
      setStatus(t("feature.starters.revolve.needsProfile"), "");
      return;
    }
    const { wr, areas } = picked;
    const axis = await choose<"X" | "Y" | "Z">(t("feature.starters.revolve.axisTitle"), [
      { value: "X", label: t("feature.starters.axis.x") },
      { value: "Y", label: t("feature.starters.axis.y") },
      { value: "Z", label: t("feature.starters.axis.z") },
    ]);
    if (!axis) return;
    const operation = await chooseSolidOperation(t("feature.starters.revolve.opTitle"));
    if (!operation) return;
    commitNew({
      id: store.nextId(), type: "revolve", sketch: wr.sketchId, ...areas, axis, angle: 360, operation, joinTouchingOnly: true,
    });
  }

  // Loft: interactive Fusion-style tool — click profiles in order, the loft
  // previews live once two are picked (see LoftTool). Any profiles already
  // selected in the model view seed the tool.
  function startLoft() {
    if (busy()) return;
    loftTool.start(created);
    clearSelectionForCreate();
  }

  type SketchFeature = Extract<Feature, { type: "sketch" }>;

  /** The circles in a sketch a helix can wind around: drawn, construction or
   *  projected, as long as they carry an id to be named by. */
  function helixCircles(sk: SketchFeature): { id: string; x: number; y: number; r: number }[] {
    const params = store.document.parameters;
    const out: { id: string; x: number; y: number; r: number }[] = [];
    for (const e of sk.entities) {
      if (!e.id) continue;
      if (e.type === "circle") {
        out.push({ id: e.id, x: resolveNum(e.x ?? 0, params), y: resolveNum(e.y ?? 0, params), r: resolveNum(e.radius, params) });
      } else if (e.type === "projected" && e.curve.kind === "circle") {
        out.push({ id: e.id, x: e.curve.x, y: e.curve.y, r: e.curve.r });
      }
    }
    return out;
  }

  /** Whether a sketch has a curve a plain sweep could follow. Mirrors the
   *  sidecar's path wire: construction geometry never joins it, and a circle
   *  or a rectangle only ever makes an area. */
  function hasPathCurve(sk: SketchFeature): boolean {
    return sk.entities.some((e) =>
      !e.construction &&
      (e.type === "line" || e.type === "arc" || e.type === "spline" || e.type === "polygon" || e.type === "slot" ||
        (e.type === "projected" && e.curve.kind !== "circle" && e.curve.kind !== "point")));
  }

  // How many points of a profile's boundary the helix guesses probe, at most.
  // A thread profile is a handful of corners and gets every one; a circle's
  // many tessellated points are thinned to this.
  const PROFILE_PROBES = 16;

  /** A profile area's anchor point and points around its outer boundary, in
   *  world space. */
  function profileProbes(wr: WorldRegion): THREE.Vector3[] {
    const loop = wr.region.loop;
    const step = Math.max(1, Math.ceil(loop.length / PROFILE_PROBES));
    const out = [wr.interior3D];
    for (let i = 0; i < loop.length; i += step) {
      const p = loop[i]!;
      out.push(wr.plane.to3D(p.x, p.y));
    }
    return out;
  }

  // A helix's pitch and turns, asked before anything is committed, like the
  // shell thickness below: Enter straight away takes these.
  const HELIX_PITCH_MM = 1;
  const HELIX_TURNS = 10;
  let helixDim: DimInput | null = null;

  function askHelixSize(at: { x: number; y: number }): Promise<{ pitch: number; turns: number } | null> {
    const dim = (helixDim ??= new DimInput());
    // The busy flag the shell prompt holds, for the same reason: no other tool
    // may start underneath an open box, and every exit has to clear it.
    setPlanePick(true);
    setPrompt(t("feature.starters.sweep.helixPrompt"));
    return new Promise((resolve) => {
      const close = (size: { pitch: number; turns: number } | null) => {
        setPlanePick(false);
        setPrompt(null);
        dim.hide();
        window.removeEventListener("keydown", onEsc, true);
        resolve(size);
      };
      function onEsc(e: KeyboardEvent) {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopImmediatePropagation();
        close(null);
      }
      window.addEventListener("keydown", onEsc, true);
      dim.show(
        [
          { name: "pitch", label: t("feature.dim.pitch"), kind: "length" },
          { name: "turns", label: t("feature.dim.turns"), kind: "count" },
        ],
        () => {
          const pitch = dim.getValue("pitch");
          const turns = dim.getValue("turns");
          if (pitch === null || turns === null || !(pitch > 0) || !(turns > 0)) {
            close(null);
            setStatus(t("feature.starters.sweep.helixZero"), "");
            return;
          }
          close({ pitch, turns });
        },
        () => close(null),
      );
      dim.position(at.x, at.y);
      dim.seed("pitch", HELIX_PITCH_MM);
      dim.seed("turns", HELIX_TURNS);
      dim.focus();
    });
  }

  /** Sweep a profile around a helix on one of `circles` in `pathSketch` (Doug
   *  30: cutting internal threads into 3D-printed parts). Asks which circle
   *  when there are several, then the pitch and turns, then the operation. */
  async function startHelixSweep(
    wr: WorldRegion,
    areas: Partial<ProfileAreas>,
    pathSketch: SketchFeature,
    circles: { id: string; x: number; y: number; r: number }[],
  ) {
    let circle = circles[0];
    if (circles.length > 1) {
      const picked = await choose<string>(
        t("feature.starters.sweep.pickCircle"),
        circles.map((c, i) => ({
          value: c.id,
          label: t("feature.starters.sweep.circleLabel", { n: i + 1, d: fieldText(2 * c.r), unit: getUnit() }),
        })),
      );
      circle = circles.find((c) => c.id === picked);
    }
    if (!circle) return;
    const plane = new SketchPlane(planeOf(pathSketch, store.buildState.result?.planes));
    const size = await askHelixSize(viewport.projectToScreen(plane.to3D(circle.x, circle.y)));
    if (!size) return;
    // Guessed from the profile's own area, the way Extrude guesses: a profile
    // with material in it, or a pitch either way along the axis, is cutting a
    // thread; one in the open is a coil. Probed around its boundary as well as
    // at its anchor point. A thread profile is thin and reaches into the bore,
    // so the anchor alone can sit in the hole or the air while the tip is in
    // the wall (one drawn ON a face straddles it, and the anchor lands on the
    // surface, where inside and outside is a coin toss).
    const probes = profileProbes(wr);
    const solidAt = (shift: number) =>
      probes.some((p) => viewport.pointInSolid(p.clone().addScaledVector(plane.n, shift)));
    const ahead = solidAt(size.pitch);
    const behind = solidAt(-size.pitch);
    const guess = solidAt(0) || ahead || behind ? "cut" : "new";
    const ops = [
      { value: "cut" as const, label: t("feature.op.cut"), hint: t("feature.starters.solidOp.cutHint") },
      { value: "join" as const, label: t("feature.op.join"), hint: t("feature.starters.solidOp.joinHint") },
      { value: "new" as const, label: t("feature.op.newBody"), hint: t("feature.starters.solidOp.newHint") },
    ];
    ops.sort((a, b) => (a.value === guess ? -1 : b.value === guess ? 1 : 0)); // default first
    const operation = await choose(t("feature.starters.sweep.helixOpTitle"), ops);
    if (!operation) return;
    // Which way the helix runs follows from what it is for, so it is decided
    // only once the operation is known. It runs along the circle's normal
    // unless the material says otherwise. A Cut runs INTO the material: a
    // circle drawn on a part's top face points out of the part, and a thread
    // cut along it would cut nothing. A Join or a New Body runs into the OPEN:
    // a coil standing on a plate grows up off it, not down through it. Flip
    // direction in the Inspector undoes either guess, and a Cut that misses
    // says so.
    const flip = operation === "cut" ? behind && !ahead : ahead && !behind;
    commitNew({
      id: store.nextId(), type: "sweep", profile: wr.sketchId, ...areas, path: pathSketch.id,
      helixCircle: circle.id, pitch: size.pitch, turns: size.turns, ...(flip ? { flip: true } : {}), operation,
      joinTouchingOnly: true, // a new sweep joins only what it touches (types.ts)
    });
  }

  // Sweep: select a closed profile region, then pick a second (open) sketch as the
  // path — or pre-select BODY EDGES in the viewport and they become the path
  // instead (#16). The profile should sit at the start of the path, roughly
  // perpendicular. A path sketch with a circle in it can be a HELIX instead:
  // the profile winds around the circle's axis (Doug 30).
  //
  // With no edges pre-selected and body edges on screen, the path question
  // also offers picking them in the tool, after the sketches (Doug: "select existing non-planar
  // geometry edges for a sweep the same way you can for a bevel or fillet"),
  // because nothing ever told anyone the pre-selection existed. The Fillet
  // edge picker does the picking: one click takes the edge's whole smooth run
  // round a rim, Shift-click one edge, click a picked edge to drop it.
  async function startSweep() {
    if (busy()) return;
    // The selected areas of the profile sketch ride on every sweep made below
    // (pickedProfile): a ring sweeps a tube, not a rod.
    const picked = pickedProfile(t("tool.sweep"));
    if (!picked) {
      setStatus(t("feature.starters.sweep.needsProfile"), "");
      return;
    }
    const { wr, areas } = picked;
    // Edges win over a sketch path when both are available: picking edges is an
    // explicit act aimed at this command, whereas a path sketch merely exists in
    // the document. Same pre-selection the Fillet/Chamfer hint advertises, so
    // there is nothing new to learn — and it is the only route to a path that
    // does not lie in a plane, which is what was asked for.
    // This route asks nothing, so it keeps the New Body it always made; the
    // picker route below asks the operation and offers Join first.
    const pathEdges = viewport.selectedEdgeSelectors();
    if (pathEdges.length) {
      viewport.clearSelection(); // consumed — leaving it lit would re-apply on the next run
      commitNew({
        id: store.nextId(), type: "sweep", profile: wr.sketchId, ...areas, pathEdges, operation: "new", joinTouchingOnly: true,
      });
      return;
    }
    const all = store.document.features.filter((f) => f.type === "sketch");
    const candidates = all.filter((f) => f.id !== wr.sketchId);
    const label = (id: string) => t("feature.starters.sweep.sketchLabel", { n: all.findIndex((f) => f.id === id) + 1 });
    const edgesOnScreen = viewport.visibleEdgeLines().length > 0;
    const pickEdges = () => {
      edgeFeature.start("sweep", created, { type: "sweep", profile: wr.sketchId, ...areas, operation: "join", joinTouchingOnly: true });
      clearSelectionForCreate();
    };
    if (candidates.length === 0) {
      if (edgesOnScreen) return pickEdges();
      setStatus(t("feature.starters.sweep.needsPath"), "");
      return;
    }
    const c0 = candidates[0];
    if (!c0) return;
    let pathId = c0.id;
    if (edgesOnScreen) {
      const EDGES = "\u0000edges"; // not a feature id: ids never hold a NUL
      // The sketches first: Enter takes the first option, and it has to keep
      // doing what it did before body edges were offered.
      const picked = await choose<string>(t("feature.starters.sweep.pickPathOrEdges"), [
        ...candidates.map((f) => ({ value: f.id, label: label(f.id) })),
        { value: EDGES, label: t("feature.starters.sweep.bodyEdges"), hint: t("feature.starters.sweep.bodyEdgesHint") },
      ]);
      if (!picked) return;
      if (picked === EDGES) return pickEdges();
      pathId = picked;
    } else if (candidates.length > 1) {
      const picked = await choose<string>(t("feature.starters.sweep.pickPath"), candidates.map((f) => ({ value: f.id, label: label(f.id) })));
      if (!picked) return;
      pathId = picked;
    }
    // A circle with nothing else to follow can only mean a helix. With both,
    // following the curves stays first: it is what the same sketch did before.
    const pathSketch = candidates.find((f) => f.id === pathId) as SketchFeature;
    const circles = helixCircles(pathSketch);
    if (circles.length) {
      const kind = hasPathCurve(pathSketch)
        ? await choose<"path" | "helix">(t("feature.starters.sweep.pathOrHelix"), [
            { value: "path", label: t("feature.starters.sweep.followPath"), hint: t("feature.starters.sweep.followPathHint") },
            { value: "helix", label: t("feature.starters.sweep.helix"), hint: t("feature.starters.sweep.helixHint") },
          ])
        : "helix";
      if (!kind) return;
      if (kind === "helix") return startHelixSweep(wr, areas, pathSketch, circles);
    }
    commitNew({
      id: store.nextId(), type: "sweep", profile: wr.sketchId, ...areas, path: pathId, operation: "new", joinTouchingOnly: true,
    });
  }

  // Primitive: drop a Box / Cylinder / Sphere body resting on the grid, the
  // origin at the middle of its base (edit its size and centre in the
  // inspector). Its centre is written half its height up (a sphere's radius),
  // so the ground grid stays at z=0 rather than dropping to its bottom face,
  // and `onGrid` keeps it there as it is resized (numFields.restOnGrid).
  // Useful as a starting block or as a boolean tool body.
  async function startPrimitive() {
    if (busy()) return;
    const shape = await choose<"box" | "cylinder" | "sphere">(t("feature.starters.primitive.title"), [
      { value: "box", label: t("tool.box"), hint: t("feature.starters.primitive.boxHint") },
      { value: "cylinder", label: t("tool.cylinder"), hint: t("feature.starters.primitive.cylinderHint") },
      { value: "sphere", label: t("tool.sphere"), hint: t("feature.starters.primitive.sphereHint") },
    ]);
    if (!shape) return;
    const id = store.nextId();
    const onGrid = { x: 0, y: 0, z: 10, onGrid: true as const };
    if (shape === "box") commitNew({ id, type: "box", length: 20, width: 20, height: 20, ...onGrid });
    else if (shape === "cylinder") commitNew({ id, type: "cylinder", radius: 10, height: 20, ...onGrid });
    else commitNew({ id, type: "sphere", radius: 10, ...onGrid });
    if (!primitiveMoveHintShown) {
      primitiveMoveHintShown = true;
      toast(t("feature.starters.primitive.moveHint"), { kind: "info" });
    }
  }

  // One-shot face picker: highlight the face under the cursor, return its selector
  // on click (Esc cancels). Reused by Shell (open face) and Draft (taper face).
  // The click position rides along so a caller that opens an input next can put
  // it where the user just clicked.
  // `tool` is the displayed name of whoever is asking, for the "needs a body"
  // refusal: Draft with no body used to be told that SHELL needs one.
  function pickFaceInteractive(
    tool: string,
    promptText: string,
    onPick: (sel: Selector, at: { x: number; y: number }, faceId: number) => void,
  ) {
    if (busy()) return;
    if (needsBody(tool)) return;
    setPlanePick(true);
    viewport.suspendPicking = true;
    setPrompt(promptText);
    const onMove = (e: PointerEvent) => void viewport.hoverFaceAt(e.clientX, e.clientY);
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const hit = viewport.pickFaceForPressPull(e.clientX, e.clientY);
      if (!hit) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cleanup();
      // Stamp the body that owns the clicked face. Without it the sidecar falls
      // back to the active (last-created) body and the face selector resolves
      // against the wrong shape — so on a multi-body model the shell/draft would
      // land on a body the user never touched (same fault as the texture bug).
      const sel: Selector = hit.bodyId ? { ...hit.selector, body: hit.bodyId } : hit.selector;
      const at = { x: e.clientX, y: e.clientY };
      requestAnimationFrame(() => onPick(sel, at, hit.faceId));
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") cleanup();
    };
    const cleanup = () => {
      setPlanePick(false);
      viewport.suspendPicking = false;
      viewport.clearHover();
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onEsc, true);
      setPrompt(null);
    };
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onEsc, true);
  }

  // Repair an ambiguous saved reference: the rebuild refused to guess between two
  // equally-close faces, so ask the user which one they meant and swap that ONE
  // selector. Everything else about the feature is left alone.
  //
  // Only the selector the sidecar named is touched — located by its stored point,
  // not by index (see repickReference.ts). If it can't be found the feature has
  // moved on since the failed build (already re-picked, or edited), which is not
  // an error: say so and do nothing rather than "repairing" the wrong reference.
  function repickReference(featureId: string, at: readonly number[]) {
    const feature = store.document.features.find((f) => f.id === featureId);
    if (!feature) {
      // The feature itself is gone (undone, or deleted while the "Re-pick face"
      // toast was still up). Same situation as the missing-site branch below and
      // it must answer the same way — this used to be a bare `return`, so the
      // toast's own button did nothing at all.
      setStatus(t("feature.starters.repick.featureGone"), "");
      return;
    }
    const site = findSelectorAt(feature, at);
    if (!site) {
      setStatus(t("feature.starters.repick.referenceChanged"), "");
      return;
    }
    pickFaceInteractive(FEATURE_META[feature.type].label, t("feature.starters.repick.pickFace"), (sel) => {
      // Re-read the feature: the pick is async, and the doc may have moved under
      // us (undo, another edit). Re-locating also re-validates the site.
      const commit = (next: Selector) => {
        const cur = store.document.features.find((f) => f.id === featureId);
        if (!cur) {
          setStatus(t("feature.starters.repick.featureGone"), "");
          return;
        }
        const site2 = findSelectorAt(cur, at);
        if (!site2) {
          setStatus(t("feature.starters.repick.referenceChanged"), "");
          return;
        }
        store.updateFeature(featureId, replaceSelectorAt(cur, site2, next));
      };
      // A feature that names its `body` (press/pull, offset face, ...) only
      // ever changes that body, and its own faces are looked for on it. A face
      // picked on ANOTHER body cannot be one of them: stored, the build pushed
      // whatever face of its own body looked most like it. An up-to target may
      // sit on any body.
      const own = (feature as { body?: unknown }).body;
      if (site.field !== "upTo" && typeof own === "string" && sel.body && sel.body !== own) {
        setStatus(t("feature.starters.repick.otherBody"), "");
        return;
      }
      // Store the face ITSELF (a by:"match" fingerprint the sidecar takes off
      // the model this feature sees, everything before it), the same authoring
      // the tools use (authorMatch.ts). The click point is only the fallback:
      // stored as a point, the repair re-bound to whatever face sat nearest it
      // after the next upstream edit, and a pick after a red step is never
      // upgraded later. One document edit either way.
      const ask = authorMatches(store, [{ kind: "face", body: sel.body, sel }], featureId);
      if (!ask) {
        commit(sel);
        return;
      }
      setStatus(t("feature.starters.repick.reading"), "");
      void ask.then((sels) => {
        setStatus("", "");
        commit(sels[0] ?? sel);
      });
    });
  }

  // Shell: pick a face to open, then set the wall thickness before anything is
  // committed.
  //
  // It used to add the feature with a hardcoded `thickness: 2` the instant the
  // face was picked, and the only way to see or change that number was to find
  // the feature in the inspector afterwards. So the tool silently chose a
  // dimension for you, and nothing on screen ever said what it was — every other
  // tool that takes a value (fillet, chamfer, press/pull, face offset) asks for
  // it with a DimInput first.
  const SHELL_THICKNESS_MM = 2;
  let shellDim: DimInput | null = null;

  // Several openings, the way other CAD shells work (GH #78): faces already
  // selected when Shell starts are all opened, and while the thickness box is
  // up a click on another face adds it (a second click takes it out again).
  // It used to keep only the one face that opened the box.
  function startShell() {
    if (busy()) return;
    const pre = viewport.selectedFacesForPressPull();
    if (pre) {
      if (needsBody(t("tool.shell"))) return;
      const faces = pre.faceIds.map((fid, i) => withBody(pre.selectors[i]!, viewport.faceIdToBodyId(fid)));
      askShellThickness(faces, pre.faceIds, viewport.projectToScreen(pre.anchor));
      return;
    }
    pickFaceInteractive(t("tool.shell"), t("feature.starters.shell.pickFace"), (face, at, faceId) => {
      askShellThickness([face], [faceId], at);
    });
  }

  /** The selector with the body that owns its face stamped on (see pickFaceInteractive). */
  function withBody(sel: Selector, bodyId: string | null): Selector {
    return bodyId ? { ...sel, body: bodyId } : sel;
  }

  function askShellThickness(faces: Selector[], faceIds: number[], at: { x: number; y: number }) {
    const dim = (shellDim ??= new DimInput());
    viewport.selectFaces(faceIds);
    viewport.suspendPicking = true; // a click on empty space must not clear the openings
    // Hold the busy flag across the prompt, the same one the face pick held, so
    // no other tool can start underneath an open box. EVERY exit path has to
    // clear it: a planePick left set disables the whole toolbar silently, which
    // has already been shipped once.
    setPlanePick(true);
    setPrompt(t("feature.starters.shell.thicknessPrompt"));

    const close = () => {
      setPlanePick(false);
      setPrompt(null);
      dim.hide();
      window.removeEventListener("keydown", onEsc, true);
      canvas.removeEventListener("pointerdown", onFace, true);
      viewport.suspendPicking = false;
      viewport.deselectFaces(faceIds);
    };
    // Another face toggles in or out of the openings. The last one stays: a
    // shell with no opening is a different feature (hollow, closed), not what
    // a click meant.
    function onFace(e: PointerEvent) {
      if (e.button !== 0) return;
      const hit = viewport.pickFaceForPressPull(e.clientX, e.clientY);
      if (!hit) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const k = faceIds.indexOf(hit.faceId);
      if (k >= 0) {
        if (faceIds.length === 1) return;
        faceIds.splice(k, 1);
        faces.splice(k, 1);
        viewport.deselectFaces([hit.faceId]);
      } else {
        faceIds.push(hit.faceId);
        faces.push(withBody(hit.selector, hit.bodyId));
        viewport.selectFaces([hit.faceId]);
      }
      dim.focus();
    }
    canvas.addEventListener("pointerdown", onFace, true);
    // DimInput deliberately leaves Escape to the owning tool, so without this
    // the box has no way out except committing. Deliberately NOT gated on the
    // box owning the event target: if focus has wandered, Esc must still be able
    // to release the tool rather than stranding it.
    function onEsc(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    }
    window.addEventListener("keydown", onEsc, true);

    dim.show(
      [{ name: "thickness", label: t("feature.dim.thickness"), kind: "length" }],
      () => {
        const thickness = dim.getValue("thickness");
        close();
        if (thickness === null || !(thickness > 0)) {
          setStatus(t("feature.starters.shell.thicknessZero"), "");
          return;
        }
        // one face keeps the single-selector form every older document uses
        const openings = faces.length === 1 ? faces[0]! : [...faces];
        commitNew({ id: store.nextId(), type: "shell", thickness, faces: openings });
      },
      close,
    );
    dim.position(at.x, at.y);
    // Seed the old default so pressing Enter straight away behaves exactly as
    // before; focus() re-selects it so typing replaces the value, not appends.
    dim.seed("thickness", SHELL_THICKNESS_MM);
    dim.focus();
  }

  // Draft: pick a face to taper by 5° about the body's base (pull +Z; edit the
  // angle in the inspector).
  function startDraft() {
    pickFaceInteractive(t("tool.draft"), t("feature.starters.draft.pickFace"), (faces) => {
      commitNew({ id: store.nextId(), type: "draft", faces, angle: 5, axis: "Z" });
    });
  }

  // Texture: printed surface texture (knurl/hex/waves/ribs/voronoi/noise/image
  // heightmap) over selected faces or a whole body. No pick-then-drag gesture
  // like Shell/Draft — it rides the ambient selection with a docked panel
  // (click/Ctrl-click faces, or toggle Whole Body in the panel), so it just
  // hands off to the tool directly.
  function startTexture() {
    if (busy()) return;
    if (needsBody(t("tool.texture"))) return;
    texture.start(created);
    clearSelectionForCreate();
  }

  // Text on Face: click a face, type, and the text is embossed or engraved into
  // it. Owns its own face pick (like Press/Pull) rather than riding the ambient
  // selection, because the CLICK POINT — not just which face — decides where the
  // glyphs land.
  function startTextOnFace() {
    if (busy()) return;
    if (needsBody(t("tool.textOnFace"))) return;
    textOnFace.start(created);
    clearSelectionForCreate();
  }

  // Thread: click a cylindrical face — a hole wall or a shaft — and cut a real
  // modeled thread into it. Owns its own face pick, like Text on Face and
  // Press/Pull, rather than riding the ambient selection.
  function startThread() {
    if (busy()) return;
    if (needsBody(t("tool.thread"))) return;
    thread.start(created);
    clearSelectionForCreate();
  }

  // Pattern: replicate the selected body (the newest one when none is selected,
  // see targetBody) — rectangular grid or circular array. Edit counts / spacing /
  // angle in the inspector.
  async function startPattern() {
    if (busy()) return;
    if (needsBody(t("tool.pattern"))) return;
    const kind = await choose<"rect" | "circular">(t("feature.starters.pattern.title"), [
      { value: "rect", label: t("feature.starters.pattern.rect"), hint: t("feature.starters.pattern.rectHint") },
      { value: "circular", label: t("feature.starters.pattern.circular"), hint: t("feature.starters.pattern.circularHint") },
    ]);
    if (!kind) return;
    await addBodyPattern(kind);
  }

  /** The same body pattern, when the caller already knows which kind — the
   *  ribbon's "Rect Pattern" / "Circular Pat." buttons name it, so asking again
   *  would be a dialog with one sensible answer. Speaks if there is no body. */
  async function startBodyPattern(kind: "rect" | "circular") {
    if (busy()) return;
    if (needsBody(t(kind === "rect" ? "tool.patternRect" : "tool.patternCircular"))) return;
    await addBodyPattern(kind);
  }

  async function addBodyPattern(kind: "rect" | "circular") {
    const on = await targetBody(t(kind === "rect" ? "tool.patternRect" : "tool.patternCircular"));
    if (!on) return;
    const id = store.nextId();
    if (kind === "rect") {
      commitNew({ id, type: "patternRect", countX: 3, countY: 1, spacingX: 30, spacingY: 30, ...on });
    } else {
      commitNew({ id, type: "patternCircular", count: 4, angle: 360, axis: "Z", ...on });
    }
    // commitNew landed in the inspector, where the counts and spacing are
    focusInspector?.(); // ...with the first count selected, so typing replaces it
  }

  function startExtrude() {
    if (busy()) return;
    // A SELECTED FACE wins over a plain region extrude, so a visible sketch never
    // hijacks "extrude this face" (was: a shown sketch forced region-extrude, so
    // face cut did nothing).
    const sel = viewport.selectedFacesForPressPull();
    if (sel) {
      // …EXCEPT when the selected face sits ON or BEHIND a visible sketch's
      // plane (same-direction normals): faces win general picks, so a click
      // aimed at a sketch profile lying on that face selects the face instead —
      // and hijacking to Press/Pull forced users to hide the body to extrude a
      // sketch. The sketch has priority when it's on or above the face.
      const underSketch = overlay.regions.some((wr) => {
        if (wr.plane.n.dot(sel.normal) < 0.99) return false; // same-facing planes only
        return wr.plane.plane.distanceToPoint(sel.anchor) <= 0.01; // face on/behind the sketch plane
      });
      if (!underSketch) {
        // One flat face with a visible profile parallel to it to extrude: the
        // extrude STARTS from that face (GH #41 a), the lid on top of the box,
        // in the Extrude panel. Anything else (several faces, a curved one, no
        // visible profile it could start, which is the usual state once a
        // sketch has been extruded and hides) pushes the face itself, as
        // before. That is Press/Pull, with no start offset, so it is NOT the
        // start offset field 637278a9 asked for while extruding a face itself.
        const flat = sel.bodyId ? viewport.selectedFaceSketchPlane() : null;
        const startable = flat && overlay.regions.some((wr) => Math.abs(wr.plane.n.dot(sel.normal)) > 1 - 1e-4);
        if (flat && startable && sel.bodyId) {
          extrude.start(created, {
            fromFace: { selector: flat.face, bodyId: sel.bodyId, normal: sel.normal.clone(), anchor: sel.anchor.clone() },
          });
          clearSelectionForCreate();
          return;
        }
        pressPull.start(created);
        clearSelectionForCreate();
        return;
      }
    }
    if (overlay.regions.length === 0) {
      setStatus(t("feature.extrude.needsProfile"), "");
      return;
    }
    extrude.start(created);
    clearSelectionForCreate();
  }

  /** Insert > Canvas: the plane a reference image goes on. An origin plane, a
   *  construction plane (followed, like a sketch on it) or a flat body face
   *  (followed through the face selector, like a sketch on it). A curved face
   *  is refused and asked for again: a picture on its tangent plane would stay
   *  where it was put while the face moved, which looks like following until
   *  it is not. */
  function pickCanvasPlane(onPick: (spec: PlaneSpec, face?: Selector, planeId?: string, at?: [number, number, number]) => void) {
    const ask = () =>
      pickPlaneInteractive(t("canvas.pickPlane"), (spec, face, planeId, more) => {
        if (more?.unanchoredFace) {
          toast(t("canvas.curvedFace"), { kind: "warning" });
          ask();
          return;
        }
        onPick(spec, face, planeId, more?.at);
      }, null, { datums: true, clickPoint: true });
    ask();
  }

  return {
    cancelPlanePick,
    pickCanvasPlane,
    startFillet,
    startChamfer,
    startPressPull,
    startSketch,
    offsetPlane,
    createDatumPlane,
    offsetPlaneFromFace,
    createMidplane,
    createPlaneAtAngle,
    createPlaneNormal,
    createPlaneThreePoints,
    createPlaneTwoEdges,
    copySketchToPlane,
    moveSketchPlane,
    startSplit,
    startCombine,
    startSimplifyMesh,
    startCleanUp,
    startScale,
    startMove,
    startMirror,
    startRevolve,
    startLoft,
    startSweep,
    startPrimitive,
    startShell,
    startDraft,
    startTexture,
    startTextOnFace,
    startThread,
    startPattern,
    startBodyPattern,
    startExtrude,
    repickReference,
  };
}

export type FeatureStarters = ReturnType<typeof createFeatureStarters>;
