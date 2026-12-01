// Insert > Canvas, and the canvas editor: a reference image on a plane, for
// tracing (types.ts CanvasRef, document/canvas.ts for the math).
//
// A canvas is display only. Inserting, moving, calibrating or deleting one is an
// undo step (store.mutateCanvases) and never a rebuild; the only sidecar call a
// canvas ever causes is a read-only `query` after a build, and only for a canvas
// on a body face, to find where that face is now (refreshFacePlanes).
//
// The editor is a docked panel (X/Y on the plane, rotation, width/height, flips,
// opacity, show through bodies, lock, Calibrate) plus the picture itself as the
// handle: drag it to move it. Everything edits a DRAFT that is drawn live; OK
// writes it as one undo step, Cancel drops it. Lock freezes the placement (X/Y,
// rotation, size, flips, calibration, the drag); opacity, show-through and
// visibility stay adjustable on a locked canvas, since none of them moves it.

import * as THREE from "three";
import type { CanvasInsert, DocumentStore } from "../document/store";
import type { Viewport } from "../viewport/viewport";
import type { GeometryBackend } from "../geometry/client";
import type { CanvasRef, PlaneDef, PlaneSpec, Selector } from "../types";
import { SketchPlane } from "../sketch/plane";
import { CANVAS_LIFT_MM, CanvasLayer, canvasWorldCorners, type CanvasDraw } from "../viewport/canvasLayer";
import {
  DEFAULT_CANVAS_OPACITY, MAX_CANVASES, type CanvasPatch, calibrateCanvas, canvasHeight, canvasPlaneOf, imageToPlane, movedCanvas,
  nextCanvasId, pixelToPlane, planeToPixel, refacedPlane, uprightRotation,
} from "../document/canvas";
import { planeDefOf } from "../document/planeOf";
import {
  CanvasImageError, canvasImageMessage, canvasImageSentence, canvasImageStore, forgetFailedCanvasImages, loadCanvasImage,
  type DecodedImage,
} from "../io/canvasImages";
import { ToolPanel } from "../ui/toolPanel";
import { setPrompt } from "../ui/prompt";
import { toast } from "../ui/toast";
import { isImeComposing } from "../ui/focus";
import { fmtLength, niceStep } from "../ui/units";
import { t } from "../i18n";

export interface CanvasToolDeps {
  store: DocumentStore;
  viewport: Viewport;
  geometry: GeometryBackend;
  /** featureStarters.pickCanvasPlane */
  pickPlane: (onPick: (spec: PlaneSpec, face?: Selector, planeId?: string, at?: [number, number, number]) => void) => void;
  /** another tool owns the app right now */
  busy: () => boolean;
  /** say why a command did nothing (the shared "another tool is open" line) */
  refuse: () => void;
}

/** The width a new canvas gets: the model's largest dimension when there is
 *  a model, so the picture lands at a size that can be seen next to it, else
 *  100 mm. Rounded to a clean number, because the user will calibrate it
 *  anyway and a clean starting width reads as "a starting size", not as a
 *  measurement. */
export function defaultCanvasWidth(box: THREE.Box3 | null): number {
  if (!box || box.isEmpty()) return 100;
  const s = box.getSize(new THREE.Vector3());
  const big = Math.max(s.x, s.y, s.z);
  if (!(big > 1)) return 100;
  const step = niceStep(big / 4);
  return Math.max(step, Math.round(big / step) * step);
}

/** `c` without its hidden flag. */
function shown(c: CanvasRef): CanvasRef {
  const { hidden: _hidden, ...rest } = c;
  return rest;
}

const keyOf = (c: CanvasRef) => `${c.image.hash}.${c.image.ext}`;

/** The two calibration points, in image PIXELS (canvas.pixelToPlane): a field
 *  edited between the clicks and Apply moves the picture, and a point kept in
 *  plane coordinates would then sit on a different spot of it, so the scale
 *  would be about the wrong point and measure the wrong length. */
type Calib = { p1: [number, number] | null; p2: [number, number] | null };

