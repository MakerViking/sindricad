// Persistent, editable dimension annotations shown on committed sketch geometry
// while in the sketch environment (MCAD-style). Each label is a DOM element
// projected onto the geometry; click it to type a new value (in the current
// display unit) and the entity updates. This is the "edit the length later"
// half of the workflow — the live W/H boxes handle it during creation.
//
// The dimension set (which fields an entity has, where each label sits, the
// value) comes from entityDims() so there's one source of truth shared with the
// inspector and SketchMode.editDimension.

import { setTitle, t } from "../i18n";
import * as THREE from "three";
import type { Viewport } from "../viewport/viewport";
import { camHash } from "../viewport/camHash";
import { overlayHost, outsideRect, clampIntoRect, placeBadge } from "../viewport/overlayHost";
import { BadgeRightPress, forwardPress, forwardWheel } from "./badgeNav";
import type { SketchPlane } from "./plane";
import type { ResolvedEntity } from "./snap";
import type { DimPlace } from "../types";
import { entityDims, staggeredDefaults, type DimField, type ConstraintDim, type EntityDim } from "./entityDims";
import { entityDimKey } from "./dimRows";
import { isOriginGeometry } from "./origin";
import { isImeComposing } from "../ui/focus";
import { stepDoublePress, type PressRecord } from "../input/doublePress";
import { fmtLength, parseField, canonicalDecimal, displayValue, fieldText, fmtNumber, isPlainNumber, dimValueOk } from "../ui/units";

/** format a dim value for display: length in the display unit, angle in degrees;
 *  driven (reference) dims are wrapped in brackets, param-driven get fx:. */
const fmtDim = (mm: number, kind?: "length" | "angle", driven?: boolean, fx?: boolean) => {
  const s = kind === "angle" ? `${fmtNumber(displayValue(mm, "angle"))}°` : fmtLength(mm);
  return driven ? t("sketch.dimension.drivenValue", { value: s }) : fx ? t("sketch.dimension.boundValue", { value: s }) : s;
};

interface DimLabel {
  el: HTMLDivElement;
  /** what loop() last wrote to its style (placeBadge) */
  placed?: string;
  anchor: THREE.Vector2;
  valueMm: number;
  commit: (mm: number) => void; // writes the value (entity field or constraint)
  kind?: "length" | "angle"; // default length; angle → degrees, no unit scaling
  driven?: boolean; // reference dim: bracketed + read-only
  conflict?: boolean; // solver flagged it inconsistent (red)
  over?: boolean; // solver flagged it redundant / over-defining (amber)
  suppressEdit?: boolean; // pointerdown was forwarded to geometry underneath
  /** the driving expression when this dim is parameter-bound — editing reopens
   *  it, the label renders `fx: <value>` when it's not a plain literal */
  expr?: string;
  /** expression-capable commit: gets the RAW input (number or formula) and
   *  returns an error to show, or null. Formulas — and any edit on an
   *  already-bound dim — route through this; a plain number on an unbound dim
   *  keeps the legacy numeric `commit` (non-bindable fields reject formulas). */
  commitExpr?: (raw: string) => string | null;
  /** The label's current offset from its dimension's natural anchor, in sketch
   *  mm — the basis a drag adds its cursor delta to (see EntityDim.place).
   *  Present together with `placeCommit` on every draggable label. */
  place?: THREE.Vector2;
  /** Persist a dragged placement (sketch mm). `done` = the drag ended, so the
   *  host may rebuild everything; while false it must keep this label's DOM
   *  alive. Returns the dim's recomputed label anchor — the label follows THAT,
   *  not the raw cursor, so a dim that only moves perpendicular (or radially)
   *  never jumps on release. */
  placeCommit?: (ox: number, oy: number, done: boolean) => THREE.Vector2 | null;
  /** Remove the constraint this label drives. Present ONLY on constraint-backed
   *  dims: an UNLOCKED entity dim (a polygon's radius, a rectangle's width
   *  before it is locked) has no constraint to delete, so its label offers the
   *  action disabled rather than not at all. */
  onDelete?: () => void;
  /** Turn what this badge MEASURES into a driving dimension at its current
   *  value — the discoverable half of "constrain a dimension" (report dff87040:
   *  "I don't have any obvious way to constrain a dimension"). Present on a
   *  measured badge and on a reference dim; absent once something drives it. */
  onLock?: () => void;
  /** The inverse: keep the dimension as a live measurement instead of a driver.
   *  Only the placed dims have a driven form, so this is absent on an entity
   *  badge — there, deleting the constraint is what unlocks it. */
  onUnlock?: () => void;
  /** Angle dims only: re-read the same angle off the OTHER of its two wedges
   *  (30 degrees ↔ its supplement, 150) by moving the label across one of the
   *  two lines it measures, without moving either line (X-angle-supplement).
   *  Absent on every other dim — a length or distance has no second wedge. */
  onFlipSide?: () => void;
  /** This badge's value COULD be governed by a driving constraint and isn't —
   *  it is a live measurement of the geometry. Renders muted so a measured ⌀
   *  and a driving ⌀ stop being pixel-identical (report fd7dcc5f). Still
   *  editable; `onLock` is what turns it into a driving dimension (on a line or
   *  a circle, typing a value does that too — on a rectangle's width it does
   *  not, which is report dff87040). */
  measured?: boolean;
  /** This dim's value is SIGNED (the smart tool's DX/DY: the sign says which
   *  side), so the editor must take a negative back — see units.dimValueOk.
   *  Absent on every other dim, which are magnitudes. */
  signed?: boolean;
  /** Which dimension this is, in the parameters panel's terms (dimRows'
   *  `key`), so a row the panel points at can light up its label here. */
  key?: string;
}

