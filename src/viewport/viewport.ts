// Viewport orchestrator: owns the scene, camera rig, render loop, ViewCube,
// the current model view, picking + highlighting. Exposes a small API the rest
// of the app uses: setModel(), fit(), pick callbacks, projection/view toggles.

import type { AppearancePreset } from "../appearance/presets";
import { applyLook, DEFAULT_LOOK, lookFromPreset, studioEnvironment, type BodyLook } from "./bodyLook";
import * as THREE from "three";
import { createScene, scheduleLateSelfTest, groundGridZ, type SceneBundle } from "./scene";
import {
  createCameraRig,
  VIEW_STEP,
  type CameraRig,
  type StandardView,
  type ProjectionMode,
} from "./cameras";
import {
  buildBodyMesh,
  canReuseBody,
  buildEdgeLines,
  bodyOfFace,
  disposeBody,
  disposeModel,
  faceIdOfHit,
  isScanHit,
  edgeObjects,
  groupEdgesByBody,
  partitionMesh,
  rebaseBodyFaces,
  resetBodyAppearance,
  setEdgeResolution,
  visibleBodyMeshes,
  BASE_COLOR,
  type BodyMesh,
  type ModelView,
  type BodyEdges,
  type EdgeRef,
} from "./render";
import { FpsMeter } from "./fpsMeter";
import { ndcToRect } from "./overlayHost";
import { sceneStats } from "../diagnostics/sceneStats";
import { makeZebraMaterial, buildCurvatureCombs } from "./overlays";
import { Picker, throughCut, type Hit, type EdgeHit, type PickClip } from "./picking";
import { PickRaycaster } from "./pickRaycaster";
import { ViewCube, FACE_VIEWS } from "./viewCube";
import { noteFrameError } from "./frameErrors";
import {
  loadPivotMode,
  mountPivotButton,
  resolvePivot,
  savePivotMode,
  type PivotMode,
} from "./orbitPivot";
import { loadMouseLayout, saveMouseLayout, type MouseLayout } from "./mouseLayout";
import { loadGroundGrid, saveGroundGrid } from "./groundGridSetting";
import { MAX_SHOT_SIDE, renderShot, type ShotImage, type ShotOptions } from "./presentationShot";
import { setPrompt } from "../ui/prompt";
import { t } from "../i18n";
import { setSketchLineResolution } from "../sketch/overlay";
import { alignPlaneToFaceEdges, planeFromFace } from "../sketch/plane";
import type { DocumentStore } from "../document/store";
import type { ViewCubeSide } from "../types";

const EDGE_IDLE = new THREE.Color(C.EDGE_IDLE);
const EDGE_PICKABLE = new THREE.Color(C.EDGE_PICKABLE);

// Flush-seam hiding is SUPERLINEAR in edge count — it builds a per-face map over
// every triangle in the model and then scans candidate faces per edge. Measured
// (Chromium, synthetic coplanar bodies, evals/harness/seam_cost.cjs):
//
//    edges    seamMs   µs/edge          edges    seamMs   µs/edge
//    2,000       1.7       0.8         10,000      55.2       5.5
//    5,000      12.5       2.5         20,000     134.6       6.7
//                                      40,000     687.9      17.2
//
// Per-edge cost rises ~20x over that range, so the tail is what hurts: past
// 20,000 edges the pass is already >60% of setModel and climbing quadratically.
// A normally-modelled part is nowhere near this; an imported assembly is far
// past it — and there, hiding contact lines between separate parts is arguably
// wrong anyway, since part boundaries are what you want to see.
const FLUSH_SEAM_MAX_EDGES = 20_000;

import { Highlighter } from "./highlight";
import { ProgressiveModel } from "./progressive";
import { SectionCaps } from "./sectionCaps";
import { documentBox, framingBox, isSaneBox, wireBox } from "./modelBox";
import { addBoxSpan, addSceneSpan, drawnBoxes, emptySpan, perspDepthRange } from "./depthRange";
import { nearestEdgeByMid, midMatchTol, edgeSelectorFrom } from "./edgeMatch";
import type { Plane3, PlaneDef, RebuildResult, Selector } from "../types";
import { niceStep } from "../ui/units";
import * as C from "./colors3d";

/** Shallow equality for the flat id→hex paint maps. Cheap enough to run on every
 *  build (microseconds at 3,000 entries) and it saves a full GPU colour upload
 *  whenever the answer is yes, which is the common case. Body ids are strings and
 *  face ids are numbers; both index the same way, so one signature serves both. */
export function sameStringMap(
  a: Record<string, string> | Record<number, string>,
  b: Record<string, string> | Record<number, string>,
): boolean {
  const av = a as Record<string, string>;
  const bv = b as Record<string, string>;
  const ka = Object.keys(av);
  if (ka.length !== Object.keys(bv).length) return false;
  for (const k of ka) if (av[k] !== bv[k]) return false;
  return true;
}

/** How far a face's vertices may sit off the picked plane and still count as
 *  planar, as a FRACTION of the model's bbox diagonal (see faceAnchor). Relative
 *  because the two things it has to clear — tessellation sag and the float error
 *  of a world-space transform — both scale with the model. Loose by three orders
 *  of magnitude against a real curved face (a barrel's far side is r away, not
 *  1e-4·diag) and tight by three against float noise, so nothing sits near it. */
const FACE_PLANARITY_TOL = 1e-4;

/** The planarity tolerance in millimetres for this model: relative, so it
 *  scales with the part (see FACE_PLANARITY_TOL). Falls back to the unit box
 *  when nothing is loaded. */
function planarityTol(view: { box: THREE.Box3 } | null): number {
  const diag = view ? view.box.getSize(new THREE.Vector3()).length() : 0;
  return FACE_PLANARITY_TOL * (diag || 1);
}

/** Is every vertex of `tris` within `tol` of the plane `n · x = d`? The gate
 *  that separates "a face you can sketch on and follow" from a curved face,
 *  whose tangent plane is perfectly drawable but re-derives from whichever
 *  triangle of the barrel the tessellation happened to hand over.
 *
 *  A face with no triangles is not planar-by-vacuum: it is a face we know
 *  nothing about, and the callers all treat that as "decline". */
function faceLiesOnPlane(
  tris: THREE.Triangle[],
  n: THREE.Vector3,
  d: number,
  tol: number,
): boolean {
  if (!tris.length) return false;
  for (const t of tris) {
    for (const v of [t.a, t.b, t.c]) if (Math.abs(n.dot(v) - d) > tol) return false;
  }
  return true;
}

/** A face plane with its U axis turned onto the face's own edges, so a sketch
 *  on a turned body is square to the body, not to the world
 *  (alignPlaneToFaceEdges). Only on a FLAT face: a curved face's tangent plane
 *  keeps the world-based axes it always had. Both face-sketch routes (click a
 *  face, or Sketch on a selected face) go through here so they keep giving the
 *  same axes. */
function alignToFlatFace(def: PlaneDef, tris: THREE.Triangle[], tol: number): PlaneDef {
  const n = new THREE.Vector3(...def.normal);
  const d = n.dot(new THREE.Vector3(...def.origin));
  if (!faceLiesOnPlane(tris, n, d, tol)) return def;
  return alignPlaneToFaceEdges(def, tris);
}

/** How far the camera swings when an extrude opens on a flat sketch view.
 *  Roughly a three-quarter view: enough to read depth, not so much that the
 *  profile you just picked becomes hard to recognise. Feel values — they want a
 *  human eye, not a test. */
const TILT_AZIMUTH = Math.PI / 7; // ~26 degrees around
const TILT_POLAR = Math.PI / 7; // ~26 degrees over

/** One datum/construction plane as the viewport draws it. */
export type DatumPlaneQuad = {
  id: string;
  origin: [number, number, number];
  normal: [number, number, number];
};

/** Smallest construction-plane quad, in mm — what an empty document gets, and
 *  the size the app drew for everything before the sizing below existed. */
const DATUM_QUAD_MIN = 80;
/** Quad edge as a multiple of the model's bbox diagonal.
 *
 *  MEASURED, not guessed. A datum floats ABOVE the face it hovers over, so its
 *  boundary's projection walks in over that face as the camera tilts — covering
 *  the model in plan view is not enough. Counting the tint-boundary pixels that
 *  land on the solid, on report f45fe95c's own document in the running app
 *  (e2e/datum_plane_quad_e2e.cjs, which is that measurement):
 *
 *    quad     top view    iso view
 *    80 mm    410 px      236 px     (what shipped)
 *    131 mm     0 px      434 px     (1.25 x diagonal)
 *    184 mm     0 px        0 px     (1.75 x diagonal)
 *
 *  1.75 is the first round factor that is clean at the view the app opens at.
 *  Nothing finite is clean at EVERY framing: the closer the camera, the wider
 *  the cone and the further in the boundary sweeps, and the real answer there is
 *  to stop drawing a plane a press/pull has already consumed. */
const DATUM_QUAD_DIAG = 1.75;

/** The square a construction plane is drawn as.
 *
 *  It has to REACH PAST THE MODEL. Field report f45fe95c: the quad was a
 *  hardcoded 80x80 mm, and the reporter's part was 83.7 mm across, so the quad's
 *  boundary stopped 1.9 mm inside each end of the top face. The plane floated
 *  20 mm above that face, so the boundary's projection slid across the face as
 *  he orbited — a faint straight line over the solid that moved with the camera,
 *  which is exactly what he reported as "stray lines in space". The quad was
 *  drawing correctly; it was simply too small for the part.
 *
 *  Sized from the bounding box (not the camera) so it is stable while orbiting,
 *  and floored at the old 80 mm so a small or empty document is unchanged. */
export function datumQuadGeometry(box: THREE.Box3 | null): THREE.PlaneGeometry {
  const diag = box && !box.isEmpty() ? box.getSize(new THREE.Vector3()).length() : 0;
  const size = Math.max(DATUM_QUAD_MIN, DATUM_QUAD_DIAG * diag);
  return new THREE.PlaneGeometry(size, size);
}

/** Under one degree between the line of sight and a plane, a pixel covers more
 *  than 57 times its flat-on length of it: no cursor can mean a place there. */
const EDGE_ON_SIN = Math.sin(Math.PI / 180);

/** Body i's colour under Component analysis, one hue per body. Shared by the
 *  overlay and the section caps, so a cut body's cap matches what it shows. */
function componentHue(i: number): THREE.Color {
  return new THREE.Color().setHSL((i * 0.137 + 0.05) % 1, 0.45, 0.55);
}

export class Viewport {
  readonly scene: SceneBundle;
  readonly rig: CameraRig;
  private cube: ViewCube;
  private picker = new Picker();
  private highlighter: Highlighter | null = null;
  private model: ModelView | null = null;
  /** The RebuildResult behind the current scene, held by IDENTITY so setModel
   *  can recognise a re-emit of the same reply (an eye toggle) and skip
   *  everything but the visibility flags. Never read for its contents. */
  private lastResult: RebuildResult | null = null;
  /** True while a chunked reply is being drawn. Picking is suppressed for the
   *  duration (see pickSuppressed): any selection made mid-stream is wiped by
   *  the commit's fresh Highlighter anyway, a partial edge set makes
   *  nearestEdgeByMid return edges that will not exist, and Picker.pick's
   *  flushRaycastIndex would force-build every queued BVH synchronously —
   *  exactly the stall the deferral exists to avoid, stolen from the thread the
   *  next chunk needs. Separate from suspendPicking so a stream cannot clobber a
   *  tool's own suspension. */
  private streaming = false;
  private progressive: ProgressiveModel;
  /** The solid faces of a section cut (see sectionCaps.ts), brought up to date
   *  before every drawn frame by syncSectionCaps. */
  private caps = new SectionCaps();
  // Z the ground grid sits at: the model's lowest point (so the grid is always a
  // floor under the model), or 0 (world XY) when the document is empty.
  private targetGridZ = 0;
  private clock = new THREE.Clock();
  private resolution = new THREE.Vector2();
  // persistent construction/datum planes (translucent quads, click to select)
  private datumGroup = new THREE.Group();
  private datumQuads: THREE.Mesh[] = [];
  /** The plane definitions behind datumQuads, kept so setModel can re-lay the
   *  quads at the new model's size (see datumQuadGeometry). */
  private datumPlaneDefs: DatumPlaneQuad[] = [];
  private selectedDatum: string | null = null;
  // the plane under the cursor during an up-to target pick — a channel of its
  // own so hovering (and un-hovering) can never dim the SELECTED plane
  private hoveredDatum: string | null = null;
  private dragMoved = false;
  private downPos = { x: 0, y: 0 };
  // "redefine cube side from a model face" pick mode (null = not active)
  private setOverrideSide: ViewCubeSide | null = null;

  onHit: ((hit: Hit | null, shiftKey: boolean) => void) | null = null;
  onSelectionChange: (() => void) | null = null; // fired when edge/face selection changes
  onPickDatum: ((id: string) => void) | null = null; // fired when a datum plane quad is clicked
  // Right-click context menu: fires only on a genuine right-CLICK (press +
  // release without movement — right-drag is camera pan). `shouldOpenContextMenu`
  // is the app-level gate: when it returns false (a tool or sketch owns the
  // gesture) the event is left completely alone, no preventDefault.
  onContextClick: ((x: number, y: number) => void) | null = null;
  shouldOpenContextMenu: (() => boolean) | null = null;
  // SOLID-mode selection of a visible sketch's profile areas (set by the app).
  // regionPickAt: click-select the region under the cursor (true if one was hit,
  // so face/body picking is skipped). regionHoverAt: hover-highlight it.
  regionPickAt: ((clientX: number, clientY: number, additive: boolean) => boolean) | null = null;
  regionHoverAt: ((clientX: number, clientY: number) => boolean) | null = null;
  /** No sketch area is under the cursor any more: the pointer left the view. */
  regionHoverClear: (() => void) | null = null;
  /** The eye hid a body and these selected faces went out of the selection
   *  with it (ids of the model on screen). Fired before onSelectionChange.
   *  A face click selects more than the face (main.ts selects the feature
   *  that made it), and that has to go when the face does. */
  onSelectionHidden: ((faceIds: number[]) => void) | null = null;
  onBodySelectionChange: (() => void) | null = null; // fired when the body selection changes
  /** Every rendered frame: the world mm covered by one screen pixel at the camera
   *  target, plus that target. For plane-aligned geometry that has to rescale with
   *  zoom the way the ground grid does — the sketch grid, which cannot BE the
   *  ground grid because it sits on an arbitrary plane. Called from inside the
   *  render loop, so an implementation must be cheap when nothing changed and
   *  must never call requestRender(). */
  onZoomScale:
    | ((worldPerPixel: number, targetX: number, targetY: number, targetZ: number) => void)
    | null = null;
  // "faces" = pick faces/edges (default); "bodies" = pick whole bodies (to move).
  private selectionMode: "faces" | "bodies" = "faces";
  suspendPicking = false;

  /** Picking is off while a chunked reply is being drawn OR while a tool has
   *  suspended it. Two independent reasons, deliberately not one flag. */
  private get pickSuppressed(): boolean {
    return this.suspendPicking || this.streaming;
  }
  // until the user drives the camera, the model is kept auto-framed on resize —
  // this catches the canvas layout settling a frame or two after the first fit
  // (common under remote desktops / fractional scaling), which would otherwise
  // leave the model rendered off-centre and un-aimable.
  private userMovedCamera = false;
  // Whether the user has actually MOVED the camera (a drag that orbits or pans,
  // a wheel zoom, the SpaceMouse) since releaseCamera(), that is, since this
  // document came on screen. A load's owed Fit gives way to that and to nothing
  // less. userMovedCamera above is not it: every PRESS on the canvas sets that
  // one, a left selection click included. Gated on it, one click on the view
  // during a 2-body Open left the camera 2,455 mm out instead of framing the
  // parts at 54 mm (measured in the app).
  private cameraDriven = false;
  // Render-on-demand: the loop only draws when something is actually dirty —
  // the camera moved (rig.update's own return), a mutation flagged us via
  // requestRender(), or we're still in the few-frame "linger" window after one
  // (covers effects that settle a frame late, e.g. a texture upload). Starts
  // dirty so the very first frame after construction paints.
  private needsRender = true;
  private lingerFrames = 3;
  /** The canvas's CSS size as of the last resize(). pixelWorldSize and
   *  projectToOverlay run every frame (the render loop, every sketch badge and
   *  glyph), and reading getBoundingClientRect there forced a synchronous layout
   *  of whatever the pointermove before it had just dirtied: 0.65 ms of every
   *  drag frame on a real sketch (GH #17). resize() is already driven by a
   *  ResizeObserver on the canvas, so this is the same size the renderer and
   *  the camera aspect are using. */
  private viewSize = { width: 1, height: 1 };
  /** One-shot callbacks for the start of the next frame, ahead of its draw. See
   *  beforeNextDraw. */
  private preDraw: (() => void)[] = [];
  private wakeFlip = false; // see wakeNextFrame
  /** A size change seen since the last frame, applied by flushResize at the
   *  start of the next one. See requestResize. */
  private resizePending = false;

  /** Which point the view swings around when you orbit (GitHub #17). Persisted,
   *  and re-resolved at every drag start — "under the cursor" only means
   *  anything at the instant the drag begins. */
  private pivotMode: PivotMode = loadPivotMode();
  /** Where the pointer was when the current gesture started. Recorded on WINDOW
   *  in the CAPTURE phase: camera-controls binds its own pointerdown to the
   *  canvas and fires 'controlstart' from inside it, so a canvas-level listener
   *  is a coin toss on registration order, while a window capture listener is
   *  guaranteed to have run first. */
  private pressPos = { x: 0, y: 0 };

  constructor(private canvas: HTMLCanvasElement) {
    this.scene = createScene(canvas, () => this.onContextRestored());
    scheduleLateSelfTest(this.scene.renderer, () => this.requestRender());
    this.progressive = new ProgressiveModel(this.scene.modelGroup, disposeBody);
    this.scene.scene.add(this.datumGroup);
    this.scene.scene.add(this.caps.root);
    this.syncGroundGrid();
    const rect = canvas.getBoundingClientRect();
    this.rig = createCameraRig(canvas, rect.width / rect.height);
    this.rig.setMouseLayout(loadMouseLayout()); // GitHub #76, before any press

    this.cube = new ViewCube(canvas, this.scene.renderer, {
      applySide: (side) => this.applyCubeSide(side),
      applyDir: (dir, up) => { this.rig.setViewDir(dir, up); this.requestRender(); },
      getOverrides: () => this.store?.viewOverrides ?? {},
      beginSetOverride: (side) => this.beginSetOverride(side),
      resetOverride: (side) => {
        this.store?.setViewOverride(side, null);
        this.cube.refreshOverrideMarks();
        this.requestRender();
      },
    });

    this.resize();
    // Both triggers only ASK for a resize; the next frame applies it once. See
    // requestResize for why (TA 0f5c7eb7).
    window.addEventListener("resize", () => this.requestResize());
    // Re-measure on ANY canvas size change, not just window resizes: the initial
    // layout often settles a frame or two after construction (especially under
    // remote desktops / fractional scaling), and without this the camera keeps a
    // stale aspect and the first fit lands the model off-screen.
    new ResizeObserver(() => this.requestResize()).observe(this.canvas);
    // The pointer position at the moment a gesture starts, for the cursor
    // orbit pivot (see applyOrbitPivot).
    window.addEventListener(
      "pointerdown",
      (e) => {
        this.pressPos = { x: e.clientX, y: e.clientY };
      },
      true,
    );
    const gestureStarted = () => {
      // once the user drives the camera (orbit/pan/zoom), stop auto-framing.
      this.userMovedCamera = true;
      this.applyOrbitPivot();
      this.requestRender();
    };
    this.rig.controls.addEventListener("controlstart", gestureStarted);
    // A MOUSE orbit is intercepted before camera-controls sees it (so it can
    // pass the poles), which means `controlstart` never fires for one and the
    // pivot was silently never applied to the gesture it matters most for. The
    // rig announces that start itself.
    this.rig.setOnOrbitStart(gestureStarted);
    this.rig.setOnUserMove(() => {
      this.cameraDriven = true;
    });
    mountPivotButton(
      () => this.pivotMode,
      (m) => this.setOrbitPivotMode(m),
    );
    this.installPointer();
    this.loop();
  }

  /** Orbit-pivot mode. Read/written by the control-strip button; exposed so a
   *  future settings surface can drive it too. */
  orbitPivotMode(): PivotMode {
    return this.pivotMode;
  }