export class CanvasTool {
  readonly layer: CanvasLayer;
  private facePlanes = new Map<string, PlaneDef>();
  /** Face canvases whose face the last build could not find: drawn at their
   *  last placement and flagged amber in the Browser, never moved silently. */
  private lostFaces = new Set<string>();
  private faceEpoch = 0;
  private lastResult: unknown = null;
  private images = new Map<string, DecodedImage>();
  private failed = new Map<string, string>();
  private loading = new Set<string>();
  private told = new Set<string>();

  /** `inserted`: the editor Insert opened on the canvas it just added. Its
   *  Cancel takes the insert back (store.withdrawCanvas), as cancelling any
   *  create tool leaves nothing behind. */
  private editing: { id: string; draft: CanvasRef; original: CanvasRef; inserted?: CanvasInsert } | null = null;
  /** An image pick is waiting for its answer. The GTK file chooser is not
   *  modal, so without this a second Insert could open a second dialog. */
  private picking = false;
  private calib: Calib | null = null;
  private drag: { from: [number, number]; start: CanvasRef; pointer: number } | null = null;
  private panel = new ToolPanel("canvas-panel", "canvas");
  /** Bumped by each insert: a newer one supersedes a pick still waiting for an
   *  image (a browser file dialog closed without a "cancel" event). */
  private insertToken = 0;

  /** Fired when something the browser tree shows changes without a document
   *  change: the editor opening or closing, an image failing to load. */
  onStateChange: (() => void) | null = null;

  private boundDown = (e: PointerEvent) => this.onDown(e);
  private boundMove = (e: PointerEvent) => this.onMove(e);
  private boundUp = (e: PointerEvent) => this.onUp(e);
  private boundKey = (e: KeyboardEvent) => this.onKey(e);

  constructor(private deps: CanvasToolDeps) {
    this.layer = new CanvasLayer(() => deps.viewport.requestRender());
    deps.viewport.addToScene(this.layer.group);
    const { store } = deps;
    store.onDocChange(() => {
      // the canvas being edited went away (undo, delete, a document replaced)
      if (this.editing && !store.canvas(this.editing.id)) this.close();
      this.sync();
    });
    store.onBuild((s) => {
      if (s.building || !s.result || s.result === this.lastResult) return;
      this.lastResult = s.result;
      void this.refreshFacePlanes();
      this.sync(); // a datum's resolved plane may have moved
    });
    store.onReplace(() => {
      // New / Open: whatever the editor or an insert was doing belonged to the
      // document that just went away. Left open, the editor's draft (cv1 of the
      // OLD document) would be patched into the new one on OK.
      this.close();
      this.insertToken++;
      // A newly opened document may have just brought missing images into the
      // store (container_open extracts them before load). Forgotten NOW, not in
      // a microtask: load() redraws right after this, and that redraw must
      // read the store afresh.
      this.facePlanes.clear();
      this.lostFaces.clear();
      this.failed.clear();
      this.told.clear();
      forgetFailedCanvasImages(this.loading);
      this.loading.clear();
      this.imageEpoch++;
      this.lastResult = null;
    });
  }

  /** True while the editor is open (part of toolBusy). */
  get active(): boolean {
    return this.editing !== null;
  }
  get editingId(): string | null {
    return this.editing?.id ?? null;
  }
  /** Why a canvas's image is not on screen, or null when it is (or still loading). */
  imageProblem(id: string): string | null {
    const c = this.deps.store.canvas(id);
    return c ? (this.failed.get(keyOf(c)) ?? null) : null;
  }

  /** Why a face canvas is not following its face, or null: the face it sat on
   *  was not found on the last build (deleted, rolled back, changed past
   *  recognition). It stays where it was last placed until the face is back. */
  faceProblem(id: string): string | null {
    return this.lostFaces.has(id) ? t("canvas.faceLost") : null;
  }

  /** The canvas as it is drawn right now: the draft while it is being edited. */
  current(id: string): CanvasRef | undefined {
    return this.editing?.id === id ? this.editing.draft : this.deps.store.canvas(id);
  }

  /** The plane canvas `id` is drawn on right now. */
  planeOf(id: string): PlaneSpec | null {
    const c = this.current(id);
    if (!c) return null;
    const { store } = this.deps;
    return canvasPlaneOf(c, store.buildState.result?.planes, store.document.features, this.facePlanes);
  }