/** an extra, non-entity label (e.g. a distance constraint's value); valueMm
 *  is degrees when kind === "angle" */
export type ExtraDim = Omit<DimLabel, "el" | "suppressEdit">;

/** What a rendered constraint dim hands its badge, straight from constraintDims'
 *  output. One function rather than a spread at the call site so a field that
 *  changes how the badge BEHAVES reaches it by being added to ConstraintDim: the
 *  `signed` flag arrived that way, and a DX badge that displays "-30 mm" while
 *  its editor still refuses "-30" is exactly the failure a forgotten forward
 *  looks like. The caller adds the behaviour (commit, delete, drag). */
export function dimBadgeFields(d: ConstraintDim): Pick<ExtraDim, "anchor" | "valueMm" | "kind" | "driven" | "signed"> {
  return {
    anchor: d.labelPos,
    valueMm: d.valueMm,
    ...(d.kind ? { kind: d.kind } : {}),
    ...(d.driven ? { driven: true } : {}),
    ...(d.signed ? { signed: true } : {}),
  };
}

/** Every entity badge show() builds, in the order it builds them, so follow()
 *  can match a new layout to the labels already on screen one for one.
 *  `defaults` are the neighbour-aware default placements (concentric circles
 *  fan their diameter badges out instead of stacking), the same ones
 *  dimensionSegments uses, so a label and its own annotation lines never
 *  disagree. */
function entityLabels(entities: ResolvedEntity[], defaults = staggeredDefaults(entities)): { i: number; d: EntityDim }[] {
  const out: { i: number; d: EntityDim }[] = [];
  entities.forEach((e, i) => {
    // The origin carries no dimensions. Its axes are conceptually INFINITE and
    // their 20 m length is an implementation stand-in, so labelling it put two
    // "20000 mm" badges over the origin of every sketch. dimensionSegments
    // skips the same three for their lines; this is the other half of the same
    // rule. Construction geometry is labelled, and lined, like any other.
    if (isOriginGeometry(e.id)) return;
    for (const d of entityDims(e, defaults.get(e.id))) out.push({ i, d });
  });
  return out;
}