  setOrbitPivotMode(mode: PivotMode) {
    this.pivotMode = mode;
    savePivotMode(mode);
  }

  /** What the middle mouse button does (View menu, GitHub #76). Persisted. */
  mouseLayout(): MouseLayout {
    return this.rig.mouseLayout();
  }

  setMouseLayout(layout: MouseLayout) {
    this.rig.setMouseLayout(layout);
    saveMouseLayout(layout);
  }

  /** Aim the gesture that is starting at whatever the pivot mode asks for.
   *  Only for an ORBIT: a pan or a dolly has no pivot, and setting one would
   *  leave a screen-space offset for the rig to fold back out for nothing. */
  private applyOrbitPivot() {
    if (this.pivotMode === "view") return; // the default costs nothing
    if (!this.rig.isOrbiting()) return;
    const box = this.modelBox();
    const point = resolvePivot(this.pivotMode, {
      // The raycast is by far the most expensive input, so only pay for it in
      // the one mode that reads it.
      cursor:
        this.pivotMode === "cursor"
          ? this.surfacePointAt(this.pressPos.x, this.pressPos.y)
          : null,
      modelCentre: box ? box.getCenter(new THREE.Vector3()) : null,
      camera: this.rig.controls.getPosition(new THREE.Vector3()),
    });
    if (point) this.rig.setOrbitPivot(point);
  }

  /** The model surface point under the cursor, or null when the ray hits
   *  nothing. Deliberately NOT cursorWorldPoint: that invents a point at orbit
   *  distance so zoom-to-cursor still tracks over empty space, which is right
   *  for zoom and wrong here — orbiting about a point that is on nothing swings
   *  the model around a centre the user cannot see or predict. */
  private surfacePointAt(clientX: number, clientY: number): THREE.Vector3 | null {
    if (!this.model) return null;
    const { hits, stop, ray } = this.modelHitsAt(clientX, clientY);
    if (hits[0]) return hits[0].point.clone();
    // a section cap is a surface you can see, and orbit about
    return Number.isFinite(stop) ? ray.at(stop, new THREE.Vector3()) : null;
  }

  /** The GPU handed the context back (scene.ts re-applied the clear colour).
   *  Nothing else would draw: the loop is render-on-demand and three's
   *  re-initialisation does not dirty it, so an idle user is left with a blank
   *  viewport until they think to orbit. resize() re-derives the drawing-buffer
   *  size and the fat-line resolutions, all of which the new context lost, and
   *  requestRender() puts a frame on screen without waiting for input. (resize()
   *  ends in requestRender() today; do not lean on that from here.) */
  private onContextRestored() {
    this.resize();
    this.requestRender();
  }

  /** Mark the next few frames dirty so the render loop actually draws them.
   *  Call this from any method that changes what's on screen but doesn't move
   *  the camera (rig.update()'s own "moved" return already covers camera
   *  motion/inertia/transitions). The 3-frame linger absorbs effects that
   *  settle a frame late (e.g. a texture/geometry upload finishing async). */
  requestRender() {
    this.needsRender = true;
    this.lingerFrames = 3;
  }

  /** Run `fn` once at the start of the next frame, BEFORE that frame draws.
   *
   *  For work that should happen at most once per frame but must still land in
   *  the frame it was asked for: a sketch drag solves the moves that land after
   *  a frame's first one here, once, instead of in every pointermove (GH #17).
   *  A plain requestAnimationFrame cannot promise that.
   *  Its callback is queued behind the render loop's own, which was queued a
   *  frame earlier, so whatever it changes is drawn one frame late. That frame is
   *  exactly the trailing a user reads as "elastic".
   *
   *  `fn` may start async work. The loop queues this callback and the draw as
   *  two separate animation-frame callbacks, and the browser drains microtasks
   *  between callbacks, so a solve that finishes in microtasks (planegcs, once
   *  its module is loaded) is applied before the draw. */
  beforeNextDraw(fn: () => void) {
    this.preDraw.push(fn);
    if (this.preDraw.length === 1) this.wakeNextFrame();
  }

  /** Ask for the next frame now rather than at the engine's next display tick.
   *
   *  WebKitGTK, the Linux webview, starts a rendering update straight after an
   *  event that changed something it has to repaint, and otherwise waits for its
   *  tick. A sketch drag move changes nothing it repaints: the render loop draws
   *  the result in WebGL, at that tick. The ribbon re-layout that used to run on
   *  every move did this by accident; without it a move sat out the wait
   *  (GH #17). Two different, fully transparent backgrounds on the canvas are a
   *  repaint nobody can see: the value has to change for the engine to act on
   *  it, and the canvas covers its own background with opaque WebGL pixels
   *  anyway. A custom property on the canvas was measured doing nothing there.
   *  Chromium already runs its frames off the display and times them the same
   *  either way. */
  private wakeNextFrame() {
    this.wakeFlip = !this.wakeFlip;
    this.canvas.style.backgroundColor = this.wakeFlip ? "rgba(0, 0, 1, 0)" : "rgba(0, 0, 0, 0)";
  }

  // Persisted ViewCube overrides live on the document. main.ts hands the store
  // over right after construction; this used to read the DEV-only window.store,
  // so redefining a cube side did nothing in an installed build.
  private store: DocumentStore | undefined;

  attachStore(store: DocumentStore) {
    this.store = store;
    // Refresh the cube's redefined-side markers when the document brings other
    // ones (open file, undo/redo). Most changes do not, and each refresh paints
    // and uploads six label textures.
    let marked = "";
    store.onDocChange(() => {
      const sides = Object.keys(store.viewOverrides).sort().join();
      if (sides === marked) return;
      marked = sides;
      this.cube.refreshOverrideMarks();
      this.requestRender();
    });
  }