  /** Redraw every canvas from the document (the draft in place of the one being
   *  edited), and start loading any image not loaded yet. */
  sync() {
    const { store } = this.deps;
    const draws: CanvasDraw[] = [];
    for (const saved of store.canvases) {
      const editing = this.editing?.id === saved.id;
      const c = editing ? this.editing!.draft : saved;
      const key = keyOf(c);
      this.ensureImage(c);
      draws.push({
        // a hidden canvas opened for editing is shown while it is edited
        canvas: editing && c.hidden ? shown(c) : c,
        plane: canvasPlaneOf(c, store.buildState.result?.planes, store.document.features, this.facePlanes),
        image: this.images.get(key) ?? null,
        missing: this.failed.has(key),
        editing,
      });
    }
    this.layer.set(draws);
  }

  /** Bumped on New / Open: a load started for the previous document reports
   *  nothing when it settles (its failure may be one the Open just fixed). */
  private imageEpoch = 0;

  private ensureImage(c: CanvasRef) {
    const key = keyOf(c);
    if (this.images.has(key) || this.failed.has(key) || this.loading.has(key)) return;
    this.loading.add(key);
    const epoch = this.imageEpoch;
    loadCanvasImage(c.image.hash, c.image.ext).then(
      (img) => {
        if (epoch !== this.imageEpoch) return;
        this.loading.delete(key);
        this.images.set(key, img);
        this.sync();
      },
      (e) => {
        if (epoch !== this.imageEpoch) return;
        this.loading.delete(key);
        const why = canvasImageMessage(e);
        this.failed.set(key, why);
        if (!this.told.has(key)) {
          this.told.add(key);
          toast(t("canvas.imageNotShown", { name: c.name, reason: why }), { kind: "warning" });
        }
        this.sync();
        this.onStateChange?.();
      },
    );
  }

  /** Re-find the face each face-anchored canvas sits on, after a build. The
   *  stored selector is a by:"match" fingerprint (insert hardens the pick), and
   *  the sidecar's `query` re-finds it on the model just built, the way a
   *  face-anchored sketch's face is re-found during the build itself. A face
   *  that no longer resolves leaves the canvas where it was last placed. */
  private async refreshFacePlanes() {
    const { store, geometry } = this.deps;
    const list = store.canvases.filter((c) => c.face && typeof c.plane !== "string");
    const epoch = ++this.faceEpoch;
    if (!list.length || !geometry.query) {
      // No face canvas, or an engine that cannot look faces up (the in-process
      // Rust backend): nothing to follow, and nothing known to be lost.
      if (this.facePlanes.size) {
        this.facePlanes.clear();
        this.sync();
      }
      this.setLost(new Set());
      return;
    }
    let res;
    try {
      res = await geometry.query(
        store.buildDocument(),
        list.map((c) => ({ kind: "face" as const, body: c.face!.body ?? "", sel: c.face! })),
        false,
      );
    } catch {
      return; // transport failure: keep what is drawn
    }
    if (epoch !== this.faceEpoch) return;
    const next = new Map<string, PlaneDef>();
    // Every canvas asked about counts as lost until its answer says otherwise:
    // a missing answer is no more a found face than a refusal is.
    const lost = new Set(list.map((c) => c.id));
    for (const r of res) {
      const c = list[r.index];
      const ent = r.ok && r.count === 1 ? r.entities[0] : undefined;
      const sel = ent?.sel;
      if (!c || !sel || sel.kind !== "face" || sel.by !== "match") continue;
      const p = refacedPlane(c.plane as PlaneDef, sel.fp.centroid, sel.fp.normal);
      if (!p) continue; // the face turned on edge to its old plane: no frame to keep
      next.set(c.id, p);
      lost.delete(c.id);
    }
    // A lost face keeps the canvas at its LAST placement (the last good
    // re-find this session, else the cached plane), not wherever it is now.
    for (const id of lost) {
      const prev = this.facePlanes.get(id);
      if (prev) next.set(id, prev);
    }
    this.facePlanes = next;
    this.setLost(lost);
    // Where each found face is now becomes the canvas's cached plane, so a
    // reopened file (or a face that goes missing later) draws the canvas where
    // it last was, not where it was inserted. A derived write: no undo step.
    const found = new Map([...next].filter(([id]) => !lost.has(id)));
    if (found.size) this.deps.store.setCanvasPlaneCaches(found);
    this.sync();
  }