export class SketchDimensions {
  private root: HTMLDivElement;
  private labels: DimLabel[] = [];
  private plane: SketchPlane | null = null;
  private raf = 0; // non-zero while the position loop is running
  private scratch = new THREE.Vector3();
  private lastCamHash = "";
  /** Geometry-beats-label: a badge can sit ON the entity it labels (low zoom),
   *  and since it's a DOM element above the canvas it would swallow the click
   *  meant to SELECT that entity. The owner installs this hook; return true =
   *  "geometry under the cursor claimed the click" — the label then skips its
   *  value-edit for that click.
   *
   *  Called at pointerdown when there is nothing to drag the label TO (below),
   *  and otherwise deferred to the release of an un-moved press — see
   *  onOverlapPoint and beginDrag/onDragEnd. A CLICK still goes to a curve
   *  underneath, same as always; a real DRAG now wins back to the label.
   *  Report 4f6649d1: a badge sitting on its own line could never be grabbed,
   *  only clicked through to the line beneath it. */
  onOverlapPick: ((e: PointerEvent) => boolean) | null = null;
  /** The POINT half of the same arbitration, asked immediately (never
   *  deferred): there is no label-drag standing in for moving a sketch point,
   *  so a point under the badge still claims the whole press at pointerdown,
   *  click or drag alike, exactly as onOverlapPick alone used to for both. */
  onOverlapPoint: ((e: PointerEvent) => boolean) | null = null;
  /** A pure query, asked only to decide whether THIS press should be
   *  deferred (see pointerdown below): true only for a curve, in the select
   *  tool, under a draggable label. Kept separate from onOverlapPick because
   *  that one is NOT pure — in the dimension tool it also picks the operand
   *  (labelOverlapDimension), which must still happen immediately at
   *  pointerdown, same as always; deferring it too would leave the
   *  in-progress dimension's live preview captured by the label's own
   *  pointer capture instead of tracking the canvas. */
  onOverlapCurve: ((e: PointerEvent) => boolean) | null = null;
  /** Screen px → sketch-plane mm. The owner installs it (SketchMode's own
   *  unsnapped cursor→plane routine), so a label drag converts through the REAL
   *  plane — no guessed scale factor, and correct on an XZ/YZ/datum plane whose
   *  +Y need not run the same way as the screen's. Without it, labels aren't
   *  draggable. */
  onPlanePoint: ((clientX: number, clientY: number) => THREE.Vector2 | null) | null = null;
  /** Persist a dragged ENTITY badge placement (rect W/H, circle diameter,
   *  polygon radius, slot L/W, line length) — those have no backing constraint,
   *  so their placement lives on the entity. Same contract as
   *  DimLabel.placeCommit; `index` indexes the array passed to show(). */
  onEntityPlace:
    | ((index: number, field: DimField, ox: number, oy: number, done: boolean) => THREE.Vector2 | null)
    | null = null;
  /** Right-click on a label. The owner renders the menu (this class owns no menu
   *  UI); each action is the label's own, or null when it does not apply to this
   *  badge — the owner shows those disabled rather than absent, so the menu
   *  reads the same on every dimension. */
  onLabelMenu:
    | ((e: MouseEvent, actions: { del: (() => void) | null; lock: (() => void) | null; unlock: (() => void) | null; flipSide: (() => void) | null }) => void)
    | null = null;
  /** The driving constraint behind an ENTITY dim, resolved by the owner against
   *  the live constraint list. Three answers, because the badge has three
   *  states:
   *    a function → a driving constraint governs this field; the badge deletes
   *                 it (report ad6f8d54: a line's length and a circle's
   *                 diameter render through the entity badge, which offered no
   *                 delete at all, so those two dims were unremovable)
   *    "free"     → the field CAN be governed and nothing governs it: the badge
   *                 is a measurement, and renders as one
   *    null       → the field is intrinsic (a polygon's radius, a slot's width):
   *                 the solver never moves it, so no constraint exists for it
   *                 either way and there is nothing to lock. */
  onEntityConstraint: ((index: number, field: DimField) => (() => void) | "free" | null) | null = null;
  /** Turn a MEASURED entity badge into a driving dimension at its current value
   *  ("Lock dimension"). Asked only when onEntityConstraint said "free"; null
   *  back means this badge has no lockable form. */
  onEntityLock: ((index: number, field: DimField) => (() => void) | null) | null = null;

  /** The label the Delete key acts on. Set by a click or a right-click, dropped
   *  on the next rebuild — a selection whose element no longer exists must not
   *  keep a stale delete armed. */
  private selectedLabel: DimLabel | null = null;

  /** in-flight label drag; `moved` flips once the cursor passes the click
   *  threshold, and only then does a release count as a placement */
  private drag: {
    label: DimLabel;
    startClient: { x: number; y: number };
    from: THREE.Vector2; // grab point on the plane, in sketch mm
    base: THREE.Vector2; // the label's placement when the drag started
    last: THREE.Vector2 | null; // the last placement that resolved on the plane
    moved: boolean;
  } | null = null;
  /** a drag's release must not also open the value editor (the browser still
   *  fires `click` after `pointerup`). Cleared on the next pointerdown, so a
   *  normal click on any label right after a drag still edits. */
  private suppressClick = false;
  /** The second press of a double-press edits the value, whoever won the first.
   *  The escape hatch below cannot rely on the browser's own `dblclick` for the
   *  badges that need it most: a badge whose click geometry claims is rebuilt by
   *  the host from inside its own pointerdown, and Chromium fires neither
   *  `click` nor `dblclick` once the pressed element is detached. This lives on
   *  the instance, not on a label, precisely because the label object does not
   *  survive that rebuild. See src/input/doublePress.ts. */
  private lastPress: PressRecord = null;
  /** Right click (this badge's menu) versus right drag (pan), see badgeNav. */
  private rightPress = new BadgeRightPress();
  private isDoublePress(e: PointerEvent): boolean {
    const { next, double } = stepDoublePress(this.lastPress, e);
    this.lastPress = next;
    return double;
  }