  private installPointer() {
    const c = this.canvas;
    c.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      this.dragMoved = false;
      this.downPos = { x: e.clientX, y: e.clientY };
    });
    c.addEventListener("pointermove", (e) => {
      if (
        Math.abs(e.clientX - this.downPos.x) > 3 ||
        Math.abs(e.clientY - this.downPos.y) > 3
      ) {
        this.dragMoved = true;
      }
      // Unconditional (not just when handleHover's own hover-paint fires below):
      // the ViewCube (not one of our owned files) also hover-highlights off this
      // same canvas's pointermove, with no callback into the Viewport — so a cube
      // hover-in/out needs a render even when handleHover early-returns (no
      // model, suspended picking, bodies-selection mode, etc).
      this.requestRender();
      this.queueHover(e);
    });
    // The pointer left the 3D view: nothing in it is under the cursor any
    // more. Crossing empty canvas on the way out clears the hover by itself,
    // but a model that runs under the view bar or the canvas border is left
    // straight from a face, and that face stayed lit while the pointer was on
    // a button. The move still queued for this frame goes too, or it would
    // light the face again a moment later.
    c.addEventListener("pointerleave", () => {
      this.hoverPending = null;
      this.dropHover();
    });
    c.addEventListener("pointerup", (e) => {
      // The drag suppressed hover (see queueHover); re-establish it for wherever
      // the cursor actually ended up, so the face under it lights straight away
      // instead of waiting for the next mouse twitch.
      if (e.buttons === 0) this.queueHover(e);
      if (e.button !== 0 || this.dragMoved) return;
      // Alt+left is the no-middle-button orbit (see cameras.ts). A drag already
      // suppresses the click via dragMoved, but an Alt+press that never moves
      // would otherwise fall through and SELECT, which is a surprising way to
      // lose your selection while reaching for the view.
      if (e.altKey) return;
      // 1) a click landing on the ViewCube corner orients the view (and never
      //    falls through to model picking).
      if (this.cube.handleLeftClick(e.clientX, e.clientY)) return;
      // 2) if we're redefining a cube side, the next model click captures a face.
      if (this.setOverrideSide) {
        this.captureOverrideFace(e);
        return;
      }
      this.handleClick(e);
    });
    // Right-click → onContextClick, but ONLY on a click (press + release
    // without movement) — right-DRAG is camera pan (mouseButtons.right =
    // TRUCK). WebKit fires `contextmenu` while the button is still down: the
    // click then waits for the release; a platform that fires it after the
    // release delivers immediately. Same shape as the left-click guard above.
    let rightDown: { x: number; y: number } | null = null;
    let rightDrag = false; // did this right-press move far enough to be a pan?
    let menuPending = false; // contextmenu seen mid-press → deliver on release
    c.addEventListener(
      "pointerdown",
      (e) => {
        if (e.button !== 2) return;
        rightDown = { x: e.clientX, y: e.clientY };
        rightDrag = false;
        menuPending = false;
      },
      true,
    );
    c.addEventListener(
      "pointermove",
      (e) => {
        if (rightDown && !rightDrag && Math.hypot(e.clientX - rightDown.x, e.clientY - rightDown.y) > 5) rightDrag = true;
      },
      true,
    );
    c.addEventListener(
      "pointerup",
      (e) => {
        if (e.button !== 2 || !rightDown) return;
        const at = rightDown;
        rightDown = null;
        if (menuPending && !rightDrag) this.onContextClick?.(at.x, at.y);
        menuPending = false;
      },
      true,
    );
    c.addEventListener("contextmenu", (e) => {
      if (!this.onContextClick) return;
      if (!(this.shouldOpenContextMenu?.() ?? true)) return; // a tool/sketch owns the gesture
      if (this.cubeHitsRegion(e.clientX, e.clientY)) return; // ViewCube owns its corner
      e.preventDefault();
      if (e.buttons & 2) menuPending = true; // fired on press → wait for the release
      else if (!rightDrag) this.onContextClick(e.clientX, e.clientY); // fired on release
    });
    // Explicit wheel zoom for BOTH projections (camera-controls' built-in wheel
    // DOLLY didn't zoom in perspective under WebKitGTK). deltaMode-normalized so
    // line/page-mode wheels (some webviews) still produce a sensible step.
    c.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1; // lines/pages -> px
        const dy = Math.max(-240, Math.min(240, e.deltaY * unit));
        this.noteCameraDriven();
        // zoom toward what's under the cursor (MCAD-style), not the orbit centre
        this.rig.zoomBy(Math.pow(1.0016, dy), this.cursorWorldPoint(e.clientX, e.clientY));
        this.requestRender();
      },
      { passive: false },
    );
  }

  /** World point under the cursor for zoom-to-cursor: the model surface hit if the
   *  cursor is over it, else a point on the cursor ray at the current orbit-target
   *  distance (so zooming over empty space still tracks the cursor direction). */
  private cursorWorldPoint(clientX: number, clientY: number): THREE.Vector3 {
    const surface = this.surfacePointAt(clientX, clientY);
    if (surface) return surface;
    const rc = this.rayFrom(clientX, clientY);
    const cam = this.rig.controls.getPosition(new THREE.Vector3());
    const target = this.rig.controls.getTarget(new THREE.Vector3());
    const dist = cam.distanceTo(target);
    return rc.ray.origin.clone().add(rc.ray.direction.clone().multiplyScalar(dist));
  }

  // Hover picking is a raycast, and a pointer device can deliver several moves
  // per displayed frame — doing the pick on each one is wasted work, since only
  // the last position is ever shown. Keep the newest event and pick ONCE per
  // animation frame. Independent of the BVH: that makes each pick cheap, this
  // makes the number of picks match the number of frames.
  private hoverPending: PointerEvent | null = null;
  private hoverRaf = 0;

  private queueHover(e: PointerEvent) {
    // A held button means the user is orbiting/panning or dragging a tool, not
    // shopping for a face — and hover-highlighting through it is expensive:
    // repainting a hovered face rewrites its vertex colours and re-uploads the
    // buffer. Measured while orbiting a hex-textured cylinder: 2.02ms PER FRAME,
    // 6.5x the cost of submitting the draw itself, and the hovered face changed
    // on 181 of 184 frames because the model is sweeping under a moving cursor.
    // Dropping the hover for the duration of the drag removes all of it.
    if (e.buttons !== 0) {
      // clear once so a stale highlight doesn't ride along through the orbit;
      // hoverFace(null) early-returns after the first call, so this is free.
      this.highlighter?.clearHover();
      this.hoverDatum(null); // same, for a lit construction plane
      return;
    }
    this.hoverPending = e;
    if (this.hoverRaf) return;
    this.hoverRaf = requestAnimationFrame(() => {
      this.hoverRaf = 0;
      const ev = this.hoverPending;
      this.hoverPending = null;
      if (ev) this.handleHover(ev);
    });
  }

  /** Nothing is hovered: the face or edge, a lit construction plane and a
   *  sketch area all go dark. */
  private dropHover() {
    this.highlighter?.clearHover();
    this.hoverDatum(null);
    this.regionHoverClear?.();
    this.requestRender();
  }

  private handleHover(e: PointerEvent) {
    // while redefining a cube side, hover-highlight the model face under the
    // cursor (so the user sees which face they'll capture).
    if (this.setOverrideSide) {
      this.hoverFaceAt(e.clientX, e.clientY);
      return;
    }
    if (this.pickSuppressed) return;
    // A visible sketch's profile areas are pickable in BOTH selection modes. The
    // mode chooses face-vs-body granularity for the SOLID; a sketch profile is
    // neither, so switching to Bodies has no business turning it off. It used to:
    // the `return` below fired first and killed sketch hover and click outright,
    // silently, with the only clue being a small "Faces/Bodies" chip in a row of
    // camera buttons. Reported as "I can only select the sketch in sketch mode",
    // after switching to Bodies to assign filament slots and never switching back.
    // The face lit by the previous move goes dark too: this return used to skip
    // clearHover, so a face stayed lit while the cursor sat on a sketch area.
    if (this.regionHoverAt?.(e.clientX, e.clientY)) {
      this.hoverDatum(null);
      this.highlighter?.clearHover();
      this.requestRender();
      return;
    }
    // A construction plane is CLICKABLE here (see handleClick's datum fallback,
    // and the right-click plane menu) in either selection mode and whether or
    // not the document has a solid — so it has to light up here too. Report
    // 50b719a3: the quad sat at its idle opacity wherever the cursor went,
    // because the hoveredDatum channel 0.1.211 added was driven only by
    // press/pull's and extrude's "up to" target pick. The plane was a large,
    // clickable, completely mute target.
    //
    // Both returns below have to be cleared first: `bodies` mode picks no faces
    // but still selects planes, and a sketch-only document has NO model at all
    // (main.ts calls viewport.clearModel() whenever a build's mesh carries no
    // positions), which is exactly the reporter's document.
    if (this.selectionMode === "bodies" || !this.model || !this.highlighter) {
      // Bodies mode lights no face or edge, so one lit before the switch
      // (setSelectionMode clears it too) must not sit there through the mode.
      this.highlighter?.clearHover();
      this.hoverDatum(this.datumUnderCursor(e.clientX, e.clientY));
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const hit = this.picker.pick(
      e.clientX,
      e.clientY,
      rect,
      this.rig.active,
      this.model,
      this.pickClip(),
    );
    // The solid wins, exactly as it does on click: a plane's quad floating in
    // front of a face must never look like the thing a click would take. `hit`
    // has already answered "is the solid under the cursor", so this costs one
    // raycast against the quads, only on frames that hit nothing solid, and
    // pickDatumAt returns immediately when the document has no planes.
    this.hoverDatum(hit ? null : this.pickDatumAt(e.clientX, e.clientY));
    this.requestRender();
    if (hit?.kind === "edge") { this.highlighter.setHover(hit); this.regionHoverAt?.(-1, -1); return; }
    // Sketch has PRIORITY over the body: hover a visible sketch's region if one is
    // under the cursor; only fall back to the solid face when no region is there.
    this.highlighter.setHover(this.regionHoverAt?.(e.clientX, e.clientY) ? null : hit);
  }

  private handleClick(e: PointerEvent) {
    if (this.pickSuppressed) return;
    const rect = this.canvas.getBoundingClientRect();

    // Sketch areas first, in EITHER mode — see handleHover for why. Without this
    // the bodies branch below returns before regionPickAt is ever consulted.
    if (
      this.selectionMode === "bodies" &&
      this.regionPickAt?.(e.clientX, e.clientY, e.ctrlKey || e.metaKey || e.shiftKey)
    ) {
      return;
    }
    // --- Bodies mode: a click selects the WHOLE body under the cursor ---
    if (this.selectionMode === "bodies" && this.model && this.highlighter) {
      const bodyId = this.bodyIdAt(e.clientX, e.clientY);
      const add = e.ctrlKey || e.metaKey;
      if (bodyId) {
        if (add) this.highlighter.toggleSelectBody(bodyId);
        else this.highlighter.selectOnlyBody(bodyId);
      } else {
        // Nothing solid under the cursor: a construction plane still selects,
        // the way it does in Faces mode and the way the right-click plane menu
        // already does in BOTH modes. Without this the hover highlight added
        // for report 50b719a3 would light a plane that a click then ignored.
        const datumId = this.pickDatumAt(e.clientX, e.clientY);
        if (datumId) {
          this.onPickDatum?.(datumId);
          return;
        }
        if (!add) this.highlighter.clearBodySelection();
      }
      this.onBodySelectionChange?.();
      this.requestRender();
      return;
    }

    const hit = this.model
      ? this.picker.pick(e.clientX, e.clientY, rect, this.rig.active, this.model, this.pickClip())
      : null;
    // Sketch has PRIORITY over the body: a visible sketch's profile area under the
    // cursor is selected instead of the solid FACE behind/under it (the user asked for
    // sketch-first). An EDGE hit is more specific and still wins; face selection resumes
    // once the sketch is hidden/consumed (its regions vanish from overlay.regions).
    if (hit?.kind !== "edge" && this.regionPickAt?.(e.clientX, e.clientY, e.ctrlKey || e.metaKey || e.shiftKey)) return;
    // a click on a construction plane (where it doesn't overlap the body) selects it
    if (!hit && this.datumQuads.length) {
      const dh = this.rayFrom(e.clientX, e.clientY).intersectObjects(this.datumQuads, false)[0];
      if (dh) {
        this.onPickDatum?.(dh.object.userData.datumId as string);
        return;
      }
    }
    if (!this.model) return;
    // Ctrl/Cmd-click adds to the selection; a plain click replaces it (mainstream MCAD).
    const add = e.ctrlKey || e.metaKey;
    if (this.highlighter) {
      if (!add) this.highlighter.clearSelection();
      if (hit?.kind === "edge") this.highlighter.toggleSelectEdge(hit.edge);
      else if (hit?.kind === "face") this.highlighter.toggleSelectFace(hit.faceId);
      this.requestRender();
    }
    this.onHit?.(hit, e.shiftKey);
    this.onSelectionChange?.();
  }

  // ---- Bodies selection mode + body helpers --------------------------------

  /** Tilt off a straight-on view so an extrude's DEPTH is visible, the way
   *  mainstream MCAD swings the camera when an extrude opens.
   *
   *  Only fires when the camera is looking very nearly ALONG the plane normal —
   *  i.e. you are still in the flat sketch view, where a prism growing toward
   *  you is invisible because it grows exactly along the view axis. If you have
   *  already orbited to an angle, the view you chose is left alone: yanking the
   *  camera away from a deliberate viewpoint is worse than not helping.
   *
   *  Animated on purpose, unlike `lookAtPlane`, which snaps. That one is a
   *  precision operation and a half-finished transition ruins it; this one is
   *  pure legibility, and camera-controls cancelling it the moment the user
   *  touches the camera is exactly the behaviour wanted.
   *
   *  Returns whether it actually moved. */
  tiltOffAxis(normal: THREE.Vector3): boolean {
    const view = this.rig.active.getWorldDirection(new THREE.Vector3());
    const n = normal.clone().normalize();
    // |dot| because the camera may look at the plane from either side. 0.985 is
    // about 10 degrees off-axis.
    if (Math.abs(view.dot(n)) < 0.985) return false;
    this.rig.controls.rotate(TILT_AZIMUTH, TILT_POLAR, true);
    this.requestRender();
    return true;
  }

  setSelectionMode(m: "faces" | "bodies") {
    if (this.selectionMode === m) return;
    this.selectionMode = m;
    // The hover belongs to the mode that lit it: the chip is clicked with the
    // pointer off the canvas, and Bodies mode never repaints a face hover.
    this.highlighter?.clearHover();
    // switching clears the other kind of selection so paint never mixes
    if (m === "bodies") this.highlighter?.clearSelection();
    else {
      this.highlighter?.clearBodySelection();
      this.onBodySelectionChange?.();
    }
    this.requestRender();
  }
  get selecting(): "faces" | "bodies" {
    return this.selectionMode;
  }

  /** which body owns a triangle's B-rep faceId (null if none). */
  faceIdToBodyId(faceId: number): string | null {
    if (!this.model) return null;
    return bodyOfFace(this.model, faceId)?.id ?? null;
  }

  /** The body under the cursor via a plain mesh raycast (no edge priority) —
   *  exactly how bodies-mode click-select resolves, so the right-click body
   *  menu agrees with a left-click at the same pixel. */
  bodyIdAt(clientX: number, clientY: number): string | null {
    if (!this.model) return null;
    const { hits, ray } = this.modelHitsAt(clientX, clientY);
    const fh = hits[0];
    if (fh) return this.faceIdToBodyId(faceIdOfHit(fh));
    // A section cap belongs to the body it fills. Before caps, a click in the
    // cut landed on that body's own inside, so this keeps selecting it.
    const cap = this.clipPlane ? this.caps.capAt(ray) : null;
    return cap ? (this.model.bodies.find((b) => b.mesh === cap.mesh)?.id ?? null) : null;
  }

  private psRay = new PickRaycaster();
  // a diagonal probe direction: never coplanar with the model's axis-aligned
  // faces, so the parity count can't graze along a face and miscount.
  private psDir = new THREE.Vector3(0.5773, 0.5772, 0.5774).normalize();
  /** True when world point `p` is INSIDE a solid body — an even/odd parity ray
   *  cast against the merged (closed, manifold) body mesh: an odd number of
   *  crossings means the point is enclosed. False when there's no model. Used by
   *  Extrude to tell whether pushing along a direction enters material (→ Cut) or
   *  leaves it (→ Join). A heuristic: the sidecar boolean guard is the authority. */
  pointInSolid(p: THREE.Vector3): boolean {
    if (!this.model) return false;
    this.psRay.set(p, this.psDir);
    this.psRay.near = 0;
    this.psRay.far = Infinity;
    // A scan is not a solid (often not even closed), so its crossings would
    // flip the parity of every point behind it.
    const hits = this.psRay.intersectObjects(visibleBodyMeshes(this.model), false);
    return hits.filter((h) => !isScanHit(h)).length % 2 === 1;
  }

  // --- face-color analysis overlays (Inspect) ---------------------------------
  // A view state painted into the per-face base color; it survives selection and
  // re-applies after each rebuild (setModel). "component" = one hue per body;
  // "draft" = overhang analysis: faces facing away from the build direction by
  // more than the threshold (measured from straight-down) are flagged red.
  analysis: "none" | "component" | "draft" = "none";
  // overhang config (transient view state, not persisted): build direction and
  // the support threshold in degrees from horizontal (45° = typical FDM default).
  private draftDir = new THREE.Vector3(0, 0, 1);
  private draftThreshold = 45;
  // per-body assigned colors (body id → hex) shown as the default base when no
  // analysis overlay is active; pushed from main.ts on color change + rebuild.
  private bodyPaint: Record<string, string> = {};
  // per-body material look from the body's appearance (bodyLook.ts); a body
  // missing here keeps render.ts's default satin plastic
  private bodyLooks: Record<string, BodyLook> = {};
  // sketch mode fades the model (setModelDimmed); the looks are applied on top
  private modelDimmed = false;
  private bodyLooksKey = "{}";
  private texturePaint: Record<number, string> = {};
  // zebra-stripe + curvature-comb overlays (display-only; re-applied on rebuild)
  private zebra = false;
  private zebraMat: THREE.ShaderMaterial | null = null;
  // per-body original material, saved while zebra is on (keyed by body id since
  // each body now owns its own mesh/material instead of one shared mesh).
  private savedMats = new Map<string, THREE.Material | THREE.Material[]>();
  private combs = false;
  private combsObj: THREE.LineSegments | null = null;

  setAnalysis(mode: "none" | "component" | "draft") {
    this.analysis = mode;
    this.applyAnalysis();
  }

  /** the current overhang build direction (as a sign+axis label) and threshold. */
  get draftConfig(): { dir: "+X" | "-X" | "+Y" | "-Y" | "+Z" | "-Z"; threshold: number } {
    const v = this.draftDir;
    const dir = v.x > 0.5 ? "+X" : v.x < -0.5 ? "-X" : v.y > 0.5 ? "+Y" : v.y < -0.5 ? "-Y" : v.z < -0.5 ? "-Z" : "+Z";
    return { dir, threshold: this.draftThreshold };
  }

  /** reconfigure overhang analysis (build direction + threshold°) and repaint. */
  setDraftConfig(dir: "+X" | "-X" | "+Y" | "-Y" | "+Z" | "-Z", threshold: number) {
    const map: Record<string, [number, number, number]> = {
      "+X": [1, 0, 0], "-X": [-1, 0, 0], "+Y": [0, 1, 0], "-Y": [0, -1, 0], "+Z": [0, 0, 1], "-Z": [0, 0, -1],
    };
    const d = map[dir];
    if (d) this.draftDir.set(...d);
    this.draftThreshold = Math.max(0, Math.min(90, threshold));
    if (this.analysis === "draft") this.applyAnalysis();
  }

  private applyAnalysis(only?: Iterable<BodyMesh>) {
    if (!this.highlighter || !this.model) return;
    if (this.analysis === "component") {
      const hue = new Map<string, THREE.Color>();
      this.model.bodies.forEach((b, i) => hue.set(b.id, componentHue(i)));
      this.highlighter.setBase((fid) => hue.get(this.faceIdToBodyId(fid) ?? "") ?? BASE_COLOR, only);
    } else if (this.analysis === "draft") {
      const B = this.draftDir;
      const OVERHANG = new THREE.Color(C.OVERHANG); // unsupported overhang (red)
      const TOP = new THREE.Color(0x49c46a); // up-facing
      const WALL = new THREE.Color(0x4aa3e2); // wall / steep-enough downward
      // a downward face is an overhang when its angle from straight-down (β) is
      // below the threshold; β=0 is a flat ceiling (worst), β=90° is a vertical
      // wall (fine). Equivalent to slicers' "support below <threshold>°".
      this.highlighter.setBase((fid) => {
        const c = this.faceNormalWorld(fid).dot(B); // cos(angle to build dir)
        if (c >= -0.02) return c > 0.02 ? TOP : WALL; // up-facing or vertical
        const beta = Math.acos(Math.min(1, -c)) * (180 / Math.PI); // 0..90, 0 = straight down
        return beta < this.draftThreshold ? OVERHANG : WALL;
      }, only);
    } else {
      // default appearance: per-face texture-inlay colors win over the body's
      // assigned color, else the neutral shade. (component/draft overlays above
      // deliberately mask both — analysis modes stay mutually exclusive.)
      this.highlighter.setBase((fid) => {
        const texHex = this.texturePaint[fid];
        if (texHex) return new THREE.Color(texHex);
        const bid = this.faceIdToBodyId(fid);
        const hex = bid ? this.bodyPaint[bid] : undefined;
        return hex ? new THREE.Color(hex) : BASE_COLOR;
      }, only);
    }
    this.requestRender();
  }

  /** set the per-body assigned colors (body id → hex) and repaint if no analysis
   *  overlay is currently masking them. */
  setBodyPaint(map: Record<string, string>) {
    // Skip the repaint when nothing actually changed. main.ts calls setModel,
    // then setBodyPaint, then setTexturePaint on EVERY build, and each of the
    // latter two runs a full colour re-upload (~40 MiB of attribute writes on
    // the reference assembly) — 0.39 s of a 0.63 s no-op rebuild. setModel
    // already paints with the maps stored here, so if the map is unchanged its
    // pass was correct and this one is pure waste. A CHANGED map still repaints,
    // which is what keeps setModel's stale-map pass from sticking.
    if (sameStringMap(this.bodyPaint, map)) return;
    this.bodyPaint = map;
    if (this.analysis === "none") this.applyAnalysis();
  }

  /** Each body's appearance preset (body id → resolved preset; absent = the
   *  default look). The colour is NOT taken from here: it reaches the vertex
   *  colours through setBodyPaint, like a print colour (see bodyLook.ts). */
  setBodyAppearance(map: Record<string, AppearancePreset>) {
    // main.ts calls this on every document change: skip when nothing changed
    // (an assembly has thousands of bodies, nearly all with no appearance)
    const key = JSON.stringify(map);
    if (key === this.bodyLooksKey) return;
    this.bodyLooksKey = key;
    const looks: Record<string, BodyLook> = {};
    for (const [id, p] of Object.entries(map)) looks[id] = lookFromPreset(p);
    this.bodyLooks = looks;
    this.applyBodyLooks();
  }

  private applyBodyLooks() {
    if (!this.model) return;
    let env: THREE.Texture | null = null;
    for (const b of this.model.bodies) {
      // `?.`: test stand-ins build a Viewport from its prototype, without fields
      const look = this.bodyLooks?.[b.id] ?? DEFAULT_LOOK;
      if (look.reflect && !env) env = studioEnvironment(this.scene.renderer);
      applyLook(b.mesh, look, env, this.modelDimmed);
    }
    this.requestRender();
  }

  /** per-face texture-inlay colors (global face id → hex), from texture features
   *  carrying a colorSlot — same lifecycle as setBodyPaint. */
  setTexturePaint(map: Record<number, string>) {
    if (sameStringMap(this.texturePaint, map)) return;
    this.texturePaint = map;
    if (this.analysis === "none") this.applyAnalysis();
  }

  /** Zebra-stripe continuity overlay: swaps the model material for a reflective
   *  striped shader (restored on toggle-off / re-applied after rebuild). */
  get zebraOn(): boolean {
    return this.zebra;
  }
  get combsOn(): boolean {
    return this.combs;
  }
  setZebra(on: boolean) {
    this.zebra = on;
    this.applyZebra();
  }
  private applyZebra() {
    if (!this.model) return;
    if (this.zebra) {
      if (!this.zebraMat) this.zebraMat = makeZebraMaterial();
      for (const b of this.model.bodies) {
        if (b.mesh.material !== this.zebraMat) {
          this.savedMats.set(b.id, b.mesh.material);
          b.mesh.material = this.zebraMat;
        }
      }
    } else if (this.zebraMat) {
      for (const b of this.model.bodies) {
        if (b.mesh.material === this.zebraMat) {
          const saved = this.savedMats.get(b.id);
          if (saved) b.mesh.material = saved;
        }
      }
      this.savedMats.clear();
    }
    this.requestRender();
  }

  /** Curvature-comb overlay along edges (rebuilt from the current model). */
  setCurvatureCombs(on: boolean) {
    this.combs = on;
    this.applyCombs();
  }
  private applyCombs() {
    if (this.combsObj) {
      this.scene.modelGroup.remove(this.combsObj);
      this.combsObj.geometry.dispose();
      (this.combsObj.material as THREE.Material).dispose();
      this.combsObj = null;
    }
    if (this.combs && this.model) {
      const seg = buildCurvatureCombs(this.model, this.model.box);
      if (seg) {
        this.combsObj = seg;
        this.scene.modelGroup.add(seg);
      }
    }
    this.requestRender();
  }

  getSelectedBodies(): string[] {
    return this.highlighter?.getSelectedBodies() ?? [];
  }

  /** Selected face ids only — O(selection). selectedFacesForPressPull() builds
   *  full selectors via faceCentroidWorld, which walks EVERY triangle of every
   *  selected face twice; on a textured face (~50k triangles) that costs
   *  milliseconds. Per-frame callers (the texture tool's rAF tick diffs the
   *  selection every tick) must use this — the full call dragged preview mode
   *  to 41fps on a hex cylinder whose committed mesh renders at 60. */
  getSelectedFaceIds(): number[] {
    return this.highlighter?.getSelectedFaces() ?? [];
  }

  /** set the body selection from outside (e.g. the browser tree). */
  setSelectedBodies(ids: string[]) {
    if (!this.highlighter) return;
    this.highlighter.clearBodySelection();
    for (const id of ids) this.highlighter.toggleSelectBody(id);
    this.onBodySelectionChange?.();
    this.requestRender();
  }

  /** Hit-test against the construction-plane quads — the right-click menu, and
   *  Press/Pull's "extrude up to this plane" target pick. Callers must try the
   *  BODY first and come here only on a miss (see handleClick): a plane's quad
   *  floating in front of the solid must never steal a face pick. */
  pickDatumAt(clientX: number, clientY: number): string | null {
    if (!this.datumQuads.length) return null;
    const dh = this.rayFrom(clientX, clientY).intersectObjects(this.datumQuads, false)[0];
    return dh ? (dh.object.userData.datumId as string) : null;
  }

  /** pickDatumAt with the ray distance to the hit, for a caller that has to
   *  weigh a plane against the solid behind or in front of it (Split Body's
   *  tool pick, where a datum lying ON a face must win the tie). */
  datumHitAt(clientX: number, clientY: number): { id: string; distance: number } | null {
    if (!this.datumQuads.length) return null;
    const dh = this.rayFrom(clientX, clientY).intersectObjects(this.datumQuads, false)[0];
    return dh ? { id: dh.object.userData.datumId as string, distance: dh.distance } : null;
  }

  /** Ray distance to the visible solid under the cursor, or null over empty
   *  space. The companion to datumHitAt. */
  surfaceHitDistance(clientX: number, clientY: number): number | null {
    if (!this.model) return null;
    const { hits, stop } = this.modelHitsAt(clientX, clientY);
    const d = hits[0]?.distance ?? stop;
    return Number.isFinite(d) ? d : null;
  }

  /** World bounding box of the given bodies' meshes, or null when none of them
   *  is on screen. Per-body geometry boxes, so a large assembly pays for one
   *  box per body (cached by three on the geometry), not per triangle. Hidden
   *  bodies count: a target picked from a Browser row may be hidden. */
  bodiesBox(ids: readonly string[]): THREE.Box3 | null {
    if (!this.model) return null;
    const want = new Set(ids);
    const out = new THREE.Box3().makeEmpty();
    const tmp = new THREE.Box3();
    for (const b of this.model.bodies) {
      if (!want.has(b.id)) continue;
      const g = b.mesh.geometry;
      if (!g.boundingBox) g.computeBoundingBox();
      if (!g.boundingBox || g.boundingBox.isEmpty()) continue;
      tmp.copy(g.boundingBox).applyMatrix4(b.mesh.matrixWorld);
      out.union(tmp);
    }
    return out.isEmpty() ? null : out;
  }

  /** pickDatumAt, but only when the solid isn't in the way — the hover-side
   *  answer to handleClick's "try the body first" rule. The quad raycast comes
   *  FIRST because it is the cheap one (it returns immediately when the
   *  document has no planes, which is most documents); the body raycast only
   *  runs on the rare frame where the cursor really is over a plane. */
  private datumUnderCursor(clientX: number, clientY: number): string | null {
    const id = this.pickDatumAt(clientX, clientY);
    if (!id) return null;
    return this.bodyIdAt(clientX, clientY) ? null : id;
  }

  /** True if (clientX,clientY) is over the ViewCube corner — so a right-click
   *  there belongs to the cube, not the model. */
  cubeHitsRegion(clientX: number, clientY: number): boolean {
    return this.cube.hitsRegion(clientX, clientY);
  }

  /** Render the document's datum/construction planes as translucent quads that
   *  can be clicked to select (and then cut by). */
  setDatumPlanes(planes: DatumPlaneQuad[]) {
    this.datumPlaneDefs = planes;
    for (const q of this.datumQuads) {
      this.datumGroup.remove(q);
      q.geometry.dispose();
      (q.material as THREE.Material).dispose();
    }
    this.datumQuads = [];
    const up = new THREE.Vector3(0, 0, 1);
    for (const p of planes) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xb98cff, // construction-plane lilac
        transparent: true,
        opacity: 0.12,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const m = new THREE.Mesh(datumQuadGeometry(this.model?.box ?? null), mat);
      m.position.set(p.origin[0], p.origin[1], p.origin[2]);
      m.quaternion.setFromUnitVectors(
        up,
        new THREE.Vector3(p.normal[0], p.normal[1], p.normal[2]).normalize(),
      );
      m.renderOrder = -1;
      m.userData.datumId = p.id;
      this.datumGroup.add(m);
      this.datumQuads.push(m);
    }
    this.hoveredDatum = null; // the quads these ids named are gone
    this.paintDatums();
  }

  /** Brighten the selected construction plane; others stay faint. */
  highlightDatum(id: string | null) {
    this.selectedDatum = id;
    this.paintDatums();
  }

  /** Brighten the construction plane under the cursor (null = none).
   *
   *  Separate from highlightDatum because the two channels overlap: an up-to
   *  target pick hovers planes while one of them may already be SELECTED, and
   *  reusing highlightDatum for hover would both clobber `selectedDatum` and
   *  dim the selected plane the moment the cursor left it. Same shape as
   *  hoverPlane over showAllPlanes for the three world planes. */
  hoverDatum(id: string | null) {
    if (id === this.hoveredDatum) return; // pointermove fires per pixel
    this.hoveredDatum = id;
    this.paintDatums();
  }

  /** The one writer of datum-quad opacity: selected outranks hovered outranks
   *  idle, so the two channels compose instead of fighting. */
  private paintDatums() {
    for (const q of this.datumQuads) {
      const id = q.userData.datumId as string;
      (q.material as THREE.MeshBasicMaterial).opacity =
        id === this.selectedDatum ? 0.32 : id === this.hoveredDatum ? 0.24 : 0.12;
    }
    this.requestRender();
  }

  /** Selectors for the currently selected edges (for pre-selected fillet/chamfer). */
  selectedEdgeSelectors(): Selector[] {
    if (!this.highlighter) return [];
    return this.highlighter.getSelectedEdges().flatMap((line): Selector[] => {
      const sel = edgeSelectorFrom({ points: line.points, body: line.body });
      return sel ? [sel] : [];
    });
  }

  /** Find the rendered edge whose polyline midpoint is nearest `mid` (world
   *  units, model-scaled tolerance) — the rebuild-stable way to re-locate an
   *  edge a saved selector or a sidecar diagnostic refers to. */
  edgeLineByMid(mid: [number, number, number]): EdgeRef | null {
    if (!this.model) return null;
    const edges = this.model.edges.map((e) => ({ points: e.points }));
    const i = nearestEdgeByMid(edges, mid, midMatchTol(this.model.box.getSize(this.projScratch).length()));
    return i == null ? null : (this.model.edges[i] ?? null);
  }

  /** Paint these edges as selected (used to pre-highlight a feature's saved
   *  member edges when re-opening it for editing). */
  selectEdgeLines(lines: EdgeRef[]) {
    if (!this.highlighter) return;
    const already = new Set(this.highlighter.getSelectedEdges());
    for (const l of lines) if (!already.has(l)) this.highlighter.toggleSelectEdge(l);
    this.requestRender();
  }

  /** Paint these faces as selected (used to pre-highlight a texture feature's
   *  saved member faces when re-opening it for editing). */
  selectFaces(faceIds: number[]) {
    if (!this.highlighter) return;
    const already = new Set(this.highlighter.getSelectedFaces());
    for (const f of faceIds) if (!already.has(f)) this.highlighter.toggleSelectFace(f);
    this.requestRender();
  }

  /** Take these faces out of the selection and leave every other face, edge and
   *  body selected (Split Body consumes the one face that filled its Tool
   *  field, and nothing else the user had selected). */
  deselectFaces(faceIds: number[]) {
    if (!this.highlighter) return;
    const selected = new Set(this.highlighter.getSelectedFaces());
    for (const f of faceIds) if (selected.has(f)) this.highlighter.toggleSelectFace(f);
    this.onSelectionChange?.();
    this.requestRender();
  }

  /** Find the face whose SURFACE is nearest `point` (world units, model-scaled
   *  tolerance) — the rebuild-stable way to re-locate a face a saved
   *  `by:"nearest"` selector refers to, so a texture feature's saved member faces
   *  can be re-highlighted on edit-reopen. Mirrors the sidecar's own
   *  by:"nearest" resolution, which also measures to the face, not to a
   *  representative point.
   *
   *  It must NOT compare against faceCentroidWorld(): that snaps to the nearest
   *  TRIANGLE centroid, which moves with tessellation density. A texture's point
   *  is minted from the DISPLACED preview mesh (dense — lands near the middle of
   *  the face) but re-anchored against the rolled-back one (a planar face is 2
   *  triangles — a third of the way to a corner). Measured on a 40 mm box top
   *  face: 9.4 mm apart, ~19x the 0.5 mm tolerance, so EVERY face texture
   *  re-opened with an empty selection.
   *
   *  `extraTol` is for callers whose point sits off the rolled-back surface by a
   *  known amount — a texture's displacement depth. */
  faceIdNear(point: [number, number, number], extraTol = 0): number | null {
    if (!this.model) return null;
    const target = new THREE.Vector3(point[0], point[1], point[2]);
    const local = new THREE.Vector3();
    const inv = new THREE.Matrix4();
    const tri = new THREE.Triangle();
    const closest = new THREE.Vector3();
    let best: number | null = null;
    let bestDist = Infinity;
    for (const body of this.model.bodies) {
      // compare in the body's local space: one matrix inverse per body instead
      // of three vector transforms per triangle.
      inv.copy(body.mesh.matrixWorld).invert();
      local.copy(target).applyMatrix4(inv);
      const pos = body.mesh.geometry.getAttribute("position");
      const index = body.mesh.geometry.getIndex()!;
      for (const [faceId, tris] of body.faceTriangles) {
        for (const t of tris) {
          tri.a.fromBufferAttribute(pos, index.getX(t * 3));
          tri.b.fromBufferAttribute(pos, index.getX(t * 3 + 1));
          tri.c.fromBufferAttribute(pos, index.getX(t * 3 + 2));
          tri.closestPointToPoint(local, closest);
          const d = closest.distanceTo(local);
          if (d < bestDist) { bestDist = d; best = faceId; }
        }
      }
    }
    const tol = midMatchTol(this.model.box.getSize(this.projScratch).length()) + Math.abs(extraTol);
    return best != null && bestDist <= tol ? best : null;
  }

  /** The face whose MESH matches a kernel face fingerprint: the same area
   *  within 5 %, a mean normal within ~8 degrees and the closest area centroid.
   *  Unlike faceIdNear it finds a face whose centroid lies off its own surface
   *  (a rim around a hole: its centroid is in the hole), because it compares
   *  the face's own centroid rather than distance to its surface. Planar faces
   *  tessellate exactly, so for them area and centroid agree to rounding. Null
   *  when nothing fits. */
  private faceIdByFingerprint(fp: { centroid: number[]; normal?: number[]; area?: number }): number | null {
    if (!this.model || fp.area === undefined || !fp.normal) return null;
    const want = new THREE.Vector3(fp.centroid[0], fp.centroid[1], fp.centroid[2]);
    const wantN = new THREE.Vector3(fp.normal[0], fp.normal[1], fp.normal[2]).normalize();
    const tri = new THREE.Triangle();
    const c = new THREE.Vector3();
    const n = new THREE.Vector3();
    let best: number | null = null;
    let bestDist = Infinity;
    for (const body of this.model.bodies) {
      const pos = body.mesh.geometry.getAttribute("position");
      const index = body.mesh.geometry.getIndex()!;
      for (const [faceId, tris] of body.faceTriangles) {
        let area = 0;
        const sum = new THREE.Vector3();
        const nsum = new THREE.Vector3();
        for (const t of tris) {
          tri.a.fromBufferAttribute(pos, index.getX(t * 3)).applyMatrix4(body.mesh.matrixWorld);
          tri.b.fromBufferAttribute(pos, index.getX(t * 3 + 1)).applyMatrix4(body.mesh.matrixWorld);
          tri.c.fromBufferAttribute(pos, index.getX(t * 3 + 2)).applyMatrix4(body.mesh.matrixWorld);
          const a = tri.getArea();
          area += a;
          sum.addScaledVector(tri.getMidpoint(c), a);
          nsum.addScaledVector(tri.getNormal(n), a);
        }
        if (!area || Math.abs(area - fp.area) > 0.05 * fp.area) continue;
        if (nsum.normalize().dot(wantN) < 0.99) continue;
        const d = sum.divideScalar(area).distanceTo(want);
        if (d < bestDist) { bestDist = d; best = faceId; }
      }
    }
    const tol = midMatchTol(this.model.box.getSize(this.projScratch).length());
    return best !== null && bestDist <= Math.max(tol, 0.01 * Math.sqrt(fp.area)) ? best : null;
  }

  /** An agent's view_show: select the faces and edges its references resolved
   *  to (faces by their fingerprint centroid, edges by their midpoint, the same
   *  rebuild-stable lookups a re-opened feature uses), replacing the selection,
   *  and frame them when asked. Counts what it found on screen: a face whose
   *  centroid lies off its own surface (a face with a hole) is not found, and
   *  is reported as not shown rather than guessed at. */
  showAgentRefs(
    faces: { centroid: number[]; normal?: number[]; area?: number }[],
    edges: { mid: number[]; length?: number }[],
    frame: boolean,
  ): { faces: number; edges: number } {
    this.clearSelection();
    const faceIds = faces
      .map((f) => this.faceIdByFingerprint(f) ?? this.faceIdNear(f.centroid as [number, number, number]))
      .filter((id): id is number => id !== null);
    const lines = edges
      .map((e) => this.edgeLineByMid(e.mid as [number, number, number]))
      .filter((l): l is EdgeRef => l !== null);
    this.selectFaces([...new Set(faceIds)]);
    this.selectEdgeLines(lines);
    this.onSelectionChange?.();
    if (frame && (faceIds.length || lines.length)) {
      // the faces' and edges' own extent: a rim around a cavity is as wide as
      // the part, whatever its area says
      const box = new THREE.Box3();
      for (const id of faceIds) for (const t of this.faceTriangles(id)) box.expandByPoint(t.a).expandByPoint(t.b).expandByPoint(t.c);
      for (const l of lines) for (const p of l.points) box.expandByPoint(new THREE.Vector3(p[0], p[1], p[2]));
      this.rig.fit(box, true);
    }
    this.requestRender();
    return { faces: faceIds.length, edges: lines.length };
  }


  /** Paint the edges nearest these midpoints red (fillet/chamfer failures).
   *  Replaces the previous error set; pass [] to clear. Re-apply after each
   *  rebuild (setModel rebuilds the highlighter, wiping paint by design). */
  setErrorEdgeMids(mids: [number, number, number][]) {
    if (!this.highlighter) return;
    const lines: EdgeRef[] = [];
    for (const mid of mids) {
      const l = this.edgeLineByMid(mid);
      if (l) lines.push(l);
    }
    this.highlighter.setErrorEdges(lines);
    this.requestRender();
  }

  /** Pre-selection for Press/Pull: return a selector for EACH selected face (one
   *  by:"nearest" per face so refs survive renumbering), plus the normal/centroid
   *  of the first face to anchor the drag arrow. Null if nothing is selected.
   *  `bodyId` is the FIRST face's body only, and the selection may span
   *  several: a tool that works on one body reads selectedFacesOnOneBody(). */
  selectedFacesForPressPull(): { selectors: Selector[]; faceIds: number[]; normal: THREE.Vector3; anchor: THREE.Vector3; bodyId: string | null } | null {
    if (!this.highlighter || !this.model) return null;
    return this.selectorsForFaceIds(this.highlighter.getSelectedFaces());
  }

  /** selectedFacesForPressPull() for a tool that works on ONE body (Press/Pull,
   *  Offset Face, Thicken, Delete Face): the selected faces on the body of the
   *  first one, and `leftOut`, the selected faces on every other body.
   *
   *  selectedFacesForPressPull returns every selected face with the body of
   *  the FIRST, and these tools stamped that one body on the whole list. The
   *  sidecar then looked for the second body's face on the first body and
   *  refused with "several faces are equally close" or "the face has moved",
   *  about a selection in which nothing was ambiguous and nothing had moved.
   *  The caller says what it left out (features/oneBodyFaces.ts). */
  selectedFacesOnOneBody(): { selectors: Selector[]; faceIds: number[]; normal: THREE.Vector3; anchor: THREE.Vector3; bodyId: string | null; leftOut: number[] } | null {
    if (!this.highlighter || !this.model) return null;
    const ids = this.highlighter.getSelectedFaces();
    const first = ids[0];
    if (first === undefined) return null;
    const body = this.faceIdToBodyId(first);
    const kept: number[] = [];
    const leftOut: number[] = [];
    for (const f of ids) (this.faceIdToBodyId(f) === body ? kept : leftOut).push(f);
    const sel = this.selectorsForFaceIds(kept);
    return sel && { ...sel, leftOut };
  }

  /** Same selectors as selectedFacesForPressPull(), but for an explicit list of
   *  face ids rather than the live highlighter selection. The texture tool uses
   *  this to resolve a deferred commit against the face ids it snapshotted when
   *  Apply was clicked — the ambient selection can drift while a rebuild is in
   *  flight, and re-reading it at retry time would silently commit to whatever
   *  is selected when the rebuild lands rather than what the user actually
   *  clicked Apply on. */
  selectorsForFaceIds(faceIds: number[]): { selectors: Selector[]; faceIds: number[]; normal: THREE.Vector3; anchor: THREE.Vector3; bodyId: string | null } | null {
    if (!this.model || faceIds.length === 0) return null;
    const selectors: Selector[] = faceIds.map((fid) => {
      const c = this.faceCentroidWorld(fid);
      return { kind: "face", by: "nearest", point: [c.x, c.y, c.z] };
    });
    const first = faceIds[0];
    if (first === undefined) return null;
    return {
      selectors,
      faceIds: [...faceIds],
      normal: this.faceNormalWorld(first),
      anchor: this.faceCentroidWorld(first),
      bodyId: this.faceIdToBodyId(first),
    };
  }

  /** Start drawing a chunked reply as it arrives. `manifest` names every body,
   *  and `bbox` is already final — which is why the camera can settle here, once,
   *  before any geometry exists, and never move again during the load.
   *
   *  The commit (setModel, with the finished result) is still authoritative;
   *  everything built here is keyed by id+etag so setModel reuses it.
   *
   *  Returns whether the fit it was asked for is paid in full, or is still
   *  owed to the commit. */
  beginProgressiveModel(
    epoch: number,
    manifest: NonNullable<RebuildResult["bodies"]>,
    result: RebuildResult,
    bbox: RebuildResult["bbox"] | null,
    hiddenBodies: string[],
    fit: boolean,
  ): boolean {
    // Nothing has arrived yet to check `bbox` against, so a box the camera
    // cannot be aimed at (missing, non-finite, or the ±1e100 of an open OCCT
    // box, see modelBox.ts) is not used at all: the stream runs on an empty
    // box and the fit waits for the commit, which measures the triangles.
    const sent = wireBox(bbox);
    const box = isSaneBox(sent) ? sent : new THREE.Box3();
    this.streaming = true;
    // Force any stray setModel during the stream down the FULL path: the
    // visibility-only fast path keys on result identity, and the in-progress
    // result is not a model anyone should shortcut against.
    this.lastResult = null;
    const view = this.progressive.begin(
      epoch, manifest, result, box, this.model, new Set(hiddenBodies),
    );
    this.adoptProgressiveView(view);
    this.targetGridZ = groundGridZ(box.min.z);
    // Fit here whenever the box is sane, so the parts arrive in view instead of
    // wherever the previous document left the camera. With a body hidden it is
    // not the whole answer: Fit frames the VISIBLE bodies (fitTarget), and only
    // the commit has their triangles to measure, so the fit stays owed to the
    // commit to finish. Not at all once the user has moved the camera over
    // this document (see setModel).
    const fitNow = fit && !this.cameraDriven && !box.isEmpty();
    if (fitNow) this.rig.fit(box, true);
    this.requestRender();
    return fitNow && hiddenBodies.length === 0;
  }

  /** Add the bodies one chunk delivered. Deliberately does NOT run the
   *  whole-model passes setModel does (groupEdgesByBody, hideFlushSeams,
   *  applyCombs, rig.fit, the unrestricted repaint, the trailing dispose): each
   *  is O(model) and would turn a load into O(chunks x model). They run exactly
   *  once, at the commit. */
  appendProgressiveBodies(
    epoch: number,
    result: RebuildResult,
    metas: NonNullable<RebuildResult["bodies"]>,
    edgesByBody: Map<string, RebuildResult["edges"]>,
    triRange: { triStart: number; triEnd: number },
    hiddenBodies: string[],
  ) {
    const before = new Set(this.progressive.current?.bodies ?? []);
    const view = this.progressive.append(
      epoch, result, metas, edgesByBody, triRange, new Set(hiddenBodies), this.resolution,
    );
    if (!view) return; // a chunk of a stream we are no longer running
    this.adoptProgressiveView(view);
    // repaint ONLY what just arrived, so streamed bodies show their assigned
    // colour rather than popping from grey at the commit
    const fresh = view.bodies.filter((b) => !before.has(b));
    if (fresh.length) this.applyAnalysis(fresh);
    this.requestRender();
  }

  /** Swap in the highlighter a new model view needs. It holds the body
   *  SELECTION, so replacing it drops the selection, and that has to be said:
   *  otherwise everything showing the selection (the "N bodies selected"
   *  prompt, the Browser's selected rows) goes on showing bodies that are no
   *  longer selected. Seen after undoing a Split Body: "359 bodies selected"
   *  over an empty selection. */
  private adoptHighlighter(next: Highlighter | null) {
    const had = (this.highlighter?.getSelectedBodies().length ?? 0) > 0;
    this.highlighter = next;
    if (had) this.onBodySelectionChange?.();
  }

  /** Tear down a stream that cannot finish. The caller then re-renders whatever
   *  the store still holds, which rebuilds the previous model from scratch, or,
   *  when it holds none (a fatal reply to an Open), nothing at all: so this
   *  leaves the empty view's state, not the dropped stream's. Leaving the grid
   *  at the stream's floor and the zoom contained around the model before it
   *  outlived even File > New (clearModel had no model to clear): the grid
   *  400 mm under the origin view, and each zoom-out notch dragged the orbit
   *  target toward a model that was gone. */
  abortProgressiveModel() {
    if (!this.streaming) return;
    this.progressive.abort();
    this.streaming = false;
    this.model = null;
    this.adoptHighlighter(null);
    this.lastResult = null;
    this.rig.setContentBounds(null);
    this.targetGridZ = 0;
    this.picker.invalidate();
    this.requestRender();
  }

  /** Publish one installment's ModelView. A FRESH object every time is required,
   *  not cosmetic: render.ts's faceIndexCache and Highlighter.byId are keyed on
   *  ModelView identity and documented as never needing invalidation because a
   *  new reply always makes a new one. */
  private adoptProgressiveView(view: ModelView) {
    this.model = view;
    this.adoptHighlighter(new Highlighter(view));
    this.picker.invalidate();
  }

  setModel(result: RebuildResult, fit = false, hiddenBodies: string[] = []) {
    const hidden = new Set(hiddenBodies);
    // VISIBILITY-ONLY fast path. An eye toggle changes no geometry: the store
    // re-emits the SAME RebuildResult object (setBodiesVisibility calls
    // emitBuild without a rebuild), so every etag matches and the whole pass
    // below reduces to flipping `visible` flags. Running it in full cost 0.63 s
    // per toggle on the 3,071-body reference assembly — a Highlighter rebuild
    // plus a full colour re-upload — and hiding bodies is the normal way to work
    // with an assembly that size, which made this the highest-frequency freeze
    // in the app.
    //
    // Keyed on result IDENTITY, so any real rebuild (a fresh reply object) takes
    // the full path. `fit` forces it too: the caller wants the camera reframed.
    if (!fit && this.model && this.lastResult === result) {
      let anyChanged = false;
      let anyShown = false;
      for (const b of this.model.bodies) {
        const vis = !hidden.has(b.id);
        if (b.mesh.visible !== vis) {
          if (vis && !b.mesh.visible) anyShown = true;
          b.mesh.visible = vis;
          b.edges.setBodyVisible(vis);
          anyChanged = true;
        }
      }
      if (anyChanged) {
        // hideFlushSeamsInner only ever HIDES (never un-hides), and a hidden
        // body's faces are never a candidate (see its doc comment), so a
        // hide-only change (Isolate's common case) can only ever SHRINK the
        // candidate pool — nothing it could newly hide, nothing to recompute.
        // Only a body going HIDDEN -> VISIBLE can expose a same-body seam
        // that was skipped while it was off-screen (field report 8c6ad338),
        // so only that transition re-runs the pass. Its candidate-matching
        // cost scales with faces sharing a plane across the WHOLE model, not
        // with edge count, so it is NOT bounded by FLUSH_SEAM_MAX_EDGES the
        // way the full rebuild path is — gating on anyShown keeps the common
        // eye-toggle/Isolate case (hide-only) back down to the flag flip this
        // fast path exists for.
        if (anyShown) this.hideFlushSeams();
        for (const d of edgeObjects(this.model)) d.flush();
        // This path keeps the Highlighter, and with it whatever was selected
        // on a body it has just hidden: Delete then removed a face nobody
        // could see. (The edge pick needs nothing here: Picker.edgeTargets
        // asks which bodies are shown on every pick.)
        const gone = this.highlighter?.dropHidden();
        if (gone) {
          // before the news, so whoever hears it finds everything that hung
          // on those faces already gone (see onSelectionHidden)
          if (gone.length) this.onSelectionHidden?.(gone);
          this.onSelectionChange?.();
        }
        // Render-on-demand: flipping `visible` dirties nothing the loop can
        // see. Without this line the eye toggle repaints only because main.ts
        // happens to call setErrorEdgeMids next, which requests a frame (a
        // headless drive of 63c669f read needsRender false after this path
        // alone). That is its business, not this path's, as with the full
        // path below.
        this.requestRender();
      }
      return;
    }
    // A stream that reached here has done its job: every body it built is keyed
    // by id+etag, so the diff below reuses them all and this call reduces to the
    // whole-model passes the stream deliberately skipped. finish(), not abort():
    // the bodies now belong to the model, and disposing them here would throw
    // away exactly the work the stream existed to do.
    if (this.streaming) {
      this.progressive.finish();
      this.streaming = false;
    }
    this.lastResult = result;
    const bodyMeta = result.bodies ?? [];
    const bodyIds = new Set(bodyMeta.map((b) => b.id));
    const { byBody, orphans } = groupEdgesByBody(result.edges, bodyIds);

    // bodies from the PREVIOUS model, keyed by id — consumed as we go; whatever
    // is left at the end no longer exists in this reply and gets disposed.
    const prevBodies = new Map<string, BodyMesh>(this.model?.bodies.map((b) => [b.id, b]) ?? []);

    // Which bodies actually need rebuilding — an unchanged etag reuses its GPU
    // objects untouched. Settled BEFORE the build loop (which consumes
    // prevBodies) so the triangle partition covers exactly those bodies:
    // bucketing a reused body's triangles would be pure waste.
    const rebuilding = new Set<string>();
    for (const meta of bodyMeta) {
      const prev = prevBodies.get(meta.id);
      if (!(prev && canReuseBody(prev, meta))) rebuilding.add(meta.id);
    }
    // One shared partition of the reply's triangles, so the build below is O(model)
    // instead of O(bodies x model) — the difference between 2s and 38s on an
    // imported assembly. Not worth it for a single body (the live-preview drag
    // path): buildBodyMesh's own scan costs the same there.
    const partition = rebuilding.size > 1 ? partitionMesh(result, rebuilding) : undefined;

    const bodies: BodyMesh[] = [];
    for (const meta of bodyMeta) {
      const prev = prevBodies.get(meta.id);
      prevBodies.delete(meta.id);
      let body: BodyMesh;
      if (prev && canReuseBody(prev, meta)) {
        // unchanged since the last reply — keep its GPU objects untouched, just
        // reset the transient display state a rebuild used to wipe for free.
        body = prev;
        rebaseBodyFaces(body, meta.faceStart);
        resetBodyAppearance(body);
      } else {
        body = buildBodyMesh(result, meta, byBody.get(meta.id) ?? [], this.resolution, meta.etag, partition);
        if (prev) {
          this.scene.modelGroup.remove(prev.mesh);
          this.scene.modelGroup.remove(prev.edges.object);
          disposeBody(prev);
        }
        this.scene.modelGroup.add(body.mesh);
        this.scene.modelGroup.add(body.edges.object);
      }
      body.mesh.visible = !hidden.has(meta.id);
      body.edges.setBodyVisible(body.mesh.visible);
      bodies.push(body);
    }
    // any body left in prevBodies is gone from this reply — dispose it
    for (const stale of prevBodies.values()) {
      this.scene.modelGroup.remove(stale.mesh);
      this.scene.modelGroup.remove(stale.edges.object);
      disposeBody(stale);
    }

    // orphan edges (no owning body — see ModelView.orphanEdges) are rebuilt
    // fresh every call; there's no per-body cache key to reuse them by.
    if (this.model?.orphanEdges) {
      this.scene.modelGroup.remove(this.model.orphanEdges.object);
      this.model.orphanEdges.dispose();
    }
    const orphanEdges = orphans.length ? buildEdgeLines(orphans, this.resolution) : null;
    if (orphanEdges) this.scene.modelGroup.add(orphanEdges.object);

    // Never the sidecar's box verbatim: every consumer below (grid floor,
    // orbit containment, datum quad size, Fit) trusts it, and one bad box
    // blanked the whole view (modelBox.ts). A sane box is used as sent.
    const { box } = documentBox(result.bbox, result.mesh.positions);
    const edges = bodies.flatMap((b) => b.edges.refs).concat(orphanEdges?.refs ?? []);
    this.model = { bodies, edges, orphanEdges, box };

    this.hideFlushSeams();
    // hideFlushSeams flushes what it hid, but it early-returns on an edgeless
    // model — and a reused body may have just been un-hidden by
    // resetBodyAppearance. flush() is a no-op when nothing changed, so this is
    // free and closes that gap.
    for (const d of edgeObjects(this.model)) d.flush();
    this.picker.invalidate(); // edge geometry just changed — drop cached targets
    this.adoptHighlighter(new Highlighter(this.model));
    // A floor UNDER the model, never a lid over the origin: groundGridZ clamps
    // at 0 so a body lifted off the origin leaves the grid on the XY plane.
    this.targetGridZ = groundGridZ(this.model.box.min.z);
    this.rig.setContentBounds(this.model.box); // a zoom may not walk the orbit target away from this
    // The datum quads are sized from the model's bounding box, so a build that
    // changes the box has to re-lay them — otherwise a plane keeps the previous
    // model's size and its boundary can end mid-body again (report f45fe95c).
    if (this.datumPlaneDefs.length) this.setDatumPlanes(this.datumPlaneDefs);
    this.applyAnalysis(); // paints the analysis overlay, or assigned body colors when "none"
    this.applyBodyLooks(); // before zebra, which keeps the material it swaps out
    if (this.zebra) this.applyZebra();
    if (this.combs) this.applyCombs();
    // `fit` is a load's owed fit, not a command, so it gives way to the user:
    // a large load streams for seconds (minutes cold), and someone who orbited
    // to watch the parts arrive must not be yanked to a fresh Fit when the
    // build commits. main.ts calls releaseCamera() at a replacing document's
    // first frame, so the flag means exactly "the user moved the camera while
    // this document was on screen".
    if (fit && !this.cameraDriven) this.rig.fit(this.fitTarget(this.model), true);
    // A section cut outlives the rebuild that replaced these materials (#17).
    // Unconditional: applyClipPlane with no plane is what the fresh materials
    // already are, so this costs a loop and nothing else.
    this.applyClipPlane();
    // The new model is on screen only once a frame is drawn. applyAnalysis above
    // happens to request one today, but that is its business, not this method's:
    // under render-on-demand a commit that draws nothing leaves the previous
    // frame up until the next pointermove. Ask explicitly (requestRender only
    // sets a dirty flag, so the extra call costs nothing).
    this.requestRender();
  }

  /** Wall-clock cost of the last hideFlushSeams() pass, ms — surfaced in
   *  sceneStats so a slow open reports what it actually spent the time on. */
  seamMs = 0;
  /** Set when the pass was skipped for being too big (see FLUSH_SEAM_MAX_EDGES). */
  seamSkipped = false;

  /** Flush-seam hiding (display-only). A contact line between ALIGNED pieces
   *  glued inside ONE body reads as a scar across a continuous surface. Hide
   *  an edge when two DISTINCT coplanar, same-orientation planar faces of the
   *  SAME BODY sit on OPPOSITE SIDES of it (the surface provably continues
   *  across, checked against the actual triangles — so a hole rim, whose far
   *  side is empty space, can never be swallowed). A real step keeps its
   *  line: a visible seam now MEANS misalignment. Two DIFFERENT bodies never
   *  have a seam hidden between them, flush or not: they are two objects in
   *  the user's mental model, and silently erasing the line where they touch
   *  read as a rendering bug (reports 57dbc91e, 8c6ad338) — a user who wants
   *  the seamless look can Combine/Join them, which already gets this
   *  treatment. */
  private hideFlushSeams() {
    const t0 = performance.now();
    this.seamMs = 0;
    this.seamSkipped = false;
    try {
      const edges = this.model?.edges.length ?? 0;
      if (edges > FLUSH_SEAM_MAX_EDGES) {
        // Not silent: sceneStats reports the skip, so a bug report from an
        // assembly shows seams were left visible ON PURPOSE rather than
        // looking like the feature is broken.
        this.seamSkipped = true;
        return;
      }
      this.hideFlushSeamsInner();
    } finally {
      this.seamMs = performance.now() - t0;
    }
  }

  private hideFlushSeamsInner() {
    const model = this.model;
    if (!model || !model.edges.length) return;

    // one pass over every body's own (already-isolated) index buffer: per-face
    // normal / plane point / bbox / planarity / triangle list (curved faces
    // never hide a seam). faceId is globally unique across bodies (the wire
    // protocol partitions it per body), so a single Map keyed by faceId still
    // spans the whole model correctly, one body per entry — bodyId below is
    // what later gates the hide decision to same-body pairs only.
    interface FInfo {
      planar: boolean;
      n: THREE.Vector3; p: THREE.Vector3;
      min: THREE.Vector3; max: THREE.Vector3;
      bodyId: string;
      tris: { body: BodyMesh; t: number }[]; // (owning body, LOCAL triangle index)
    }
    const faces = new Map<number, FInfo>();
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    const ab = new THREE.Vector3(), ac = new THREE.Vector3(), n = new THREE.Vector3();
    for (const body of model.bodies) {
      // A scan has no edges and its one "face" is never planar, so it can never
      // hide a seam, and walking it cost ~105 ms per rebuild on a 1.3M-triangle
      // scan (measured) for nothing. A hidden body's faces must never count as
      // a flush-seam candidate either: with nothing of it on screen, erasing a
      // neighbour's own edge against it left no way to see why (report
      // 8c6ad338) — and since hiding is same-body-only below, the only seam a
      // hidden body could still affect is its own, which is moot while it's
      // not drawn.
      if (body.meshOnly || !body.mesh.visible) continue;
      const pos = body.mesh.geometry.getAttribute("position");
      const index = body.mesh.geometry.getIndex()!;
      const ids = body.faceIds;
      const mw = body.mesh.matrixWorld;
      for (let t = 0; t < ids.length; t++) {
        a.fromBufferAttribute(pos, index.getX(t * 3)).applyMatrix4(mw);
        b.fromBufferAttribute(pos, index.getX(t * 3 + 1)).applyMatrix4(mw);
        c.fromBufferAttribute(pos, index.getX(t * 3 + 2)).applyMatrix4(mw);
        n.copy(ab.copy(b).sub(a)).cross(ac.copy(c).sub(a));
        const len = n.length();
        const id = ids[t];
        if (id === undefined) continue;
        let f = faces.get(id);
        if (!f) {
          f = {
            planar: true,
            n: len > 1e-9 ? n.clone().divideScalar(len) : new THREE.Vector3(),
            p: a.clone(), min: a.clone(), max: a.clone(), bodyId: body.id, tris: [],
          };
          faces.set(id, f);
        } else if (len > 1e-9 && f.n.lengthSq() > 0.5 && n.clone().divideScalar(len).dot(f.n) < 0.9998) {
          f.planar = false;
        } else if (len > 1e-9 && f.n.lengthSq() < 0.5) {
          f.n.copy(n).divideScalar(len);
        }
        f.tris.push({ body, t });
        for (const v of [a, b, c]) { f.min.min(v); f.max.max(v); }
      }
    }

    const TOL = 0.02;  // on-plane tolerance (mm) — flush contacts are exact
    const INFL = 0.5;  // bbox slack for candidate gathering
    const EPS = 0.3;   // side-sample offset from the edge (mm)
    const planar = [...faces.values()].filter((f) => f.planar && f.n.lengthSq() > 0.5);

    const tri = new THREE.Triangle();
    const closest = new THREE.Vector3();
    const contains = (f: FInfo, q: THREE.Vector3) => {
      if (
        q.x < f.min.x - EPS || q.x > f.max.x + EPS ||
        q.y < f.min.y - EPS || q.y > f.max.y + EPS ||
        q.z < f.min.z - EPS || q.z > f.max.z + EPS
      ) return false;
      for (const { body, t } of f.tris) {
        const pos = body.mesh.geometry.getAttribute("position");
        const index = body.mesh.geometry.getIndex()!;
        const mw = body.mesh.matrixWorld;
        tri.a.fromBufferAttribute(pos, index.getX(t * 3)).applyMatrix4(mw);
        tri.b.fromBufferAttribute(pos, index.getX(t * 3 + 1)).applyMatrix4(mw);
        tri.c.fromBufferAttribute(pos, index.getX(t * 3 + 2)).applyMatrix4(mw);
        tri.closestPointToPoint(q, closest);
        if (closest.distanceTo(q) < 0.05) return true;
      }
      return false;
    };

    const lo = new THREE.Vector3(), hi = new THREE.Vector3();
    const m = new THREE.Vector3(), d = new THREE.Vector3(), s = new THREE.Vector3();
    const qPlus = new THREE.Vector3(), qMinus = new THREE.Vector3();
    for (const line of model.edges) {
      const pts = line.points;
      if (!pts || pts.length < 2) continue;
      lo.set(Infinity, Infinity, Infinity);
      hi.set(-Infinity, -Infinity, -Infinity);
      for (const q of pts) {
        lo.x = Math.min(lo.x, q[0]); lo.y = Math.min(lo.y, q[1]); lo.z = Math.min(lo.z, q[2]);
        hi.x = Math.max(hi.x, q[0]); hi.y = Math.max(hi.y, q[1]); hi.z = Math.max(hi.z, q[2]);
      }
      // candidate faces: planar, edge lies in their plane, bbox borders the edge
      const cands: FInfo[] = [];
      for (const f of planar) {
        if (
          f.min.x - INFL > lo.x || f.max.x + INFL < hi.x ||
          f.min.y - INFL > lo.y || f.max.y + INFL < hi.y ||
          f.min.z - INFL > lo.z || f.max.z + INFL < hi.z
        ) continue;
        let on = true;
        for (const q of pts) {
          const dd =
            (q[0] - f.p.x) * f.n.x + (q[1] - f.p.y) * f.n.y + (q[2] - f.p.z) * f.n.z;
          if (Math.abs(dd) > TOL) { on = false; break; }
        }
        if (on) cands.push(f);
      }
      if (cands.length < 2) continue;
      const c0 = cands[0];
      if (!c0) continue;

      // side samples at the edge midpoint, perpendicular to the edge IN the plane
      const k = Math.floor((pts.length - 1) / 2);
      const pk = pts[k], pk1 = pts[k + 1];
      if (!pk || !pk1) continue;
      m.set(
        (pk[0] + pk1[0]) / 2,
        (pk[1] + pk1[1]) / 2,
        (pk[2] + pk1[2]) / 2,
      );
      d.set(
        pk1[0] - pk[0],
        pk1[1] - pk[1],
        pk1[2] - pk[2],
      );
      if (d.lengthSq() < 1e-12) continue;
      d.normalize();
      s.crossVectors(d, c0.n).normalize();
      qPlus.copy(m).addScaledVector(s, EPS);
      qMinus.copy(m).addScaledVector(s, -EPS);

      // the surface continues across iff DISTINCT same-orientation faces own
      // the two sides (one face owning both = the edge wraps a slot/hole rim).
      // Same body only (DECIDED): a flush contact between two DIFFERENT
      // bodies keeps its edge — see this method's doc comment.
      let gPlus: FInfo | null = null;
      let gMinus: FInfo | null = null;
      for (const f of cands) if (contains(f, qPlus)) { gPlus = f; break; }
      for (const f of cands) if (contains(f, qMinus)) { gMinus = f; break; }
      if (
        gPlus && gMinus && gPlus !== gMinus &&
        gPlus.bodyId === gMinus.bodyId && gPlus.n.dot(gMinus.n) > 0.999
      ) {
        line.draw.setHidden(line.slot, true);
      }
    }
    // hiding is a geometry rebuild, so batch it: one flush per body, not one
    // per hidden edge (this loop hides thousands on an imported assembly).
    for (const draw of edgeObjects(model)) draw.flush();
  }

  /** Drop the model. `fit` is a load's owed fit (see setModel) for a document
   *  with no solid: it frames the human-scale origin view, as Fit does. */
  clearModel(fit = false) {
    // END THE STREAM FIRST, whether or not there is a model. A build whose mesh is empty
    // (any document with a sketch but no solid yet) still arrives chunked, so it
    // opens a stream, and main.ts answers it with clearModel instead of
    // setModel — the other exit that clears the flag. With the flag left raised,
    // pickSuppressed stays true and the viewport picks NOTHING: on a sketch-only
    // document, clicking a profile area to pre-select it for Extrude did nothing
    // at all (field report 91b20cce).
    //
    // Unconditional because dropping the model and ending the stream are
    // separate duties and only one of them depends on there being a model: a
    // caller that clears without one (an aborted stream, then a fatal reply)
    // must not strand the flag, invisibly, for the rest of the session.
    //
    // finish() hands ownership of the stream's bodies to the model — including
    // any it was HOLDING on screen from the previous model (progressive.ts
    // `stale`), which it drops without removing. That is safe here only because
    // the reply this path answers has an empty mesh and so names no bodies:
    // begin() disposed every previous body and stale is provably empty. A reply
    // that named bodies but carried no mesh would leave those held meshes drawn
    // and leaked; abort() is not the fix (it would double-dispose against the
    // disposeModel below), a narrower drop would be.
    if (this.streaming) {
      this.progressive.finish();
      this.streaming = false;
    }
    if (this.model) {
      for (const b of this.model.bodies) this.scene.modelGroup.remove(b.mesh);
      for (const d of edgeObjects(this.model)) this.scene.modelGroup.remove(d.object);
      disposeModel(this.model);
      this.model = null;
      this.adoptHighlighter(null);
      this.savedMats.clear(); // materials died with the model
    }
    // Not behind the model: whatever dropped the model before this call (an
    // aborted stream) must not leave its grid height and containment ball for
    // the empty view to inherit, and an early return here kept both.
    this.rig.setContentBounds(null); // nothing to keep the orbit target near
    this.targetGridZ = 0; // no model → grid back on the world XY plane
    // After the ball is gone: Fit reads it for how far an ortho camera stands
    // back (fitDistance's reach), and the old model's ball stood the empty
    // view's camera 1,992 mm out in Ortho (measured, a 2 m box then a fatal Open).
    if (fit && !this.cameraDriven) this.rig.fit(new THREE.Box3(), true);
    if (this.combsObj) {
      this.scene.modelGroup.remove(this.combsObj);
      this.combsObj.geometry.dispose();
      (this.combsObj.material as THREE.Material).dispose();
      this.combsObj = null;
    }
    this.requestRender();
  }

  fitView() {
    // With no model this used to do nothing whatsoever, which is the worst
    // possible moment for it: a user who has zoomed until the grid and origin
    // are off screen reaches for Fit, and Fit is the one command that knows
    // where "here" is. rig.fit() already answers an empty box with a
    // human-scale view of the origin, so hand it one rather than returning.
    const box = this.model ? this.fitTarget(this.model) : new THREE.Box3();
    // Visible canvases too (the reference images being traced): with no model
    // yet, a canvas is the only thing on screen, and Fit has to find it.
    const extra = this.fitExtra?.();
    if (extra && !extra.isEmpty()) box.union(extra);
    this.rig.fit(box, true);
  }

  /** More for the Fit command to frame beside the visible bodies: the visible
   *  canvases and the open sketch's drawing (main.ts wires it). Only the command
   *  reads it, not the load fit or the resize re-fit, which frame the model. */
  fitExtra: (() => THREE.Box3 | null) | null = null;

  /** What every Fit frames (the command, Home/F6, the SpaceMouse button, the
   *  load fit and the resize re-fit): the VISIBLE bodies, so Fit after Isolate
   *  frames the isolated body rather than the whole assembly around it. Every
   *  body when none is visible, and the model box when no body has triangles
   *  yet.
   *
   *  During a stream it is the model box whenever that box is sane: the bodies
   *  are only the ones delivered so far, while the sidecar's box is already the
   *  whole document. Framing the bodies there, a resize a few chunks in zoomed
   *  onto the first handful of parts, and the commit, whose fit was already
   *  paid at the first frame, left it there.
   *
   *  Cheap enough for the resize path: over 3,072 synthetic bodies (node,
   *  2.4M vertices) the first call took 23 ms, because three computes and
   *  caches each geometry's box, and every call after that 1.7 ms. */
  private fitTarget(model: ModelView): THREE.Box3 {
    if (this.streaming && isSaneBox(model.box)) return model.box.clone();
    const box = framingBox(model.bodies.map((b) => b.mesh));
    return box.isEmpty() ? model.box.clone() : box;
  }

  /** Forget that the user has driven the camera, so the next model gets its
   *  owed load fit and is kept framed through resizes, the way a fresh
   *  launch's is. For a document replacement, at the new document's FIRST
   *  frame (main.ts, loadDebts.ts): until then the old one is on screen, and
   *  the camera decisions the user makes are about it. */
  releaseCamera() {
    this.userMovedCamera = false;
    this.cameraDriven = false;
  }

  /** The user moved the camera by a path camera-controls never reports: the
   *  wheel, and the SpaceMouse, which drives the rig directly (truck, zoomBy,
   *  tumble, roll) and so fires neither `controlstart` nor the rig's
   *  onUserMove. From here on a load's owed Fit and the resize re-fit leave
   *  the camera where the user put it. */
  noteCameraDriven() {
    this.userMovedCamera = true;
    this.cameraDriven = true;
  }

  /** Turn the view one arrow-key step (VIEW_STEP). `right` / `down` are -1, 0
   *  or 1, and each turns the view the way a drag in that direction does — the
   *  signs are the ones moveOrbit hands tumbleBy. A locked sketch view stays put. */
  stepView(right: number, down: number) {
    if (!this.rig.orbitStep(-right * VIEW_STEP, -down * VIEW_STEP)) return;
    this.noteCameraDriven(); // a key, like the SpaceMouse, is a path the rig never reports
    this.requestRender();
  }

  /** Back to the startup view: iso orientation, framed on whatever exists — or
   *  on the origin when nothing does. File > New leaves an empty document, and
   *  it used to leave the camera exactly where it was: "the window view does not
   *  reset itself, I got lost at least once when I zoomed out to the extent that
   *  the origin and grid had disappeared ... the only quick way back was to exit
   *  and reload SindriCAD" (field report 32887098). */
  resetView() {
    this.rig.setStandardView("iso");
    this.fitView();
  }

  showAllPlanes(on: boolean) {
    for (const k of ["XY", "XZ", "YZ"] as Plane3[]) {
      const m = this.scene.planes[k];
      m.visible = on;
      (m.material as THREE.MeshBasicMaterial).opacity = on ? 0.18 : 0.08;
    }
    this.requestRender();
  }

  /** Brighten the plane under the cursor during plane-pick (null = none). */
  hoverPlane(kind: Plane3 | null) {
    for (const k of ["XY", "XZ", "YZ"] as Plane3[]) {
      const m = this.scene.planes[k];
      if (!m.visible) continue;
      (m.material as THREE.MeshBasicMaterial).opacity = k === kind ? 0.36 : 0.14;
    }
    this.requestRender();
  }

  /**
   * Raycast the three plane quads and return the plane whose surface is nearest
   * the camera under the cursor — i.e. the one you're pointing at.
   * `intersectObjects` returns hits sorted nearest-first, so hits[0] is it.
   */
  pickPlane(clientX: number, clientY: number): Plane3 | null {
    return this.basePlaneHitAt(clientX, clientY)?.plane ?? null;
  }

  /** pickPlane with the ray distance to the hit: the companion to datumHitAt
   *  for a pick that offers both kinds and must take the nearer one. */
  basePlaneHitAt(clientX: number, clientY: number): { plane: Plane3; distance: number } | null {
    this.rayFrom(clientX, clientY);
    const meshes = (["XY", "XZ", "YZ"] as Plane3[]).map((k) => this.scene.planes[k]);
    const hit = this.sharedRaycaster.intersectObjects(meshes, false)[0];
    const plane = hit?.object.userData.plane as Plane3 | undefined;
    return hit && plane ? { plane, distance: hit.distance } : null;
  }

  /**
   * Raycast the solid; if a face is hit, derive a sketch plane from it
   * (origin = the global origin projected onto the face's plane, normal = face
   * normal, xdir = a tangent). Lets you sketch on a face of an existing body.
   *
   * The origin is NOT the face's own centroid. Grid snapping rounds in
   * plane-LOCAL coordinates (see snap.ts), so the plane origin decides where the
   * lattice falls in world space; anchoring on the face gave every sketch-on-face
   * its own grid, offset from the model's by a tessellation-dependent fraction of
   * a millimetre. Reported 2026-08-02: "sketch #1 was snapped to grid, went to
   * draw #2 and the center of 1 was not on grid anymore" — that document has a
   * sketch on the top face of a cylinder centred on the origin anchored at
   * (3.4797, 1.0501, 10) instead of (0, 0, 10).
   *
   * Projecting the global origin is what datumPlaneDef (main.ts) and
   * planeOffsetTool already do, so this makes face-picking consistent with every
   * other way of getting a sketch plane, and every plane parallel to a base plane
   * shares one lattice. For a plane through `p` with unit normal `n`, that
   * projection is `n * (n · p)`.
   */
  pickFacePlane(clientX: number, clientY: number): PlaneDef | null {
    if (!this.model) return null;
    const hit = this.modelHitsAt(clientX, clientY).hits[0];
    if (!hit || !hit.face || isScanHit(hit)) return null;
    const mesh = hit.object as THREE.Mesh;
    const pos = mesh.geometry.getAttribute("position");
    const a = new THREE.Vector3().fromBufferAttribute(pos, hit.face.a);
    const b = new THREE.Vector3().fromBufferAttribute(pos, hit.face.b);
    const c = new THREE.Vector3().fromBufferAttribute(pos, hit.face.c);
    const normal = b.sub(a).cross(c.sub(a)).normalize().transformDirection(mesh.matrixWorld).normalize();
    // `hit.point` is world-space and lies on the picked surface, so it fixes the
    // plane without walking every triangle of the face the way a centroid does.
    const def = planeFromFace([normal.x, normal.y, normal.z], [hit.point.x, hit.point.y, hit.point.z]);
    return alignToFlatFace(def, this.faceTriangles(faceIdOfHit(hit)), planarityTol(this.model));
  }

  /** The face REFERENCE to store beside a plane that pickFacePlane just returned,
   *  so the sidecar can re-derive that plane from the live face on every rebuild
   *  and the sketch follows the face when the body changes upstream (GH #52).
   *
   *  Composed from pickFaceForPressPull rather than raycasting again by hand, so
   *  the stored point is the same on-surface hit point every other face selector
   *  in the app carries, and the body stamp comes from the same place.
   *
   *  Null on a CURVED face. pickFacePlane happily returns a tangent plane there
   *  and that plane is a fine thing to draw on — but there is no face frame to
   *  follow, and re-deriving one from a barrel would slide the sketch to
   *  wherever the tessellation happened to put the hit triangle. Null also when
   *  the owning body is unknown: an unstamped selector resolves against the
   *  sidecar's ACTIVE body (see _group_sels_by_body), which is the silent
   *  wrong-body fault this repo has shipped twice — no anchor at all is merely
   *  today's behaviour, an anchor on the wrong body moves the sketch.
   *
   *  Callers must SAY when this returns null: an unanchored sketch looks exactly
   *  like an anchored one until the day the face moves without it. */
  faceAnchor(clientX: number, clientY: number, plane: PlaneDef): Selector | null {
    const hit = this.pickFaceForPressPull(clientX, clientY);
    if (!hit || !hit.bodyId) return null;
    const n = new THREE.Vector3(...plane.normal);
    const d = n.dot(new THREE.Vector3(...plane.origin));
    if (!faceLiesOnPlane(this.faceTriangles(hit.faceId), n, d, planarityTol(this.model))) return null;
    return { ...hit.selector, body: hit.bodyId };
  }

  /** The sketch plane of the face the user has ALREADY selected, so pressing
   *  Sketch can use that face instead of demanding a second click on it.
   *  Reported: "I select the face, hit Sketch, and it asks me to select the
   *  face" — Press/Pull two buttons away already honours the same selection.
   *
   *  Built on selectedFacesForPressPull, not on a raycast of its own: the
   *  normal, the on-surface anchor and the face selector all come from there
   *  when a tool works off the selection, and a second recipe for those three is
   *  how two routes to one face drift apart.
   *
   *  The plane itself is composed exactly as pickFacePlane composes it — origin
   *  = the GLOBAL origin projected onto the face plane (see the grid-lattice
   *  reasoning there, this is NOT the face centroid), xdir by the same
   *  gram-schmidt — so selecting a face and clicking it give the same U/V axes
   *  and the same grid.
   *
   *  Null when there is nothing to be sure about, and the caller then falls back
   *  to the interactive pick (which prompts, so the refusal is never silent):
   *  no selection; more than one face, which names more than one plane; a CURVED
   *  face, where the tangent has no frame to follow (see faceAnchor); or an
   *  unknown owning body, since an unstamped face selector resolves against the
   *  sidecar's ACTIVE body. */
  selectedFaceSketchPlane(): { plane: PlaneDef; face: Selector } | null {
    const sel = this.selectedFacesForPressPull();
    if (!sel || sel.faceIds.length !== 1 || !sel.bodyId) return null;
    const faceId = sel.faceIds[0];
    const selector = sel.selectors[0];
    if (faceId === undefined || !selector) return null;
    const normal = sel.normal.clone().normalize();
    const d = normal.dot(sel.anchor);
    if (!faceLiesOnPlane(this.faceTriangles(faceId), normal, d, planarityTol(this.model))) return null;
    const def = planeFromFace([normal.x, normal.y, normal.z], [sel.anchor.x, sel.anchor.y, sel.anchor.z]);
    return {
      plane: alignToFlatFace(def, this.faceTriangles(faceId), planarityTol(this.model)),
      face: { ...selector, body: sel.bodyId },
    };
  }

  /** Edge-only pick for the fillet/chamfer edge-selection tools: the wide grab
   *  radius, over the edges that are drawn. One behind a body is left out
   *  (Picker.hiddenAt), as the ordinary selection already left it out. */
  pickEdgeAt(clientX: number, clientY: number): EdgeHit | null {
    if (!this.model) return null;
    const rect = this.canvas.getBoundingClientRect();
    const clip = this.pickClip();
    const hidden = this.picker.hiddenAt(clientX, clientY, rect, this.rig.active, this.model, clip);
    return this.picker.pickEdge(clientX, clientY, rect, this.rig.active, this.model, undefined, clip, hidden);
  }

  /** pickEdgeAt over an edge set the caller drew itself (addEdgeOverlay)
   *  rather than the model on screen: the fillet/chamfer tool's snapshot of
   *  its input edges, taken before its own live preview replaced them.
   *
   *  The overlay is drawn depth-tested against the model on screen, so that
   *  model is what hides an edge of it here too. This passed no test at all:
   *  Fillet lit an edge on the far side of the body from the middle of the
   *  face in front of it, in a colour that is depth-tested and so showed
   *  nothing, and the click filleted it. */
  pickEdgeOn(clientX: number, clientY: number, overlay: BodyEdges[]): EdgeHit | null {
    const targets = overlay.filter((d) => d.pickable).map((d) => d.object);
    if (!targets.length) return null;
    const rect = this.canvas.getBoundingClientRect();
    const clip = this.pickClip();
    const hidden = this.model ? this.picker.hiddenAt(clientX, clientY, rect, this.rig.active, this.model, clip) : undefined;
    return this.picker.pickEdgeOn(clientX, clientY, rect, this.rig.active, targets, undefined, clip, hidden);
  }

  /** Show a caller-owned edge set over the model, cut by the section plane
   *  the way the model's own edges are. Remove each with removeFromScene. */
  addEdgeOverlay(overlay: BodyEdges[]) {
    for (const d of overlay) {
      d.material.clippingPlanes = this.clipPlane ? [this.clipPlane] : null;
      d.setResolution(this.resolution);
      this.addToScene(d.object);
    }
  }

  /** All visible edge lines of the current model — for tangent-chain expansion. */
  visibleEdgeLines(): EdgeRef[] {
    return this.model ? this.picker.visibleEdges(this.model) : [];
  }

  /** A body CORNER under the cursor within `maxPx` screen pixels, with every
   *  visible edge that ends there (Picker.pickVertex), as a section cut shows
   *  them (pickClip). There was no corner picking anywhere before Extrude's
   *  start and end objects (GH #41).
   *  `behind`: behindSurfaceAt's test for this pixel, if the caller has it. */
  pickVertexAt(
    clientX: number,
    clientY: number,
    maxPx = 8,
    behind?: (world: THREE.Vector3) => boolean,
  ): { point: THREE.Vector3; edges: EdgeRef[] } | null {
    if (!this.model) return null;
    const rect = this.canvas.getBoundingClientRect();
    return this.picker.pickVertex(clientX, clientY, rect, this.rig.active, this.model, maxPx, this.pickClip(), behind);
  }

  /** A test for "this world point is hidden behind a body at this pixel"
   *  (Picker.occluderAt), for a pick that weighs things the ray cannot hit: a
   *  sketch point or a sketch curve, which would otherwise take a click aimed
   *  at the body in front of them. The body as a section cut shows it
   *  (pickClip): the removed half hides nothing, a cap does. */
  behindSurfaceAt(clientX: number, clientY: number): (world: THREE.Vector3) => boolean {
    if (!this.model) return () => false;
    const rect = this.canvas.getBoundingClientRect();
    return this.picker.occluderAt(clientX, clientY, rect, this.rig.active, this.model, this.pickClip());
  }

  /** Every plane under the cursor, nearest first, with its ray distance: the
   *  construction planes drawn, and with `origin` the XY, XZ and YZ planes too
   *  (whether or not they are shown; the caller knows). pickDatumAt then
   *  pickPlane would rank any construction plane over an origin plane in front
   *  of it, and a caller cannot skip one plane (its own sketch's) to reach the
   *  next. */
  planeHitsAt(clientX: number, clientY: number, origin: boolean): { id: string; datum: boolean; distance: number }[] {
    const bases = origin ? (["XY", "XZ", "YZ"] as Plane3[]).map((k) => this.scene.planes[k]) : [];
    if (!this.datumQuads.length && !bases.length) return [];
    return this.rayFrom(clientX, clientY)
      .intersectObjects([...this.datumQuads, ...bases], false)
      .map((h) => {
        const datum = h.object.userData.datumId as string | undefined;
        return { id: datum ?? (h.object.userData.plane as string), datum: datum !== undefined, distance: h.distance };
      });
  }

  /** A construction plane the viewport draws, by feature id: its origin and
   *  normal as last set (setDatumPlanes). Null for an id it does not draw. */
  datumPlaneOf(id: string): DatumPlaneQuad | null {
    return this.datumPlaneDefs.find((d) => d.id === id) ?? null;
  }

  // --- Measure (Inspect): pick a face/edge and read its size ----------------

  /** Pick the face or edge under the cursor (face-vs-edge gated like selection). */
  pickEntity(clientX: number, clientY: number): Hit | null {
    if (!this.model) return null;
    const rect = this.canvas.getBoundingClientRect();
    return this.picker.pick(clientX, clientY, rect, this.rig.active, this.model, this.pickClip());
  }

  /** World-space area (mm²) of a B-rep face = Σ its triangle areas. */
  faceArea(faceId: number): number {
    const body = this.model && bodyOfFace(this.model, faceId);
    const tris = body?.faceTriangles.get(faceId);
    if (!body || !tris) return 0;
    const pos = body.mesh.geometry.getAttribute("position");
    const index = body.mesh.geometry.getIndex()!;
    const mw = body.mesh.matrixWorld;
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    let area = 0;
    for (const t of tris) {
      a.fromBufferAttribute(pos, index.getX(t * 3)).applyMatrix4(mw);
      b.fromBufferAttribute(pos, index.getX(t * 3 + 1)).applyMatrix4(mw);
      c.fromBufferAttribute(pos, index.getX(t * 3 + 2)).applyMatrix4(mw);
      area += b.clone().sub(a).cross(c.clone().sub(a)).length() / 2;
    }
    return area;
  }

  /** Face readout: area + world centroid + outward normal. */
  measureFace(faceId: number): { area: number; centroid: THREE.Vector3; normal: THREE.Vector3 } {
    return {
      area: this.faceArea(faceId),
      centroid: this.faceCentroidWorld(faceId),
      normal: this.faceNormalWorld(faceId),
    };
  }

  /** All world-space triangles of a B-rep face — the Measure tool's raw
   *  material for true shortest-distance computation. */
  faceTriangles(faceId: number): THREE.Triangle[] {
    const out: THREE.Triangle[] = [];
    const body = this.model && bodyOfFace(this.model, faceId);
    const tris = body?.faceTriangles.get(faceId);
    if (!body || !tris) return out;
    const pos = body.mesh.geometry.getAttribute("position");
    const index = body.mesh.geometry.getIndex()!;
    const mw = body.mesh.matrixWorld;
    for (const t of tris) {
      const tri = new THREE.Triangle(
        new THREE.Vector3().fromBufferAttribute(pos, index.getX(t * 3)).applyMatrix4(mw),
        new THREE.Vector3().fromBufferAttribute(pos, index.getX(t * 3 + 1)).applyMatrix4(mw),
        new THREE.Vector3().fromBufferAttribute(pos, index.getX(t * 3 + 2)).applyMatrix4(mw),
      );
      out.push(tri);
    }
    return out;
  }

  /** Hover-highlight whatever a pick returned (Measure aiming feedback). */
  hoverEntity(hit: import("./picking").Hit | null) {
    this.highlighter?.setHover(hit);
    this.requestRender();
  }

  /** Transient marker line between the two closest points of a measure pair
   *  (pass null to clear). Drawn on top so it reads through the model. */
  setMeasureMarker(a: THREE.Vector3 | null, b?: THREE.Vector3) {
    if (this.measureLine) {
      this.scene.scene.remove(this.measureLine);
      this.measureLine.geometry.dispose();
      (this.measureLine.material as THREE.Material).dispose();
      this.measureLine = null;
    }
    if (!a || !b) { this.requestRender(); return; }
    const geo = new THREE.BufferGeometry().setFromPoints([a, b]);
    const mat = new THREE.LineBasicMaterial({
      color: 0xffc24a,
      depthTest: false,
      transparent: true,
      opacity: 0.95,
    });
    this.measureLine = new THREE.Line(geo, mat);
    this.measureLine.renderOrder = 999;
    this.scene.scene.add(this.measureLine);
    this.requestRender();
  }
  private measureLine: THREE.Line | null = null;

  /** Highlight exactly these faces + edges (used by the Measure tool). */
  measureHighlight(
    faceIds: number[],
    lines: EdgeRef[],
  ) {
    this.highlighter?.clearSelection();
    for (const f of faceIds) this.highlighter?.toggleSelectFace(f);
    for (const l of lines) this.highlighter?.toggleSelectEdge(l);
    this.requestRender();
  }

  /** Smart select (Plasticity-style): select every face coplanar with the given
   *  one. Switches to face mode, clears the current selection, selects the set,
   *  fires onSelectionChange. Returns the count selected. */
  selectCoplanarFaces(faceId: number): number {
    if (!this.model || !this.highlighter) return 0;
    this.setSelectionMode("faces");
    const n0 = this.faceNormalWorld(faceId);
    const c0 = this.faceCentroidWorld(faceId);
    const d0 = n0.dot(c0); // plane offset along the normal
    const diag = this.model.box.getSize(new THREE.Vector3()).length() || 1;
    const tol = 1e-3 * diag + 1e-4;
    this.highlighter.clearSelection();
    let count = 0;
    for (const body of this.model.bodies) {
      for (const fid of body.faceTriangles.keys()) {
        const n = this.faceNormalWorld(fid);
        if (n.dot(n0) < 0.999) continue; // parallel + same facing
        if (Math.abs(n.dot(this.faceCentroidWorld(fid)) - d0) > tol) continue; // same plane
        this.highlighter.toggleSelectFace(fid);
        count++;
      }
    }
    this.onSelectionChange?.();
    this.requestRender();
    return count;
  }

  /** Section/clip: clip the model (faces + edges) by a plane, or clear with null.
   *  The cut survives rebuilds (setModel re-applies it, see below), and the
   *  caps that make it look solid follow it on their own (syncSectionCaps). */
  setClipPlane(plane: THREE.Plane | null) {
    // Remembered, because the clip is written onto the CURRENT materials and a
    // rebuild makes new ones (render.ts and edgeLines.ts both start a fresh
    // material at clippingPlanes = null). Before this, a section cut vanished
    // the moment anything rebuilt the model — which is why the tool's own
    // header called it "a view state that clears on the next rebuild" and why
    // you could not sketch inside one: committing the sketch threw the cut
    // away. setModel re-applies it (field report #17).
    this.clipPlane = plane;
    this.applyClipPlane();
  }

  /** The section plane currently cutting the model, if any. */
  private clipPlane: THREE.Plane | null = null;

  /** True while a section cut is showing — a persistent VIEW state, distinct
   *  from the section tool's interactive gizmo being up. */
  get clipped(): boolean {
    return !!this.clipPlane;
  }

  private applyClipPlane() {
    const plane = this.clipPlane;
    this.scene.renderer.localClippingEnabled = !!plane;
    const planes = plane ? [plane] : null;
    if (this.model) {
      for (const b of this.model.bodies) (b.mesh.material as THREE.Material).clippingPlanes = planes;
      for (const d of edgeObjects(this.model)) d.material.clippingPlanes = planes;
    }
    this.requestRender();
  }

  /** Bring the section caps up to date for the frame about to be drawn. Runs
   *  before EVERY render rather than when the cut changes, because the section
   *  tool moves the plane in place and nothing tells the viewport: the same
   *  reason updatePlane has to ask for a frame at all. It is a box test per
   *  body, and nothing at all when there is no cut.
   *
   *  Without a stencil buffer (a driver that refused it) there are no caps and
   *  the cut stays hollow, as it always was. */
  private syncSectionCaps() {
    const plane = this.scene.stencil ? this.clipPlane : null;
    this.caps.sync(plane, this.model?.bodies ?? [], (i) => this.capColor(i), BASE_COLOR.getHex());
  }

  /** The model group's drawn boxes, re-measured only when the scene changed
   *  (see syncDepthRange): bodies do not move between rebuilds, and a large
   *  assembly is thousands of matrices to apply on every orbit frame. */
  private modelBoxes: THREE.Box3[] = [];
  private modelGroupKids = -1;

  /** Aim the perspective camera's near and far planes at what is drawn, for the
   *  frame about to be drawn: depthRange.ts says why. `sceneChanged` is false on
   *  a frame only the camera moved for. */
  private syncDepthRange(sceneChanged: boolean) {
    const cam = this.rig.active;
    if (!(cam instanceof THREE.PerspectiveCamera)) return; // ortho keeps its fixed slab
    const { scene, modelGroup } = this.scene;
    // render() would do this a moment later, but an object placed since the last
    // frame still has the matrix of wherever it was before, and it is THAT one
    // whose near edge must not be clipped
    scene.updateMatrixWorld();
    if (sceneChanged || modelGroup.children.length !== this.modelGroupKids) {
      this.modelBoxes = drawnBoxes(modelGroup);
      this.modelGroupKids = modelGroup.children.length;
    }
    const span = emptySpan();
    for (const box of this.modelBoxes) addBoxSpan(box, cam.position, span);
    addSceneSpan(scene, cam.position, span, modelGroup);
    const { near, far } = perspDepthRange(span, cam.fov, cam.aspect);
    if (near === cam.near && far === cam.far) return;
    cam.near = near;
    cam.far = far;
    cam.updateProjectionMatrix();
  }

  /** Body i's own colour as the viewport shows it, which its cap darkens: the
   *  Component hue under Component analysis, else its assigned colour, else the
   *  neutral shade. Overhang analysis colours faces, not bodies, so a cut body
   *  there keeps its assigned colour. */
  private capColor(i: number): THREE.ColorRepresentation {
    if (this.analysis === "component") return componentHue(i).getHex();
    const id = this.model?.bodies[i]?.id;
    return (id && this.bodyPaint[id]) || BASE_COLOR.getHex();
  }

  /** The section cut as a pick has to see it, or null when there is none: the
   *  removed half is not drawn, and a cap hides what is behind it (see
   *  throughCut). Every pick of the model goes through this, so what the
   *  cursor lands on is what the screen shows under it. */
  private pickClip(): PickClip | null {
    const plane = this.clipPlane;
    if (!plane) return null;
    return { plane, capAt: (ray) => this.caps.capAt(ray)?.distance ?? null };
  }

  /** The model under the cursor, nearest first, as the screen shows it (a
   *  section cut hides some of it, see pickClip). `stop` is the distance to a
   *  cap that stops the ray, Infinity where none does. */
  private modelHitsAt(
    clientX: number,
    clientY: number,
  ): { hits: THREE.Intersection[]; stop: number; ray: THREE.Ray } {
    const rc = this.rayFrom(clientX, clientY);
    const raw = this.model ? rc.intersectObjects(visibleBodyMeshes(this.model), false) : [];
    return { ...throughCut(raw, rc.ray, this.pickClip()), ray: rc.ray };
  }

  /** The model's world bounding box (for placing the section plane), or null. */
  modelBox(): THREE.Box3 | null {
    return this.model?.box ?? null;
  }

  /** Mass/geometry properties of the given bodies (or the whole model if null),
   *  computed from the tessellation: volume + center of mass (divergence theorem
   *  over the triangles), surface area, and bounding box. */
  bodyProperties(
    ids: string[] | null,
  ): { volume: number; area: number; com: THREE.Vector3; bbox: THREE.Box3; names: string[] } | null {
    if (!this.model) return null;
    const all = this.model.bodies;
    const bodies = ids && ids.length ? all.filter((b) => ids.includes(b.id)) : all;
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const bbox = new THREE.Box3().makeEmpty();
    const com = new THREE.Vector3();
    let area = 0;
    let vol = 0;
    for (const body of bodies) {
      const pos = body.mesh.geometry.getAttribute("position");
      const index = body.mesh.geometry.getIndex()!;
      const mw = body.mesh.matrixWorld;
      for (let t = 0; t < body.faceIds.length; t++) {
        a.fromBufferAttribute(pos, index.getX(t * 3)).applyMatrix4(mw);
        b.fromBufferAttribute(pos, index.getX(t * 3 + 1)).applyMatrix4(mw);
        c.fromBufferAttribute(pos, index.getX(t * 3 + 2)).applyMatrix4(mw);
        bbox.expandByPoint(a);
        bbox.expandByPoint(b);
        bbox.expandByPoint(c);
        area += b.clone().sub(a).cross(c.clone().sub(a)).length() * 0.5;
        const v = a.dot(b.clone().cross(c)) / 6; // signed tet (origin,a,b,c) volume
        vol += v;
        com.addScaledVector(a.clone().add(b).add(c), v / 4); // tet centroid · weight
      }
    }
    if (Math.abs(vol) > 1e-9) com.divideScalar(vol);
    return {
      volume: Math.abs(vol),
      area,
      com,
      bbox,
      names: bodies.map((x) => x.name),
    };
  }

  /** Face pick for the Press/Pull tool: raycast the solid and return a face
   *  selector (nearest-to-the-clicked-point, so it survives topology renumbering),
   *  the world-space surface normal at the hit, and the hit point itself (used as
   *  the drag anchor so the arrow pops out where you clicked). */
  pickFaceForPressPull(
    clientX: number,
    clientY: number,
  ): { selector: Selector; faceId: number; normal: THREE.Vector3; anchor: THREE.Vector3; bodyId: string | null } | null {
    if (!this.model) return null;
    const hit = this.modelHitsAt(clientX, clientY).hits[0];
    if (!hit || !hit.face || isScanHit(hit)) return null;
    const mesh = hit.object as THREE.Mesh;
    const pos = mesh.geometry.getAttribute("position");
    const a = new THREE.Vector3().fromBufferAttribute(pos, hit.face.a);
    const b = new THREE.Vector3().fromBufferAttribute(pos, hit.face.b);
    const c = new THREE.Vector3().fromBufferAttribute(pos, hit.face.c);
    const normal = b.sub(a).cross(c.sub(a)).normalize().transformDirection(mesh.matrixWorld).normalize();
    const anchor = hit.point.clone();
    const faceId = faceIdOfHit(hit);
    return {
      selector: { kind: "face", by: "nearest", point: [anchor.x, anchor.y, anchor.z] },
      faceId,
      normal,
      anchor,
      bodyId: this.faceIdToBodyId(faceId),
    };
  }

  /** Hover-highlight a specific edge line (or clear with null). */
  hoverEdge(line: EdgeRef | null) {
    this.highlighter?.setHover(line && { kind: "edge", edge: line });
    this.requestRender();
  }

  /** Light up ALL model edges as "selectable" while the fillet/chamfer edge
   *  tool is active, so they're easy to see and target (MCAD-style): bright
   *  color + thicker lines. */
  emphasizeEdges(on: boolean) {
    this.highlighter?.setEdgeBase(on ? EDGE_PICKABLE : EDGE_IDLE);
    if (this.model) {
      for (const d of edgeObjects(this.model)) d.material.linewidth = on ? 2.8 : 1.6;
    }
    this.requestRender();
  }

  /** Raycast the solid and hover-highlight the face under the cursor; returns
   *  the faceId (for plane/offset face selection feedback). */
  hoverFaceAt(clientX: number, clientY: number): number | null {
    this.requestRender();
    const hit = this.model ? this.modelHitsAt(clientX, clientY).hits[0] : undefined;
    const faceId = !hit || isScanHit(hit) ? null : faceIdOfHit(hit);
    this.highlighter?.setHover(faceId === null ? null : { kind: "face", faceId });
    return faceId;
  }

  /** The corner of the imported-scan triangle under the cursor that is nearest
   *  on screen, when it is within `pixelTol`; null otherwise, and null when the
   *  first thing under the cursor is not a scan (a solid in front hides it).
   *
   *  Only the hit triangle's three corners are considered: the BVH raycast is
   *  already the expensive part, and on a dense scan the nearest vertex is
   *  almost always one of them. World space, through the mesh's own matrix, so
   *  a scan mid-Move-preview snaps where it is drawn. */
  scanVertexAt(clientX: number, clientY: number, pixelTol = 10): THREE.Vector3 | null {
    if (!this.model) return null;
    const hit = this.rayFrom(clientX, clientY).intersectObjects(visibleBodyMeshes(this.model), false)[0];
    if (!hit || !hit.face || !isScanHit(hit)) return null;
    const mesh = hit.object as THREE.Mesh;
    const pos = mesh.geometry.getAttribute("position");
    let best: THREE.Vector3 | null = null;
    let bestD = pixelTol;
    for (const i of [hit.face.a, hit.face.b, hit.face.c]) {
      const w = new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
      const s = this.projectToScreen(w);
      const d = Math.hypot(s.x - clientX, s.y - clientY);
      if (d <= bestD) {
        best = w;
        bestD = d;
      }
    }
    return best;
  }

  /** A point ON an imported scan under the cursor, for Measure: the nearest
   *  triangle corner when one is within `pixelTol` (an exact vertex of the
   *  scan), else the surface point the ray hit. Null when the first thing
   *  under the cursor is not a scan. */
  scanPointAt(clientX: number, clientY: number, pixelTol = 10): THREE.Vector3 | null {
    const v = this.scanVertexAt(clientX, clientY, pixelTol);
    if (v) return v;
    if (!this.model) return null;
    const hit = this.rayFrom(clientX, clientY).intersectObjects(visibleBodyMeshes(this.model), false)[0];
    return hit && isScanHit(hit) ? hit.point.clone() : null;
  }

  /** Clear any hover highlight (used when leaving an interactive pick mode). */
  clearHover() {
    this.highlighter?.clearHover();
    this.requestRender();
  }

  /** A representative point ON a B-rep face (world space).
   *
   *  The plain average of the face's vertices is NOT on the face: for a full
   *  cylinder it lands on the AXIS. That was a real, deterministic bug — a
   *  by:"nearest" selector built from it resolved to whichever concentric face
   *  was nearest the axis, so selecting a ring's OUTER wall (r=30) textured the
   *  INNER wall (r=25). Measured: the point sent was (0.54, 0, 8.5).
   *
   *  So: take the vertex mean as a seed, then snap to the nearest TRIANGLE
   *  centroid, which is on the surface by construction and still near the middle
   *  of the face. No more tessellation-dependent than the mean it replaces.
   *
   *  This is also the drag anchor for press/pull and Offset Face, whose arrow
   *  used to sprout from the axis of a cylindrical face rather than from it. */
  private faceCentroidWorld(faceId: number): THREE.Vector3 {
    const acc = new THREE.Vector3();
    const body = this.model && bodyOfFace(this.model, faceId);
    const tris = body?.faceTriangles.get(faceId);
    if (!body || !tris) return acc;
    const pos = body.mesh.geometry.getAttribute("position");
    const index = body.mesh.geometry.getIndex()!;
    const tmp = new THREE.Vector3();
    const seen = new Set<number>();
    for (const t of tris) {
      for (let k = 0; k < 3; k++) {
        const vi = index.getX(t * 3 + k);
        if (seen.has(vi)) continue;
        seen.add(vi);
        acc.add(tmp.fromBufferAttribute(pos, vi));
      }
    }
    if (seen.size) acc.divideScalar(seen.size);

    // snap the seed onto the surface: the nearest triangle's centroid
    const cent = new THREE.Vector3();
    const best = new THREE.Vector3();
    let bestD = Infinity;
    for (const t of tris) {
      cent.set(0, 0, 0);
      for (let k = 0; k < 3; k++) cent.add(tmp.fromBufferAttribute(pos, index.getX(t * 3 + k)));
      cent.divideScalar(3);
      const d = cent.distanceToSquared(acc);
      if (d < bestD) { bestD = d; best.copy(cent); }
    }
    if (bestD < Infinity) acc.copy(best);
    return acc.applyMatrix4(body.mesh.matrixWorld);
  }

  /** Area-weighted average normal of a B-rep face (world space) — averaging its
   *  triangles' normals. For a planar face this is the exact normal; for a curved
   *  face it's a representative outward direction. */
  private faceNormalWorld(faceId: number): THREE.Vector3 {
    const acc = new THREE.Vector3();
    const body = this.model && bodyOfFace(this.model, faceId);
    const tris = body?.faceTriangles.get(faceId);
    if (!body || !tris) { acc.set(0, 0, 1); return acc; }
    const pos = body.mesh.geometry.getAttribute("position");
    const index = body.mesh.geometry.getIndex()!;
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const n = new THREE.Vector3();
    for (const t of tris) {
      a.fromBufferAttribute(pos, index.getX(t * 3));
      b.fromBufferAttribute(pos, index.getX(t * 3 + 1));
      c.fromBufferAttribute(pos, index.getX(t * 3 + 2));
      n.copy(b.sub(a).cross(c.sub(a))); // length = 2× triangle area → area-weighted
      acc.add(n);
    }
    if (acc.lengthSq() < 1e-12) acc.set(0, 0, 1);
    return acc.normalize().transformDirection(body.mesh.matrixWorld).normalize();
  }

  /** a reusable Raycaster aimed at the given client coords (no allocation);
   *  it hit-tests where things are now, not where the last frame drew them */
  private sharedRaycaster = new PickRaycaster();
  private ndc = new THREE.Vector2();
  rayFrom(clientX: number, clientY: number): THREE.Raycaster {
    const rect = this.canvas.getBoundingClientRect();
    this.ndc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.sharedRaycaster.setFromCamera(this.ndc, this.rig.active);
    return this.sharedRaycaster;
  }

  cycleProjection(): ProjectionMode {
    // A sketch forces ortho over the user's own mode and puts that back on the
    // way out, so in a sketch the button steps the user's mode: the one its
    // label shows, and the one the sketch must leave behind.
    const mode = this.sketchOrtho ? this.sketchPrevMode : this.rig.projectionMode();
    const next: ProjectionMode =
      mode === "persp" ? "ortho" : mode === "ortho" ? "auto" : "persp";
    if (this.sketchOrtho) this.sketchPrevMode = next;
    // Auto means flat when straight-on, and a sketch is, on any plane: the rig's
    // own Auto only knows the world axes and would tip a slanted one into persp.
    this.rig.setProjectionMode(this.sketchOrtho && next === "auto" ? "ortho" : next);
    this.requestRender();
    return next;
  }

  setStandardView(v: StandardView) {
    // toolbar buttons + SpaceMouse route here; honor a redefined side so "Top"
    // means whatever the user mapped, not the world default.
    const side = v as ViewCubeSide;
    this.requestRender();
    if (this.applyOverride(side)) return;
    this.rig.setStandardView(v);
  }

  // ---- ViewCube side application + redefinition ----------------------------

  /** The ViewCube's right-click menu is open, or it waits for a face to
   *  redefine a side: the next Esc is the cube's. Neither listener stops the
   *  key, so main.ts asks this before an Esc takes a kept section cut away. */
  get cubeOwnsEscape(): boolean {
    return this.setOverrideSide !== null || this.cube.menuOpen;
  }

  /** Apply a cube side: a user override if one exists, else the default view. */
  private applyCubeSide(side: ViewCubeSide) {
    this.requestRender();
    if (this.applyOverride(side)) return;
    this.rig.setStandardView(FACE_VIEWS[side].view);
  }

  /** If `side` has an override, orient that stored face toward the camera and
   *  return true; otherwise return false. */
  private applyOverride(side: ViewCubeSide): boolean {
    const ov = this.store?.viewOverrides?.[side];
    if (!ov) return false;
    const normal = new THREE.Vector3(...ov.normal);
    const up = new THREE.Vector3(...ov.up);
    this.rig.setViewDir(normal, up);
    return true;
  }

  /** Enter "pick a model face to redefine this cube side" mode. */
  private beginSetOverride(side: ViewCubeSide) {
    this.setOverrideSide = side;
    setPrompt(t("viewport.cube.pickFace", { side: FACE_VIEWS[side].label }));
    // one listener, added once however often the mode is entered, and gone with
    // it: left behind after a capture it would clear the prompt of whatever
    // tool the next Escape was meant for
    window.addEventListener("keydown", this.onOverrideKey);
  }

  private onOverrideKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") this.cancelSetOverride();
  };

  private cancelSetOverride() {
    window.removeEventListener("keydown", this.onOverrideKey);
    this.setOverrideSide = null;
    this.clearHover();
    setPrompt(null);
  }

  /** Capture the clicked model face's plane as the active side's override. */
  private captureOverrideFace(e: PointerEvent) {
    const side = this.setOverrideSide!;
    const plane = this.pickFacePlane(e.clientX, e.clientY);
    if (!plane) {
      setPrompt(t("viewport.cube.noFace"));
      return;
    }
    // store the face normal (faces the camera when this side is applied) and an
    // up derived from the face's in-plane x axis (xdir × normal = in-plane up).
    const normal = new THREE.Vector3(...plane.normal).normalize();
    const xdir = new THREE.Vector3(...plane.xdir).normalize();
    const up = new THREE.Vector3().crossVectors(normal, xdir).normalize();
    if (up.lengthSq() < 1e-6) up.set(0, 0, 1);
    this.store?.setViewOverride(side, {
      normal: [normal.x, normal.y, normal.z],
      up: [up.x, up.y, up.z],
    });
    this.cube.refreshOverrideMarks();
    this.cancelSetOverride();
    // immediately snap to the newly-defined side so the user sees the result
    this.applyCubeSide(side);
  }

  clearSelection() {
    this.highlighter?.clearSelection();
    this.onSelectionChange?.();
    this.requestRender();
  }

  /** Select exactly the given B-rep face (clears any prior selection). Used by the
   *  right-click "Delete Face" menu so the face-delete path has a definite target. */
  selectOnlyFace(faceId: number) {
    this.highlighter?.clearSelection();
    this.highlighter?.toggleSelectFace(faceId);
    this.onSelectionChange?.();
    this.requestRender();
  }

  /** Select exactly the given edge line (clears any prior selection). Used by the
   *  right-click Fillet/Chamfer menu — the edge tools consume the pre-selection. */
  selectOnlyEdge(line: EdgeRef) {
    this.highlighter?.clearSelection();
    this.highlighter?.toggleSelectEdge(line);
    this.onSelectionChange?.();
    this.requestRender();
  }

  // --- accessors + helpers for the sketch system ---
  get camera(): THREE.Camera {
    return this.rig.active;
  }
  get domElement(): HTMLCanvasElement {
    return this.canvas;
  }
  addToScene(obj: THREE.Object3D) {
    this.scene.scene.add(obj);
    this.requestRender();
  }
  removeFromScene(obj: THREE.Object3D) {
    this.scene.scene.remove(obj);
    this.requestRender();
  }

  // --- Import preview (mesh first, then swap): the bare triangles of a file
  // being imported, drawn the moment the sidecar has read them, while its
  // surfaces are still being recognised. Read-only and outside the model: it is
  // never picked, measured or exported, and store.importPreview takes it down
  // once the import's own body is built. Framed only when there is no model to
  // keep the camera on, so it never yanks the view away from the user's work.
  private importPreviewMesh: THREE.Mesh | null = null;
  showImportPreview(positions: Float32Array, indices: Uint32Array) {
    this.clearImportPreview();
    if (positions.length < 9 || indices.length < 3) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    const mat = new THREE.MeshStandardMaterial({
      color: C.IMPORT_PREVIEW,
      roughness: 0.85,
      metalness: 0,
      transparent: true,
      opacity: 0.75,
      side: THREE.DoubleSide,
    });
    this.importPreviewMesh = new THREE.Mesh(geo, mat);
    this.importPreviewMesh.renderOrder = 997;
    this.importPreviewMesh.raycast = () => {}; // never picked
    this.addToScene(this.importPreviewMesh);
    const empty = !this.model || this.model.bodies.length === 0;
    if (empty && geo.boundingBox && !geo.boundingBox.isEmpty() && !this.cameraDriven) {
      this.rig.fit(geo.boundingBox.clone(), true);
    }
    this.requestRender();
  }
  clearImportPreview() {
    if (!this.importPreviewMesh) return;
    this.removeFromScene(this.importPreviewMesh);
    this.importPreviewMesh.geometry.dispose();
    (this.importPreviewMesh.material as THREE.Material).dispose();
    this.importPreviewMesh = null;
    this.requestRender();
  }

  // --- Press/Pull ghost: an instant frontend-only preview of the extrude so the
  // drag feels immediate (the real OCCT result needs a full rebuild and only lands
  // on commit). For each selected face we offset its triangles by distance·normal
  // (the cap) and raise walls from the face's boundary edges → a translucent prism.
  private ppGhost: THREE.Mesh | null = null;
  setPressPullGhost(faceIds: number[], distance: number) {
    this.clearPressPullGhost();
    if (!this.model || faceIds.length === 0 || Math.abs(distance) < 1e-4) return;
    const out: number[] = [];
    const push = (v: THREE.Vector3) => out.push(v.x, v.y, v.z);
    for (const faceId of faceIds) {
      // per-body model: resolve the face's owning body and read its own buffers
      // (vertex indices below are body-local, consistent with wv()'s source).
      const body = bodyOfFace(this.model, faceId);
      const triIdx = body?.faceTriangles.get(faceId);
      if (!body || !triIdx || triIdx.length === 0) continue;
      const pos = body.mesh.geometry.getAttribute("position");
      const index = body.mesh.geometry.getIndex()!;
      const mw = body.mesh.matrixWorld;
      const wv = (vi: number) => new THREE.Vector3().fromBufferAttribute(pos, vi).applyMatrix4(mw);
      const off = this.faceNormalWorld(faceId).multiplyScalar(distance);
      const tris: [number, number, number][] = triIdx.map(
        (t) => [index.getX(t * 3), index.getX(t * 3 + 1), index.getX(t * 3 + 2)] as [number, number, number],
      );
      // cap (the face moved by `off`)
      for (const [i0, i1, i2] of tris) {
        push(wv(i0).add(off)); push(wv(i1).add(off)); push(wv(i2).add(off));
      }
      // boundary walls: an edge interior to the face appears in two triangles
      // (toggled out); a boundary edge appears once (kept).
      const edges = new Map<string, [number, number]>();
      const bump = (a: number, b: number) => {
        const key = a < b ? `${a}_${b}` : `${b}_${a}`;
        if (edges.has(key)) edges.delete(key);
        else edges.set(key, [a, b]);
      };
      for (const [i0, i1, i2] of tris) { bump(i0, i1); bump(i1, i2); bump(i2, i0); }
      for (const [a, b] of edges.values()) {
        const A = wv(a), B = wv(b);
        const Ao = A.clone().add(off), Bo = B.clone().add(off);
        push(A); push(B); push(Bo);
        push(A); push(Bo); push(Ao);
      }
    }
    if (!out.length) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(out, 3));
    const mat = new THREE.MeshBasicMaterial({
      color: distance >= 0 ? C.HANDLE_IDLE : C.HANDLE_CUT, // amber = add, red = cut
      transparent: true,
      opacity: 0.4,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.ppGhost = new THREE.Mesh(geo, mat);
    this.ppGhost.renderOrder = 998;
    this.addToScene(this.ppGhost);
    this.requestRender();
  }
  clearPressPullGhost() {
    if (!this.ppGhost) return;
    this.removeFromScene(this.ppGhost);
    this.ppGhost.geometry.dispose();
    (this.ppGhost.material as THREE.Material).dispose();
    this.ppGhost = null;
    this.requestRender();
  }

  // --- Move ghost: move the selected bodies' mesh + edges live during a drag or
  // while a value is typed, with NO sidecar rebuild (a rigid move needs no geometry
  // recompute) — so dragging is snappy. The real `move` feature is committed on
  // release. With per-body meshes this is a pure object transform (a position and a
  // rotation): zero vertex writes, zero GPU uploads. Raycasts (bodyIdAt,
  // pointInSolid parity) follow matrixWorld, refreshed eagerly on every change so
  // picking never lags the visual. On commit (restore=false) the transform stays
  // until the rebuilt body arrives; the moved body's etag changes, so setModel
  // replaces its mesh (identity) — and resetBodyAppearance() clears any lingering
  // transform on the reuse path as a belt-and-braces guard.
  private moveGhost: {
    bodies: BodyMesh[];
    edges: BodyEdges[];
  } | null = null;
  beginBodyMoveGhost(bodyIds: string[]) {
    this.endBodyMoveGhost(true);
    if (!this.model) return;
    const sel = new Set(bodyIds);
    const bodies = this.model.bodies.filter((b) => sel.has(b.id));
    if (!bodies.length) return;
    const edges = bodies.map((b) => b.edges);
    this.moveGhost = { bodies, edges };
  }
  /** Place the ghost by the move's whole rigid transform (moveTool's
   *  moveMatrix: the translation and the rotation about its pivot). The meshes
   *  sit at identity, their vertices already in world space, so the matrix IS
   *  the object transform. */
  setBodyMoveTransform(m: THREE.Matrix4) {
    if (!this.moveGhost || !this.model) return;
    for (const b of this.moveGhost.bodies) {
      b.mesh.position.setFromMatrixPosition(m);
      b.mesh.quaternion.setFromRotationMatrix(m);
      b.mesh.updateMatrixWorld();
    }
    for (const e of this.moveGhost.edges) {
      e.object.position.setFromMatrixPosition(m);
      e.object.quaternion.setFromRotationMatrix(m);
    }
    this.requestRender();
  }
  endBodyMoveGhost(restore: boolean) {
    if (!this.moveGhost || !this.model) {
      this.moveGhost = null;
      return;
    }
    if (restore) {
      for (const b of this.moveGhost.bodies) {
        b.mesh.position.set(0, 0, 0);
        b.mesh.quaternion.identity();
        b.mesh.updateMatrixWorld();
      }
      for (const e of this.moveGhost.edges) {
        e.object.position.set(0, 0, 0);
        e.object.quaternion.identity();
      }
      this.requestRender();
    }
    this.moveGhost = null;
  }

  private projScratch = new THREE.Vector3();
  /** the shared core: a world point in pixels measured from the canvas's own
   *  top-left corner. Both public projections go through it so they can never
   *  drift apart. */
  private projectInRect(world: THREE.Vector3, rect: { width: number; height: number }): { x: number; y: number } {
    return ndcToRect(this.projScratch.copy(world).project(this.rig.active), rect);
  }

  /** project a world point to screen pixels (client coords) */
  projectToScreen(world: THREE.Vector3): { x: number; y: number } {
    return this.screenProjector()(world);
  }

  /** projectToScreen for many points: the canvas rect is read once, not once
   *  per point. A sketch snap pass projects every snap candidate, 1,600 of
   *  them on a 400-line sketch, and the read per point was most of a hover
   *  (GH #17). Only for the event at hand: the canvas can move between two. */
  screenProjector(): (world: THREE.Vector3) => { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return (world) => {
      const p = this.projectInRect(world, rect);
      return { x: p.x + rect.left, y: p.y + rect.top };
    };
  }

  /** project a world point for an overlay mounted in #viewport-overlay: pixels
   *  LOCAL to the canvas, plus the canvas size so the caller can tell whether
   *  the point still falls on it. projectToScreen's client coords would place
   *  such a child relative to the window, i.e. offset by the panel widths. */
  projectToOverlay(world: THREE.Vector3): { x: number; y: number; width: number; height: number } {
    // Canvas-local, so only the SIZE matters, and the cached one (see viewSize)
    // spares every badge and glyph a forced layout on every frame.
    const size = this.viewSize;
    const p = this.projectInRect(world, size);
    return { x: p.x, y: p.y, width: size.width, height: size.height };
  }

  /** unproject screen (client) coords onto a plane; null if no hit, and null
   *  when the plane is seen edge-on (EDGE_ON_SIN): with Front pressed in an XY
   *  sketch the two are parallel but for float noise, and the "hit" that
   *  divides by it was stored as a point 1e15 mm away. */
  screenToPlane(
    clientX: number,
    clientY: number,
    plane: THREE.Plane,
  ): THREE.Vector3 | null {
    const ray = this.rayFrom(clientX, clientY).ray;
    if (Math.abs(ray.direction.dot(plane.normal)) < EDGE_ON_SIN) return null;
    const out = new THREE.Vector3();
    return ray.intersectPlane(plane, out) ? out : null;
  }

  enterSketchView(origin: THREE.Vector3, normal: THREE.Vector3, up: THREE.Vector3) {
    this.rig.setZoomContainment(false); // zoom toward any part of the drawing (see cameras.ts)
    // Straighten to the NEAREST square orientation: the view is always squared
    // to the sketch axes, but among the four cardinal in-plane rotations pick
    // the one closest to the camera's current visual up — entering a sketch
    // keeps your bearings instead of snapping to the plane's canonical v
    // (which could be 90°/180° off and forced Q/E view-rolling to fix it).
    //
    // Refresh the world matrix first: only a render writes it, and SketchMode
    // squares up twice on entry with no frame between. The second pass reads the
    // ortho camera the first one switched to, whose matrix is still from
    // whenever ortho was last drawn, which opened sketches upside down.
    const cam = this.rig.active;
    cam.updateMatrixWorld();
    const camUp = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
    // A hair of world +Z, then +Y, so float noise never decides a tie. Ties are
    // ordinary: ISO onto a top face (+Y against -X), or Top onto a wall, which
    // the camera's up is square to (all four). Not the plane's own v: a picked
    // face's frame can lie on its side.
    camUp.add(new THREE.Vector3(0, 0.5e-3, 1e-3));
    const n = normal.clone().normalize();
    const v = up.clone().normalize();
    const u = new THREE.Vector3().crossVectors(n, v).normalize();
    let bestUp = v;
    let bestDot = -Infinity;
    for (const cand of [v, v.clone().negate(), u, u.clone().negate()]) {
      const d = cand.dot(camUp);
      if (d > bestDot) { bestDot = d; bestUp = cand; }
    }
    this.rig.lookAtPlane(origin, normal, bestUp);
    // Flat, orthographic view for 2D precision (no perspective convergence). Force
    // 'ortho' MODE (not just a camera swap) so 'auto' can't flip back to perspective
    // on an off-axis sketch plane. Capture the prior mode ONCE so re-orienting
    // (Look At) mid-sketch doesn't lose it.
    if (!this.sketchOrtho) {
      this.sketchPrevMode = this.rig.projectionMode();
      this.rig.setProjectionMode("ortho");
      this.sketchOrtho = true;
    }
    this.inSketchView = true; // hides the world ground grid; only the sketch grid shows
    this.syncGroundGrid();
    this.setModelDimmed(true);
    this.requestRender();
  }
  exitSketchView() {
    this.rig.setZoomContainment(true);
    if (this.sketchOrtho) {
      this.rig.setProjectionMode(this.sketchPrevMode); // restore projection mode
      this.sketchOrtho = false;
    }
    this.inSketchView = false;
    this.syncGroundGrid();
    this.rig.restoreUp();
    this.setModelDimmed(false);
    this.requestRender();
  }
  private sketchPrevMode: ProjectionMode = "auto";
  /** View > Ground Grid (persisted); the grid also steps aside in a sketch. */
  private groundGrid = loadGroundGrid();
  private inSketchView = false;
  private syncGroundGrid() {
    this.scene.grid.group.visible = this.groundGrid && !this.inSketchView;
  }
  get groundGridOn(): boolean {
    return this.groundGrid;
  }
  setGroundGrid(on: boolean) {
    this.groundGrid = on;
    saveGroundGrid(on);
    this.syncGroundGrid();
    this.requestRender();
  }
  private sketchOrtho = false; // currently in the sketch's forced flat (ortho) view

  setModelDimmed(on: boolean) {
    this.modelDimmed = on;
    if (!this.model) return;
    // the bodies' fade goes through their looks, so a glass body stays glass
    // after a sketch instead of coming back opaque
    this.applyBodyLooks();
    for (const d of edgeObjects(this.model)) {
      d.material.opacity = on ? 0.3 : 1;
      d.material.transparent = true;
    }
    this.requestRender();
  }

  /** world-space size of one screen pixel at a given world point (for glyphs) */
  pixelWorldSize(at: THREE.Vector3): number {
    const height = this.viewSize.height; // never a live rect read: see viewSize
    const cam = this.rig.active;
    if ((cam as THREE.OrthographicCamera).isOrthographicCamera) {
      const oc = cam as THREE.OrthographicCamera;
      return (oc.top - oc.bottom) / oc.zoom / height;
    }
    const pc = cam as THREE.PerspectiveCamera;
    const dist = pc.position.distanceTo(at);
    return (2 * Math.tan((pc.fov * Math.PI) / 180 / 2) * dist) / height;
  }

  /** A clean drag/cursor snap step (nice 1/2/5 mm) for the current zoom at a world
   *  point, so manipulator + sketch values read 5/1/0.5/0.1 mm, not 0.3425.
   *
   *  `fine` — Ctrl/Cmd held during a handle drag — drops it by two decades, which
   *  is below a pixel of travel at any sane zoom. It is the escape hatch for
   *  someone who wants 2.35 mm and kept getting 2: "the manual chamfer adjustment
   *  system using the arrow does not provide decimal feedback: you can see the
   *  chamfer increasing or decreasing, but the value in the input field is
   *  rounded to the nearest whole number" (field report f8d48678). The snap
   *  itself is deliberate and stays the default — round numbers are what you want
   *  almost every time, and zooming in already buys a finer step. */
  snapStep(at: THREE.Vector3, fine = false): number {
    const step = niceStep(this.pixelWorldSize(at) * 8); // ~8px granularity
    return fine ? step / 100 : step;
  }

  /** Note that the canvas may have changed size; the next frame re-measures it
   *  once (flushResize). Applying it on the spot, as both triggers used to,
   *  reallocated the WebGL drawing buffer (multisampled colour plus depth and
   *  stencil, at device pixels) several times per frame while a window edge was
   *  dragged. Measured in Chromium over 80 window resize steps: 175 resize()
   *  calls and about 1.2 real reallocations per step, because the window
   *  `resize` event and the ResizeObserver both fired, and the ribbon's own
   *  re-pack then changed its height in the same frame, so the canvas got an
   *  intermediate size and then the final one. Field report TA 0f5c7eb7 (an
   *  Nvidia Quadro on WebKitGTK with shared-memory buffers) froze while the
   *  window was being resized; every one of those reallocations is also a
   *  buffer WebKit has to re-create and hand to its compositor. One per frame,
   *  at the size the layout settled on, is all a frame can show anyway. */
  private requestResize() {
    this.resizePending = true;
  }

  /** Apply a resize asked for since the last frame. The render loop runs it
   *  first thing, before the camera update and the draw that depend on it. */
  private flushResize() {
    if (!this.resizePending) return;
    this.resizePending = false;
    this.resize();
  }

  private resize() {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    this.viewSize = { width: w, height: h };
    this.scene.renderer.setSize(w, h, false);
    this.rig.resize(w, h);
    // LineMaterial.resolution must be in CSS pixels: that's the space its
    // `linewidth` and the Line2 raycast threshold are measured in. (Using the
    // DPR-scaled size made fat-line edges thin AND shrank the edge-pick hit
    // radius by the device pixel ratio.)
    this.resolution.set(w, h);
    setEdgeResolution(this.model, this.resolution);
    // Sketch curves are fat lines too (GH #17) and measure their width in the
    // same CSS-pixel space. Missing this leaves them at whatever size the last
    // canvas was — or invisible on the first frame, when it is 1x1.
    setSketchLineResolution(w, h);
    // Keep the model framed while the user hasn't taken over the camera. This is
    // what corrects an off-centre first fit once the canvas size finally settles
    // (the actual cause of "the model renders in the corner and I can't aim at
    // it" under remote desktops / fractional scaling).
    if (this.model && !this.userMovedCamera && w > 10 && h > 10) {
      this.rig.fit(this.fitTarget(this.model), false);
    }
    this.requestRender();
  }

  /** Capture the model view as a PNG data URL (publish cover, etc.). The
   *  renderer runs without preserveDrawingBuffer (scene.ts), so the buffer is
   *  only valid in the same task as a render call — render synchronously right
   *  before reading. Skips the ViewCube overlay for a clean shot; the next
   *  loop frame repaints it. */
  /** Snapshot of what the viewport is drawing, for a bug report's breadcrumbs.
   *  See diagnostics/sceneStats — collected at report time, counters only. */
  sceneStats(): string[] {
    return sceneStats({
      model: this.model,
      canvas: this.canvas,
      pixelRatio: this.scene.renderer.getPixelRatio(),
      frameMs: this.fps.lastFrameMs(),
      render: this.scene.renderer.info.render,
      seam: { ms: this.seamMs, skipped: this.seamSkipped },
    });
  }

  /** File > Save Image: the bodies alone, shaded, at the size asked for, with
   *  no grid, ViewCube, highlight or construction geometry (presentationShot.ts
   *  says exactly what is left out). Renders through the live canvas and puts
   *  everything back, then redraws the live frame in the same task, so the
   *  viewport never shows the in-between state. */
  presentationImage(opts: ShotOptions): ShotImage {
    const renderer = this.scene.renderer;
    const gl = renderer.getContext();
    const dims = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array | number[] | null;
    const maxSide = Math.min(
      MAX_SHOT_SIDE,
      Number(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)) || MAX_SHOT_SIDE,
      Number(dims?.[0]) || MAX_SHOT_SIDE,
      Number(dims?.[1]) || MAX_SHOT_SIDE,
    );
    this.syncDepthRange(true);
    this.syncSectionCaps();
    const model = this.model;
    let grabCanvas: HTMLCanvasElement | null = null;
    try {
      return renderShot(
        {
          renderer,
          scene: this.scene.scene,
          camera: this.rig.active,
          viewSize: { ...this.viewSize },
          devicePixelRatio: window.devicePixelRatio || 1,
          maxSide,
          bodies: model?.bodies ?? [],
          edges: model ? edgeObjects(model) : [],
          keep: [this.caps.root],
          setLineResolution: (w, h) => setEdgeResolution(model, new THREE.Vector2(w, h)),
          restoreLineResolution: () => setEdgeResolution(model, this.resolution),
          grab: (w, h) => {
            // Same task as the render: the drawing buffer is not preserved.
            // Drawn scaled into a 2D canvas, which is the supersample filter.
            grabCanvas ??= document.createElement("canvas");
            grabCanvas.width = w;
            grabCanvas.height = h;
            const ctx = grabCanvas.getContext("2d", { willReadFrequently: true })!;
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = "high";
            ctx.clearRect(0, 0, w, h);
            ctx.drawImage(this.canvas, 0, 0, w, h);
            return ctx.getImageData(0, 0, w, h).data;
          },
        },
        opts,
      );
    } finally {
      // the live frame, now, so the next composite shows it and not the shot
      this.syncDepthRange(true);
      this.syncSectionCaps();
      this.scene.renderer.render(this.scene.scene, this.rig.active);
      this.cube.render(this.rig.active, this.viewSize);
      this.requestRender();
    }
  }

  screenshotPNG(): string {
    this.flushResize(); // a size change the loop has not applied yet
    this.syncDepthRange(true);
    this.syncSectionCaps();
    this.scene.renderer.render(this.scene.scene, this.rig.active);
    const url = this.canvas.toDataURL("image/png");
    this.requestRender(); // repaint with the ViewCube overlay
    return url;
  }

  // Counts frames the loop ACTUALLY draws. Render-on-demand means most rAF
  // ticks draw nothing, so this is incremented at the draw, not at the tick.
  private fps = new FpsMeter();

  private scratchTarget = new THREE.Vector3();
  private loop = () => {
    // Never let a single bad frame kill the loop: if any step throws, log and
    // keep scheduling, so a transient camera/geometry glitch can't freeze the
    // whole app (the rAF used to be unreachable after a throw).
    try {
      // A size change since the last frame, applied once (requestResize). It
      // sets needsRender, so this same frame draws at the new size.
      this.flushResize();
      const dt = this.clock.getDelta();
      // The ViewCube drives the camera through camera-controls' own animated
      // setLookAt, so we just always advance the controls — no busy/adopt dance.
      // Always run this (needed for damping/transitions to progress); its
      // return says whether the camera actually moved this frame.
      const moved = this.rig.update(dt);
      // Render-on-demand: skip the (relatively expensive) grid rebuild + GPU
      // draw entirely when nothing changed — camera didn't move, no mutation
      // flagged requestRender(), and we've drained the post-mutation linger.
      if (moved || this.needsRender || this.lingerFrames > 0) {
        // keep the ground grid spacing/extent matched to the current zoom + pan
        const t = this.rig.controls.getTarget(this.scratchTarget);
        this.scene.grid.update(t.x, t.y, this.pixelWorldSize(t), this.targetGridZ);
        // ...and the SKETCH grid the same way. It lives on an arbitrary plane so
        // it cannot be the same object, but it must rescale off the same number
        // or the two disagree the moment you leave a sketch. The callback is
        // expected to be cheap when nothing changed (it is keyed, like
        // AdaptiveGrid) and must never call requestRender — this IS the frame.
        this.onZoomScale?.(this.pixelWorldSize(t), t.x, t.y, t.z);
        this.syncDepthRange(this.needsRender || this.lingerFrames > 0);
        this.syncSectionCaps();
        this.scene.renderer.render(this.scene.scene, this.rig.active);
        this.cube.render(this.rig.active, this.viewSize); // draw the ViewCube overlay in the corner
        this.fps.frame();
        this.needsRender = false;
        if (this.lingerFrames > 0) this.lingerFrames--;
      }
    } catch (e) {
      noteFrameError("render loop", e); // i18n-ignore diagnostic
    }
    // Two callbacks, in this order, for beforeNextDraw: the pre-draw work runs
    // first, the browser drains its microtasks, then the draw.
    requestAnimationFrame(() => this.runPreDraw());
    requestAnimationFrame(this.loop);
  };

  /** Drain beforeNextDraw's queue. A callback queued from inside one waits for
   *  the next frame, and one that throws does not cost the others theirs. */
  private runPreDraw() {
    const fns = this.preDraw;
    if (!fns.length) return;
    this.preDraw = [];
    for (const fn of fns) {
      try {
        fn();
      } catch (e) {
        noteFrameError("pre-draw callback", e); // i18n-ignore diagnostic
      }
    }
  }
}