  private setLost(lost: Set<string>) {
    const same = lost.size === this.lostFaces.size && [...lost].every((id) => this.lostFaces.has(id));
    this.lostFaces = lost;
    if (!same) this.onStateChange?.();
  }

  // --- insert ------------------------------------------------------------

  /** Insert > Canvas: pick a plane, then an image. */
  insert() {
    const { busy, refuse, pickPlane } = this.deps;
    if (this.picking) {
      setPrompt(t("canvas.pickPending"));
      return;
    }
    if (busy()) {
      refuse();
      return;
    }
    if (this.deps.store.canvases.length >= MAX_CANVASES) {
      toast(t("canvas.tooMany", { max: MAX_CANVASES }), { kind: "warning" });
      return;
    }
    pickPlane((spec, face, planeId, at) => void this.placeOn(spec, face, planeId, at));
  }

  private async placeOn(spec: PlaneSpec, face: Selector | undefined, planeId: string | undefined, at?: [number, number, number]) {
    const { store, viewport } = this.deps;
    const token = ++this.insertToken;
    setPrompt(t("canvas.pickImage"));
    try {
      let stored;
      // Esc while the pick waits ends it where the store can (the browser's
      // file input, which may never say it was dismissed); a native dialog is
      // closed in the dialog.
      const onEsc = (e: KeyboardEvent) => {
        if (e.key === "Escape") canvasImageStore().cancelPick?.();
      };
      this.picking = true;
      window.addEventListener("keydown", onEsc, true);
      try {
        stored = await canvasImageStore().pick();
      } catch (e) {
        toast(canvasImageSentence(e), { kind: "error" });
        return;
      } finally {
        this.picking = false;
        window.removeEventListener("keydown", onEsc, true);
      }
      if (!stored || token !== this.insertToken) return;
      let img: DecodedImage;
      try {
        img = await loadCanvasImage(stored.hash, stored.ext);
      } catch (e) {
        toast(canvasImageSentence(e instanceof CanvasImageError ? e : new CanvasImageError("decode_failed")), { kind: "error" });
        return;
      }
      if (this.deps.busy()) {
        // something else started while the file dialog was open
        this.deps.refuse();
        return;
      }
      // A face pick arrives as a by:"nearest" point; keep a fingerprint, which
      // re-finds the face after the model changes. If the engine cannot make
      // one, the canvas still goes on the face, it just will not follow it.
      let anchor: Selector | undefined;
      if (face) {
        const q = await store.queryReferences([{ kind: "face", body: face.body ?? "", sel: face }], null);
        const ent = q ? (await q).find((r) => r.ok && r.count === 1)?.entities[0] : undefined;
        if (ent && ent.sel.kind === "face" && ent.sel.by === "match") anchor = { ...ent.sel, body: ent.body };
        else toast(t("canvas.faceNotFollowed"), { kind: "warning" });
      }
      const plane: PlaneSpec = face ? planeDefOf(spec) : spec;
      const sp = new SketchPlane(plane);
      const centre = at ? sp.to2D(new THREE.Vector3(...at)) : null;
      const c: CanvasRef = {
        id: nextCanvasId(store.canvases),
        name: stored.name || t("canvas.defaultName", { n: store.canvases.length + 1 }),
        image: { hash: stored.hash, ext: stored.ext, width: img.width, height: img.height },
        plane,
        ...(planeId && !face ? { planeId } : {}),
        ...(anchor ? { face: anchor } : {}),
        x: centre ? centre.x : 0,
        y: centre ? centre.y : 0,
        // upright on a wall: the picture's top toward world +Z
        rotation: uprightRotation(plane),
        width: defaultCanvasWidth(viewport.modelBox()),
        opacity: DEFAULT_CANVAS_OPACITY,
      };
      this.images.set(keyOf(c), img);
      const inserted = store.addCanvas(c);
      this.edit(c.id, inserted);
    } finally {
      if (token === this.insertToken && !this.editing) setPrompt(null);
    }
  }

  // --- edit --------------------------------------------------------------