  constructor(
    private viewport: Viewport,
    private onEdit: (index: number, field: DimField, mm: number) => void,
    /** expression-capable entity-dim commit (raw input → error | null); when
     *  set, entity labels accept formulas too. */
    private onEditExpr?: (index: number, field: DimField, raw: string) => string | null,
    /** the driving expression for an entity dim, when parameter-bound. */
    private entityExprOf?: (index: number, field: DimField) => string | undefined,
  ) {
    this.root = document.createElement("div");
    this.root.className = "sketch-dims";
    this.root.addEventListener("wheel", (e) => forwardWheel(e, this.viewport.domElement), { passive: false });
    overlayHost().appendChild(this.root);
  }

  show(entities: ResolvedEntity[], plane: SketchPlane, extras: ExtraDim[] = []) {
    this.clear();
    this.plane = plane;
    for (const { i, d } of entityLabels(entities)) {
      const expr = this.entityExprOf?.(i, d.field);
      const field = d.field;
      const id = entities[i]?.id;
      const backing = this.onEntityConstraint?.(i, field) ?? null;
      const lock = backing === "free" ? (this.onEntityLock?.(i, field) ?? null) : null;
      this.addLabel({
        anchor: d.labelPos,
        valueMm: d.valueMm,
        commit: (mm) => this.onEdit(i, field, mm),
        place: d.place,
        placeCommit: (ox, oy, done) => this.onEntityPlace?.(i, field, ox, oy, done) ?? null,
        ...(this.onEditExpr ? { commitExpr: (raw: string) => this.onEditExpr!(i, field, raw) } : {}),
        ...(expr ? { expr } : {}),
        ...(typeof backing === "function" ? { onDelete: backing } : {}),
        ...(backing === "free" ? { measured: true } : {}),
        ...(lock ? { onLock: lock } : {}),
        ...(id ? { key: entityDimKey(id, field) } : {}),
      });
    }
    for (const x of extras) this.addLabel(x);
    this.highlight(this.highlightKey); // a rebuild keeps what the panel points at lit
    // Lay the new badges out NOW as well as on the next frame. Until a frame
    // runs they have no transform, so a press landing in that gap (the second
    // press of a double-click, on a slow or busy machine) hits the canvas
    // instead of the badge it was aimed at. The next frame still repositions
    // once, in case the camera settles in between.
    this.lastCamHash = "";
    this.layout();
    this.lastCamHash = "";
    if (!this.raf) this.loop();
  }

  /** Move the labels on screen to where the SAME dimensions sit on new geometry,
   *  and update their values, without rebuilding them. A drag needs this every
   *  frame (GH #17): show() tears down and recreates every element, which is why
   *  the badges used to stay frozen until the button came up. Returns false, and
   *  changes nothing, when the list of dimensions is not the one on screen; the
   *  caller falls back to show(). */
  follow(entities: ResolvedEntity[], extras: ExtraDim[] = [], defaults?: Map<string, DimPlace>): boolean {
    const next: Pick<DimLabel, "anchor" | "valueMm" | "place">[] = [];
    for (const { d } of entityLabels(entities, defaults)) next.push({ anchor: d.labelPos, valueMm: d.valueMm, place: d.place });
    for (const x of extras) next.push({ anchor: x.anchor, valueMm: x.valueMm, ...(x.place ? { place: x.place } : {}) });
    if (next.length !== this.labels.length) return false;
    this.labels.forEach((l, k) => {
      const n = next[k]!;
      const changed = l.valueMm !== n.valueMm;
      l.anchor = n.anchor;
      l.valueMm = n.valueMm;
      if (n.place) l.place = n.place;
      // only a new value needs new text (most of a drag frame's labels keep
      // theirs), and one being typed into keeps the editor's
      if (!changed || l.el.querySelector("input")) return;
      const text = fmtDim(l.valueMm, l.kind, l.driven, !!l.expr && !isPlainNumber(l.expr));
      if (l.el.textContent !== text) l.el.textContent = text;
    });
    this.lastCamHash = ""; // the camera didn't move; force the reposition pass
    return true;
  }

  /** The label the parameters panel is pointing at (its row is hovered or
   *  focused), drawn lit; null for none. Kept across rebuilds. */
  private highlightKey: string | null = null;
  highlight(key: string | null) {
    this.highlightKey = key;
    for (const l of this.labels) l.el.classList.toggle("sketch-dim-linked", key !== null && l.key === key);
  }

  hide() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.plane = null;
    this.clear();
  }

  /** Labels accept clicks in the select AND dimension tools. While a DRAWING tool
   *  is active they stay visible but pointer-transparent — a label floating over a
   *  circle's center must not swallow the pick underneath it. The dimension tool
   *  is live despite that same risk because it re-arms after every commit, so
   *  labels were unreachable for as long as anyone was dimensioning; SketchMode's
   *  labelOverlapDimension arbitrates, giving the tool any click that lands on
   *  geometry or that belongs to a part-placed dimension. */
  setInteractive(on: boolean) {
    this.root.classList.toggle("dims-passive", !on);
  }

  private clear() {
    this.selectedLabel = null;
    // a rebuild destroys the element a drag is riding on — drop the drag so its
    // (now orphaned) move/up handlers can't write a placement afterwards
    this.drag = null;
    this.root.innerHTML = "";
    this.labels = [];
  }

  private addLabel(d: Omit<DimLabel, "el">) {
    const el = document.createElement("div");
    const fx = !!d.expr && !isPlainNumber(d.expr);
    const cls = ["sketch-dim"];
    if (d.driven) cls.push("sketch-dim-driven");
    if (d.measured) cls.push("sketch-dim-measured");
    if (fx) cls.push("sketch-dim-fx");
    if (d.conflict) cls.push("conflict");
    else if (d.over) cls.push("over");
    el.className = cls.join(" ");
    el.textContent = fmtDim(d.valueMm, d.kind, d.driven, fx);
    const label: DimLabel = { el, ...d };
    el.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      // Primary button only. A badge sits ON the geometry it labels (a line's
      // length badge lands at the midpoint, exactly where a user aims to
      // right-click that line), and onOverlapPick REPLACES the selection with
      // the single entity under the cursor — so an unguarded right press ate a
      // two-entity selection before its constraint menu was ever built, and
      // rebuilt the badge out from under its own contextmenu handler. A
      // secondary press selects nothing, starts no drag, and leaves this
      // element alive for the contextmenu below. It goes on to the canvas
      // instead, so a middle or right drag that starts here orbits or pans
      // (9dec2462); a right CLICK still opens this badge's menu (rightPress).
      if (e.button !== 0) {
        if (e.button === 2) this.rightPress.begin(e);
        if (e.button === 1 || e.button === 2) forwardPress(e, this.viewport.domElement);
        return;
      }
      this.suppressClick = false;
      // The escape hatch, made real: the SECOND press of a double-press edits,
      // whoever won the first. Without it a badge that sits on its own geometry
      // — or, as reported, on an origin axis — loses every single click to the
      // pick underneath and there is no way back to its value. A reference dim
      // is read-only, so it gets the placement drag below and no editor.
      if (this.isDoublePress(e) && !label.driven) {
        label.suppressEdit = false;
        this.selectLabel(label);
        this.beginEdit(label);
        return;
      }
      // A point under the badge claims the whole press immediately, click or
      // drag alike: there is no label-drag standing in for moving a sketch
      // point, so there is nothing to defer here.
      if (this.onOverlapPoint?.(e)) {
        label.suppressEdit = true;
        return;
      }
      const draggable = !!(label.placeCommit && label.place && this.onPlanePoint);
      if (draggable && this.onOverlapCurve?.(e)) {
        // A CURVE under the badge no longer claims the press right away
        // (4f6649d1: "I cannot click and drag the dimension" when it
        // overlays a line). beginDrag starts tracking regardless; onDragMove
        // commits to the label once the press turns into a real drag, and
        // onDragEnd arbitrates the old way — via onOverlapPick — only when
        // the press turns out to be a plain, un-moved click.
        this.beginDrag(label, e);
        return;
      }
      // Nothing to defer to: either this label can't be dragged, or
      // onOverlapCurve said no (nothing underneath, or the dimension tool —
      // see its doc comment). The same immediate hand-off as always.
      label.suppressEdit = this.onOverlapPick?.(e) ?? false;
      // onOverlapPick rebuilds every label when geometry claims the pick, so
      // `el` may already be detached — never start a drag on top of that.
      if (label.suppressEdit) return;
      this.selectLabel(label);
      this.beginDrag(label, e);
    });
    // Right-click is the discoverable half of deleting a dimension; the Delete
    // key below is the shortcut. A dimensional constraint has no constraint
    // glyph (glyphs.ts deliberately skips them, since they already draw as
    // dimension badges), so without these two there is no way to remove one
    // short of deleting the geometry under it. Reported 2026-08-02.
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.rightPress.menu(() => {
        this.selectLabel(label);
        this.onLabelMenu?.(e, {
          del: label.onDelete ? () => label.onDelete!() : null,
          lock: label.onLock ? () => label.onLock!() : null,
          unlock: label.onUnlock ? () => label.onUnlock!() : null,
          flipSide: label.onFlipSide ? () => label.onFlipSide!() : null,
        });
      });
    });
    if (d.driven) {
      setTitle(el, d.onLock ? "sketch.dimension.title.referenceLock" : "sketch.dimension.title.reference");
    } else {
      if (fx) setTitle(el, "sketch.dimension.title.bound", { expr: d.expr ?? "" });
      else setTitle(el, d.measured ? "sketch.dimension.title.measured" : "sketch.dimension.title.editable");
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (label.suppressEdit || this.suppressClick) {
          label.suppressEdit = false;
          this.suppressClick = false;
          return;
        }
        this.beginEdit(label);
      });
      // Escape hatch. A label that floats over its own geometry loses every
      // single click to the pick underneath (onOverlapPick), which would leave
      // it permanently uneditable — and in the dimension tool an in-progress
      // dimension claims clicks too. A double-click is unambiguous, so it edits
      // regardless of who won the singles.
      el.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        label.suppressEdit = false;
        this.suppressClick = false;
        this.beginEdit(label);
      });
    }
    // a driven (reference) label is read-only but still placeable — its drag
    // handlers live on pointerdown above, which runs for both kinds
    this.root.appendChild(el);
    this.labels.push(label);
  }

  // --- label drag (placement) ---------------------------------------------
  // A label is a click target first: under DRAG_PX of movement the release must
  // still open the value editor, exactly as before this existed. Past it, the
  // label follows the cursor and the release freezes the placement. Matches the
  // 4 px / `dragMoved` idiom SketchMode's body-drag and moveDrag already use.
  private static readonly DRAG_PX = 4;

  private beginDrag(label: DimLabel, e: PointerEvent) {
    if (!label.placeCommit || !label.place || !this.onPlanePoint) return;
    const from = this.onPlanePoint(e.clientX, e.clientY);
    if (!from) return; // cursor ray misses the sketch plane (grazing view)
    this.drag = { label, startClient: { x: e.clientX, y: e.clientY }, from, base: label.place.clone(), last: null, moved: false };
    label.el.setPointerCapture(e.pointerId);
    label.el.addEventListener("pointermove", this.onDragMove);
    label.el.addEventListener("pointerup", this.onDragEnd);
    label.el.addEventListener("pointercancel", this.onDragEnd);
  }

  /** the drag's placement at the current cursor: the grab-time placement plus
   *  the cursor delta measured ON THE SKETCH PLANE (never in screen px) */
  private placeAt(clientX: number, clientY: number): THREE.Vector2 | null {
    const d = this.drag;
    const now = d && this.onPlanePoint?.(clientX, clientY);
    if (!d || !now) return null;
    return d.base.clone().add(now).sub(d.from);
  }

  private onDragMove = (e: PointerEvent) => {
    const d = this.drag;
    if (!d) return;
    if (!d.moved) {
      const dx = e.clientX - d.startClient.x, dy = e.clientY - d.startClient.y;
      if (dx * dx + dy * dy < SketchDimensions.DRAG_PX ** 2) return; // still a click
      d.moved = true;
      // Past the threshold: a real drag, so the label wins it back from any
      // curve underneath (4f6649d1) — mark it selected now, the same moment
      // onOverlapPick would have run before this was deferred.
      this.selectLabel(d.label);
    }
    e.stopPropagation();
    const p = this.placeAt(e.clientX, e.clientY);
    if (!p) return;
    d.last = p;
    // the host re-lays-out the dim and hands back where its label really goes —
    // a perpendicular-only or radial-only dim tracks the cursor's useful
    // component and ignores the rest, with no jump when the drag ends
    const anchor = d.label.placeCommit!(p.x, p.y, false);
    if (anchor) {
      d.label.anchor.copy(anchor);
      this.lastCamHash = ""; // the camera didn't move; force the reposition pass
    }
  };

  private onDragEnd = (e: PointerEvent) => {
    const d = this.drag;
    if (!d) return;
    this.endDrag(d.label, e.pointerId);
    if (!d.moved) {
      // A pointercancel is an ABORTED gesture (pointer capture lost to a
      // system/browser gesture mid-press, e.g. alt-tab or an OS context menu —
      // common on exactly the press-and-hold this feature targets), not a
      // completed click: it must stay a no-op, as the un-moved branch always
      // was before the drag deferral below existed. Only a real release
      // (pointerup) decides whether a curve underneath claims the click.
      if (e.type === "pointercancel") return;
      // An un-moved release: NOW decide whether a curve underneath claims
      // this click after all — the same arbitration onOverlapPick always
      // did, just no longer decided before the press had a chance to become
      // a drag. Only reached when draggable was true at pointerdown, so a
      // label that lost here is still selected at the NEXT un-moved press.
      d.label.suppressEdit = this.onOverlapPick?.(e) ?? false;
      if (!d.label.suppressEdit) this.selectLabel(d.label);
      return; // a plain click: leave it to the click handler
    }
    e.stopPropagation();
    this.suppressClick = true; // the click that follows this release is not an edit
    // a release whose cursor misses the plane (grazing view) falls back to the
    // last placement that did resolve, so the final rebuild still happens and
    // the labels can't be left showing a half-finished drag
    const p = this.placeAt(e.clientX, e.clientY) ?? d.last;
    if (p) d.label.placeCommit!(p.x, p.y, true);
  };

  private endDrag(label: DimLabel, pointerId: number) {
    this.drag = null;
    label.el.removeEventListener("pointermove", this.onDragMove);
    label.el.removeEventListener("pointerup", this.onDragEnd);
    label.el.removeEventListener("pointercancel", this.onDragEnd);
    if (label.el.hasPointerCapture(pointerId)) label.el.releasePointerCapture(pointerId);
  }

  /** Mark the label the Delete key will remove, and show it as selected. */
  private selectLabel(label: DimLabel) {
    if (this.selectedLabel === label) return;
    this.selectedLabel?.el.classList.remove("is-selected");
    this.selectedLabel = label;
    label.el.classList.add("is-selected");
  }

  /** Drop the selection (the owner calls this when the click landed elsewhere). */
  clearSelection() {
    this.selectedLabel?.el.classList.remove("is-selected");
    this.selectedLabel = null;
  }

  /** Delete the selected dimension. Returns false when nothing is selected, or
   *  when the selected label is an entity dim with no constraint behind it, so
   *  the caller can fall through to its own Delete handling. */
  deleteSelected(): boolean {
    const del = this.selectedLabel?.onDelete;
    if (!del) return false;
    this.clearSelection();
    del();
    return true;
  }

  private beginEdit(label: DimLabel) {
    if (label.el.querySelector("input")) return; // already editing — a dblclick
    const input = document.createElement("input");
    input.type = "text";
    // a param-driven dim reopens its EXPRESSION (Fusion behavior); a plain dim
    // opens its value in display units
    const fx = !!label.expr && !isPlainNumber(label.expr);
    const prefilled = fx ? label.expr! : fieldText(label.valueMm, label.kind);
    input.value = prefilled;
    label.el.textContent = "";
    label.el.appendChild(input);
    input.focus();
    input.select();
    const revert = () => { label.el.textContent = fmtDim(label.valueMm, label.kind, label.driven, fx); };
    // Nothing typed since focus AND the whole value still selected the way
    // select() left it, so a Delete would wipe the text anyway — which is what
    // makes it free to mean "delete this dimension" instead. Report ad6f8d54:
    // "trying to delete a dimension... nothing happens" — a left-click opens
    // this editor and focuses it, so the Delete that follows lands on an
    // editable target, SketchMode.onKey bails, and all the key did was clear
    // the (fully selected) input text.
    //
    // The selection half is not decoration: a user who clicks a caret into the
    // open editor fires no `input` event, and Backspace there means the
    // character before the caret. Deleting their dimension instead destroys
    // work they never put at risk.
    let pristine = true;
    const untouched = () =>
      pristine && input.selectionStart === 0 && input.selectionEnd === input.value.length;
    input.addEventListener("input", () => {
      pristine = false;
      input.classList.remove("input-error");
    });
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      // While an IME is converting, every keystroke is the input method's:
      // Enter confirms the candidate, Escape cancels the conversion, Backspace
      // erases the last kana. Acting on them here committed a half-typed
      // reading (which parses as NaN, so the dimension snapped back), reverted
      // the edit, or — on Backspace, before the field has fired an `input`
      // event — deleted the dimension outright. The field being numeric is no
      // defence: it is type="text" and a Japanese IME composes fullwidth
      // digits into it.
      if (isImeComposing(e)) return;
      if (untouched() && (e.key === "Delete" || e.key === "Backspace") && label.onDelete) {
        e.preventDefault();
        label.onDelete();
        return;
      }
      if (e.key === "Enter") {
        const raw = input.value.trim();
        // Enter with nothing typed, on the text this editor PREFILLED. That text
        // is the value rounded for display, so parsing it back writes the
        // rounding into the sketch: in inches a 1/32" line reads "0.0313", and
        // Enter alone made it 1.3 um longer (at three decimals a 1/16" became
        // 0.063"). Unedited means "this value": a plain dim commits the EXACT
        // number it was opened with (Enter on a measured badge still locks it),
        // and a bound one keeps the binding it already has. Typing counts even
        // when it lands back on the same text: "50" typed over a 49.99999 that
        // reads "50" means 50.
        // A saved formula counts too: read again as typed text, a saved "1/2 in"
        // would change value, and so would a saved "2*3" in inches.
        const unedited = pristine && raw === prefilled;
        if (unedited && label.expr !== undefined) {
          revert();
          return;
        }
        if (label.commitExpr && (!isPlainNumber(raw) || label.expr !== undefined)) {
          // formulas — and any edit to an already-bound dim — go through the
          // expression path so the binding stays consistent
          // "12,5" typed into a bound dim is a number, not a formula: normalise
          // the separator so the expression the document stores is dot-decimal
          // (ui/units.canonicalDecimal) instead of a syntax error.
          const err = label.commitExpr(canonicalDecimal(raw));
          if (err) {
            input.classList.add("input-error");
            input.title = err;
          }
          return; // success: refreshActive() rebuilds the labels
        }
        const val = unedited ? label.valueMm : parseField(raw, label.kind ?? "length");
        // lengths are magnitudes and must be positive; angles may be any finite
        // (signed) value; a signed distance may be either way round but not zero
        if (dimValueOk(val, label.kind ?? "length", label.signed)) label.commit(val);
        else revert();
      } else if (e.key === "Escape") revert();
    });
    input.addEventListener("blur", () => {
      // edit committed -> show() rebuilds anyway; keep a rejected expression
      // visible only while focused
      if (!input.classList.contains("input-error")) revert();
    });
  }

  private loop = () => {
    this.raf = requestAnimationFrame(this.loop);
    this.layout();
  };

  private layout() {
    if (!this.plane) return;
    // skip the per-label projection + DOM writes when the camera hasn't moved
    const cam = this.viewport.camera;
    const hash = camHash(cam);
    if (hash === this.lastCamHash) return;
    this.lastCamHash = hash;
    for (const l of this.labels) {
      this.plane.to3D(l.anchor.x, l.anchor.y, this.scratch);
      const p = this.viewport.projectToOverlay(this.scratch);
      // An anchor that has left the canvas gets no DOM write at all. The layer
      // is clipped, so the badge could only be drawn in half — and half a badge
      // is still a click target sitting over the panel next door, which is how
      // a click meant for the browser tree opened a dimension editor instead.
      const off = outsideRect(p);
      const editing = off ? l.el.querySelector("input") : null;
      if (off && !editing) {
        placeBadge(l, null);
        continue;
      }
      // The one exception is the badge being typed into. Hiding it would drop
      // the caret mid-keystroke; leaving it at the projected point parks it
      // outside the clip, where it still holds focus and still commits on
      // Enter while being invisible. So it is pinned to the edge instead — the
      // offset* read is a forced layout, but only for that one badge and only
      // while its anchor is off the canvas.
      const at = editing
        ? clampIntoRect(p, { width: l.el.offsetWidth || 0, height: l.el.offsetHeight || 0 })
        : p;
      placeBadge(l, `translate(${at.x}px, ${at.y}px) translate(-50%, -50%)`);
    }
  }
}