  /** Open the editor on canvas `id`. */
  edit(id: string, inserted?: CanvasInsert) {
    const c = this.deps.store.canvas(id);
    if (!c) return;
    if (this.editing?.id === id) return;
    if (this.editing) {
      // never drop a draft the user has not OK'd or cancelled
      setPrompt(t("canvas.finishFirst"));
      return;
    }
    if (this.deps.busy()) {
      this.deps.refuse();
      return;
    }
    this.editing = { id, draft: structuredClone(c), original: structuredClone(c), ...(inserted ? { inserted } : {}) };
    this.calib = null;
    this.showPanel();
    const el = this.deps.viewport.domElement;
    el.addEventListener("pointerdown", this.boundDown, true);
    window.addEventListener("pointermove", this.boundMove, true);
    window.addEventListener("pointerup", this.boundUp, true);
    window.addEventListener("keydown", this.boundKey, true);
    this.deps.viewport.suspendPicking = true;
    setPrompt(t("canvas.editPrompt"));
    this.sync();
    this.onStateChange?.();
  }

  private showPanel() {
    const ed = this.editing!;
    const pct = (v: number) => `${Math.round(v)}%`;
    this.panel.show(t("canvas.panelTitle", { name: ed.draft.name }), [
      { kind: "number", id: "x", label: t("canvas.field.x"), field: "length" },
      { kind: "number", id: "y", label: t("canvas.field.y"), field: "length" },
      { kind: "number", id: "rotation", label: t("canvas.field.rotation"), field: "angle" },
      { kind: "number", id: "width", label: t("canvas.field.width"), field: "length" },
      { kind: "number", id: "height", label: t("canvas.field.height"), field: "length" },
      { kind: "toggles", id: "flip", label: t("canvas.field.flip"), options: [
        { value: "x", label: t("canvas.flipHorizontal") },
        { value: "y", label: t("canvas.flipVertical") },
      ] },
      { kind: "button", id: "calibrate", label: t("canvas.calibrate"), iconName: "measure", title: t("canvas.calibrateTitle") },
      { kind: "number", id: "calDistance", label: t("canvas.field.calDistance"), field: "length", title: t("canvas.calDistanceTitle") },
      { kind: "button", id: "calApply", label: t("canvas.calApply"), iconName: "check" },
      { kind: "range", id: "opacity", label: t("canvas.field.opacity"), min: 5, max: 100, step: 1, format: pct },
      { kind: "toggles", id: "display", label: t("canvas.field.display"), options: [
        { value: "onTop", label: t("canvas.showThrough"), title: t("canvas.showThroughTitle") },
      ] },
      { kind: "toggles", id: "lock", label: t("canvas.field.lock"), options: [
        { value: "locked", label: t("canvas.locked"), title: t("canvas.lockTitle") },
      ] },
    ], {
      onNumber: (id, v) => this.onNumber(id, v),
      onToggle: (id, v) => this.onToggle(id, v),
      onRange: (_id, v) => this.patch({ opacity: v / 100 }),
      onButton: (id) => (id === "calibrate" ? this.startCalibrate() : this.applyCalibration()),
      onOk: () => this.commit(),
      onCancel: () => this.cancel(),
    });
    this.refreshPanel(true);
    this.panel.setWarning(this.faceProblem(ed.id));
  }

  /** Write the draft back into the panel. `all` also rewrites the number
   *  fields (they are left alone while typing into them, so the caret stays). */
  private refreshPanel(all: boolean) {
    const ed = this.editing;
    if (!ed) return;
    const c = ed.draft;
    if (all) {
      this.panel.setNumber("x", c.x);
      this.panel.setNumber("y", c.y);
      this.panel.setNumber("rotation", c.rotation);
      this.panel.setNumber("width", c.width);
      this.panel.setNumber("height", canvasHeight(c));
    }
    this.panel.setToggles("flip", [c.flipX ? "x" : "", c.flipY ? "y" : ""]);
    this.panel.setToggles("display", c.onTop ? ["onTop"] : []);
    this.panel.setToggles("lock", c.locked ? ["locked"] : []);
    this.panel.setRange("opacity", Math.round(c.opacity * 100));
    const lock = c.locked ? t("canvas.lockedReason") : null;
    for (const id of ["x", "y", "rotation", "width", "height", "flip", "calibrate"]) this.panel.setDisabled(id, lock);
    const ready = !!(this.calib?.p1 && this.calib.p2);
    this.panel.setVisible("calDistance", ready);
    this.panel.setVisible("calApply", ready);
  }

  private patch(p: CanvasPatch, numbers = false) {
    const ed = this.editing;
    if (!ed) return;
    const next = { ...ed.draft, ...p } as Record<string, unknown>;
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    ed.draft = next as unknown as CanvasRef;
    this.refreshPanel(numbers);
    this.sync();
    if (this.calib) this.drawMarkers(); // the marks ride on the picture
  }

  private onNumber(id: string, v: number | null) {
    const ed = this.editing;
    if (id === "calDistance") {
      this.calDistance = v;
      return;
    }
    if (!ed || v === null || ed.draft.locked) return;
    if (id === "x") this.patch({ x: v });
    else if (id === "y") this.patch({ y: v });
    else if (id === "rotation") this.patch({ rotation: v });
    else if (id === "width" && v > 0) {
      this.patch({ width: v });
      this.panel.setNumber("height", canvasHeight(ed.draft));
    } else if (id === "height" && v > 0) {
      const h = canvasHeight(ed.draft);
      if (h > 0) this.patch({ width: (ed.draft.width * v) / h });
      this.panel.setNumber("width", ed.draft.width);
    }
  }

  private onToggle(id: string, v: string) {
    const ed = this.editing;
    if (!ed) return;
    const c = ed.draft;
    if (id === "lock") this.patch({ locked: c.locked ? undefined : true });
    else if (id === "display") this.patch({ onTop: c.onTop ? undefined : true });
    else if (id === "flip" && !c.locked) {
      if (v === "x") this.patch({ flipX: c.flipX ? undefined : true });
      else this.patch({ flipY: c.flipY ? undefined : true });
    }
  }

  // --- calibrate ---------------------------------------------------------

  private startCalibrate() {
    if (!this.editing || this.editing.draft.locked) return;
    this.calib = { p1: null, p2: null };
    this.layer.setMarkers([], 1);
    this.refreshPanel(false);
    setPrompt(t("canvas.calibrateFirst"));
  }

  private markerSize(): number {
    const c = this.editing?.draft;
    return c ? Math.max(0.05, Math.min(c.width, canvasHeight(c)) / 120) : 1;
  }

  private drawMarkers() {
    const id = this.editing?.id;
    const plane = id ? this.planeOf(id) : null;
    if (!plane || !this.calib) {
      this.layer.setMarkers([], 1);
      return;
    }
    const sp = new SketchPlane(plane);
    const c = this.editing!.draft;
    const pts = [this.calib.p1, this.calib.p2]
      .filter((p): p is [number, number] => !!p)
      .map(([px, py]) => sp.to3D(...pixelToPlane(c, px, py)));
    this.layer.setMarkers(pts, this.markerSize());
  }

  /** Apply the typed distance: the canvas scales about the first point so the
   *  two points are that far apart. */
  private applyCalibration() {
    const ed = this.editing;
    const cal = this.calib;
    if (!ed || !cal?.p1 || !cal.p2 || ed.draft.locked) return;
    const v = this.calDistance;
    if (v === null || !(v > 0)) {
      this.panel.setWarning(t("canvas.calDistanceBad"));
      return;
    }
    const next = calibrateCanvas(ed.draft, pixelToPlane(ed.draft, ...cal.p1), pixelToPlane(ed.draft, ...cal.p2), v);
    if (!next) {
      this.panel.setWarning(t("canvas.calSamePoint"));
      return;
    }
    this.panel.setWarning(null);
    this.calib = null;
    this.layer.setMarkers([], 1);
    this.patch(next, true);
    setPrompt(t("canvas.calibrated", { distance: fmtLength(v) }));
  }

  /** The distance typed into the calibration row, in mm (null while unreadable). */
  private calDistance: number | null = null;

  // --- pointer -----------------------------------------------------------

  private ray(e: PointerEvent): THREE.Ray {
    return this.deps.viewport.rayFrom(e.clientX, e.clientY).ray;
  }

  private onDown(e: PointerEvent) {
    const ed = this.editing;
    if (!ed || e.button !== 0) return;
    const hit = this.layer.hit(ed.id, this.ray(e));
    if (this.calib) {
      // Calibration clicks must land on the picture; anywhere else is still
      // the camera's (an orbit to see the picture better).
      if (!hit) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const px = planeToPixel(ed.draft, hit.x, hit.y);
      if (!this.calib.p1) {
        this.calib.p1 = px;
        setPrompt(t("canvas.calibrateSecond"));
      } else {
        this.calib.p2 = px;
        const a = pixelToPlane(ed.draft, ...this.calib.p1);
        const measured = Math.hypot(hit.x - a[0], hit.y - a[1]);
        this.calDistance = measured;
        this.panel.setNumber("calDistance", measured);
        setPrompt(t("canvas.calibrateType"));
        this.refreshPanel(false);
        this.panel.focusNumber("calDistance");
      }
      this.drawMarkers();
      return;
    }
    if (!hit) return; // not on the picture: the camera's
    if (ed.draft.locked) {
      // say so, and leave the press to the camera: a locked canvas is not a handle
      setPrompt(t("canvas.lockedReason"));
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    this.drag = { from: [hit.x, hit.y], start: ed.draft, pointer: e.pointerId };
  }

  private onMove(e: PointerEvent) {
    const ed = this.editing;
    const d = this.drag;
    if (!ed || !d || e.pointerId !== d.pointer) return;
    const p = this.layer.planePoint(ed.id, this.ray(e));
    if (!p) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.patch(movedCanvas(d.start, d.from, [p.x, p.y]), true);
  }

  private onUp(e: PointerEvent) {
    if (this.drag && e.pointerId === this.drag.pointer) {
      this.drag = null;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  private onKey(e: KeyboardEvent) {
    if (!this.editing || isImeComposing(e)) return;
    const inPanel = this.panel.owns(e.target);
    const inField = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (this.calib) {
        this.calib = null;
        this.layer.setMarkers([], 1);
        this.refreshPanel(false);
        setPrompt(t("canvas.editPrompt"));
      } else this.cancel();
      return;
    }
    if (e.key === "Enter" && (inPanel || !inField)) {
      if (e.target === this.panel.cancelButton) return;
      e.preventDefault();
      e.stopPropagation();
      // Enter in the distance field applies the calibration; anywhere else, OK
      if (this.calib?.p2 && this.panel.rowIdOf(e.target) === "calDistance") this.applyCalibration();
      else this.commit();
    }
  }

  // --- finish ------------------------------------------------------------

  private commit() {
    const ed = this.editing;
    if (!ed) return;
    const patch: CanvasPatch = {};
    const draft = ed.draft as unknown as Record<string, unknown>;
    const orig = ed.original as unknown as Record<string, unknown>;
    for (const k of new Set([...Object.keys(draft), ...Object.keys(orig)])) {
      if (k === "id") continue;
      if (JSON.stringify(draft[k]) !== JSON.stringify(orig[k])) (patch as Record<string, unknown>)[k] = draft[k];
    }
    const id = ed.id;
    this.close();
    if (Object.keys(patch).length) this.deps.store.updateCanvas(id, patch);
  }

  /** Cancel the editor. After Insert, that cancels the insert too: the canvas
   *  goes, with no undo step left behind. On an existing canvas it only drops
   *  the draft. */
  cancel() {
    const ed = this.editing;
    this.close();
    if (ed?.inserted && !this.deps.store.withdrawCanvas(ed.id, ed.inserted)) this.deps.store.removeCanvas(ed.id);
  }

  /** Ctrl+Z while the editor is open and the draft has changes: put the draft
   *  back as it was when the editor opened, and stop there. The changes were
   *  never committed, so there is nothing in the document's history to undo
   *  yet; undoing the step BEFORE them (often the insert itself, which made
   *  the canvas vanish) is not what that Ctrl+Z means. False when there is no
   *  draft change, and the caller then cancels the editor and undoes as usual. */
  undoDraft(): boolean {
    const ed = this.editing;
    if (!ed) return false;
    if (JSON.stringify(ed.draft) === JSON.stringify(ed.original)) {
      // nothing to revert: right after Insert, Ctrl+Z takes the insert back
      // (as Cancel does) and stops, rather than also undoing the step before it
      if (!ed.inserted) return false;
      this.cancel();
      return true;
    }
    ed.draft = structuredClone(ed.original);
    this.calib = null;
    this.layer.setMarkers([], 1);
    this.refreshPanel(true);
    this.sync();
    setPrompt(t("canvas.editPrompt"));
    return true;
  }

  private close() {
    if (!this.editing) return;
    this.editing = null;
    this.calib = null;
    this.drag = null;
    this.panel.hide();
    this.layer.setMarkers([], 1);
    const el = this.deps.viewport.domElement;
    el.removeEventListener("pointerdown", this.boundDown, true);
    window.removeEventListener("pointermove", this.boundMove, true);
    window.removeEventListener("pointerup", this.boundUp, true);
    window.removeEventListener("keydown", this.boundKey, true);
    this.deps.viewport.suspendPicking = false;
    setPrompt(null);
    this.sync();
    this.onStateChange?.();
  }

  // --- state for checks (window.__sindri, DEV builds only) ---------------

  /** Every canvas as it is drawn right now (the draft while one is edited):
   *  where its plane is, its world-space corners (top-left, top-right,
   *  bottom-right, bottom-left of the picture as it is meant to be seen, the
   *  exact vertices of the drawn quad), and its settings. For e2e checks and
   *  tutorial recordings; nothing in the app reads it. */
  debugState() {
    const v = (p: THREE.Vector3): [number, number, number] => [p.x, p.y, p.z];
    return this.deps.store.canvases.map((saved) => {
      const c = this.current(saved.id)!;
      const plane = this.planeOf(saved.id)!;
      const [tl, tr, br, bl] = canvasWorldCorners(c, plane).map(v);
      const key = keyOf(c);
      return {
        id: c.id,
        name: c.name,
        plane: planeDefOf(plane),
        planeSpec: c.plane,
        planeId: c.planeId ?? null,
        face: c.face ?? null,
        followsFace: this.facePlanes.has(c.id) && !this.lostFaces.has(c.id),
        faceLost: this.lostFaces.has(c.id),
        x: c.x,
        y: c.y,
        rotation: c.rotation,
        width: c.width,
        height: canvasHeight(c),
        flipX: !!c.flipX,
        flipY: !!c.flipY,
        opacity: c.opacity,
        onTop: !!c.onTop,
        locked: !!c.locked,
        hidden: !!c.hidden,
        image: { ...c.image },
        imageLoaded: this.images.has(key),
        imageProblem: this.failed.get(key) ?? null,
        editing: this.editing?.id === c.id,
        corners: { tl: tl!, tr: tr!, br: br!, bl: bl! },
      };
    });
  }

  /** World point (mm) of image pixel (px, py) of canvas `id`, as drawn now:
   *  (0, 0) is the picture's top-left pixel corner, (width, height) its
   *  bottom-right. Null for an unknown canvas. */
  pixelToWorld(id: string, px: number, py: number): [number, number, number] | null {
    const c = this.current(id);
    const plane = this.planeOf(id);
    if (!c || !plane) return null;
    const [x, y] = imageToPlane(c, px / c.image.width - 0.5, 0.5 - py / c.image.height);
    const sp = new SketchPlane(plane);
    const w = sp.to3D(x, y).addScaledVector(sp.n, CANVAS_LIFT_MM);
    return [w.x, w.y, w.z];
  }

  /** Client (CSS pixel) position of image pixel (px, py) of canvas `id`, for a
   *  script that clicks it (calibration points). */
  pixelToScreen(id: string, px: number, py: number): { x: number; y: number } | null {
    const w = this.pixelToWorld(id, px, py);
    return w ? this.deps.viewport.projectToScreen(new THREE.Vector3(...w)) : null;
  }

  // --- browser-tree actions ---------------------------------------------

  setHidden(id: string, hidden: boolean) {
    this.deps.store.updateCanvas(id, { hidden: hidden ? true : undefined });
  }
  setLocked(id: string, locked: boolean) {
    if (this.editing?.id === id) {
      this.patch({ locked: locked ? true : undefined });
      return;
    }
    this.deps.store.updateCanvas(id, { locked: locked ? true : undefined });
  }
  rename(id: string, name: string) {
    const n = name.trim();
    if (n) this.deps.store.updateCanvas(id, { name: n.slice(0, 200) });
  }
  remove(id: string) {
    if (this.editing?.id === id) this.close();
    this.deps.store.removeCanvas(id);
  }
}
