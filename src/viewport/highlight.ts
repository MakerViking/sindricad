// Highlighting without post-processing: edges recolor their own span of their
// body's shared instance-color buffer; faces recolor their own vertex-color
// range (per-face tessellation keeps each face's vertices distinct, so this
// only tints the one face).
//
// Edges are held by EdgeRef, not by a THREE object — a ref is stable for the
// life of its body, so Set membership works exactly as it did with Line2.

import * as THREE from "three";
import { bodyOfFace, edgeObjects, type BodyMesh, type ModelView } from "./render";
import type { EdgeRef } from "./edgeLines";
import * as C from "./colors3d";

// Values live in ./colors3d; the rationale for each stays here, next to the
// code that paints with it.
const EDGE_BASE = new THREE.Color(C.EDGE_IDLE);
const HOVER = new THREE.Color(C.EDGE_HOVER); // pale hot amber (under cursor)
// molten amber for SELECTED (the Forge accent) — distinct from the paler hover
// and the muted-ember "pickable" emphasis; reads as forged/locked-in.
const SELECT = new THREE.Color(C.SELECT);
// ERROR: the edge a fillet/chamfer failed on. Highest paint precedence — hover
// and select must never overwrite it, or the "which edge is the problem" signal
// disappears the moment the user mouses over it.
const ERROR = new THREE.Color(C.ERROR);

/** Recolor one edge through the merged object that draws it. */
function paint(e: EdgeRef, color: THREE.Color) {
  e.draw.setColor(e.slot, color);
}

export class Highlighter {
  private hoveredEdge: EdgeRef | null = null;
  private hoveredFace: number | null = null;
  private selectedEdges = new Set<EdgeRef>();
  private selectedFaces = new Set<number>();
  private selectedBodies = new Set<string>();
  private errorEdges = new Set<EdgeRef>();
  // idle (un-hovered, un-selected) edge color. Raised to a visible "selectable"
  // tint while the fillet/chamfer edge tool is active so you can SEE every edge.
  private edgeBase = EDGE_BASE.clone();

  /** Something else wrote colours since the hover was last painted, so the
   *  hovered entity may no longer look hovered. See setHover. */
  private hoverStale = false;

  constructor(private view: ModelView) {}

  /** body id -> BodyMesh, built once on first use.
   *
   *  Both paint paths used a linear `this.view.bodies.find(...)` per call, which
   *  on an imported assembly's few thousand bodies is a scan per painted body —
   *  and selection paints in loops. Safe to cache with no invalidation because
   *  viewport.setModel() builds a fresh ModelView AND a fresh Highlighter
   *  together, so `view` never changes under an instance. */
  private byId: Map<string, BodyMesh> | null = null;

  private bodyById(bodyId: string): BodyMesh | undefined {
    if (!this.byId) {
      this.byId = new Map();
      for (const b of this.view.bodies) this.byId.set(b.id, b);
    }
    return this.byId.get(bodyId);
  }

  /** Set the idle edge color and repaint every idle edge to it. */
  setEdgeBase(color: THREE.Color) {
    this.edgeBase.copy(color);
    // one whole-buffer write per body rather than one upload per edge — this
    // fires on every fillet/chamfer tool activation, over every edge in the model
    const skip = (e: EdgeRef) =>
      e === this.hoveredEdge || this.selectedEdges.has(e) || this.errorEdges.has(e);
    for (const draw of edgeObjects(this.view)) draw.setColorAll(this.edgeBase, skip);
  }

  /** Paint these edges as ERRORS (red), replacing any previous error set.
   *  Precedence: error > select > hover — the error tint survives hover and
   *  selection toggles until the set is replaced (each rebuild re-derives it
   *  from the latest diagnostics, so it clears naturally when fixed). */
  setErrorEdges(lines: EdgeRef[]) {
    this.hoverStale = true;
    const next = new Set(lines);
    for (const e of this.errorEdges) {
      if (next.has(e)) continue;
      // no longer failing — restore whatever tier it belongs to now
      const c = this.selectedEdges.has(e) ? SELECT : e === this.hoveredEdge ? HOVER : this.edgeBase;
      paint(e, c);
    }
    this.errorEdges = next;
    for (const e of this.errorEdges) paint(e, ERROR);
  }

  hoverEdge(line: EdgeRef | null) {
    if (this.hoveredEdge === line) return;
    if (
      this.hoveredEdge &&
      !this.selectedEdges.has(this.hoveredEdge) &&
      !this.errorEdges.has(this.hoveredEdge)
    ) {
      paint(this.hoveredEdge, this.edgeBase);
    }
    this.hoveredEdge = line;
    if (line && !this.selectedEdges.has(line) && !this.errorEdges.has(line)) {
      paint(line, HOVER);
    }
  }

  hoverFace(faceId: number | null) {
    if (this.hoveredFace === faceId) return;
    if (this.hoveredFace != null && !this.selectedFaces.has(this.hoveredFace)) {
      // A face of a SELECTED body goes back to the selection colour, not its
      // base. Restoring the base wiped the body's highlight one face at a time
      // as the pointer crossed it, which also showed a newly assigned body
      // colour face by face instead of all at once.
      const body = bodyOfFace(this.view, this.hoveredFace);
      if (body && this.selectedBodies.has(body.id)) this.paintFace(this.hoveredFace, SELECT);
      else this.restoreFace(this.hoveredFace);
    }
    this.hoveredFace = faceId;
    if (faceId != null && !this.selectedFaces.has(faceId)) {
      this.paintFace(faceId, HOVER);
    }
  }

  /** Hover exactly this entity (null for none). Runs on every pointer move, and
   *  most moves stay on the same face: clearing and repainting it rewrote and
   *  re-uploaded its colours twice per move for no change on screen. A selection
   *  or base-colour repaint in between may have painted over the hover, so then
   *  it is painted again. */
  setHover(hit: { kind: "edge"; edge: EdgeRef } | { kind: "face"; faceId: number } | null) {
    const edge = hit?.kind === "edge" ? hit.edge : null;
    const face = hit?.kind === "face" ? hit.faceId : null;
    if (this.hoverStale) this.clearHover();
    this.hoverStale = false;
    this.hoverEdge(edge);
    this.hoverFace(face);
  }

  clearHover() {
    this.hoverEdge(null);
    this.hoverFace(null);
  }

  toggleSelectEdge(line: EdgeRef) {
    this.hoverStale = true;
    // membership always updates; the visible tint only changes when the edge
    // isn't in the error set (error paint has top precedence).
    if (this.selectedEdges.has(line)) {
      this.selectedEdges.delete(line);
      if (!this.errorEdges.has(line)) paint(line, this.edgeBase);
    } else {
      this.selectedEdges.add(line);
      if (!this.errorEdges.has(line)) paint(line, SELECT);
    }
  }

  toggleSelectFace(faceId: number) {
    this.hoverStale = true;
    if (this.selectedFaces.has(faceId)) {
      this.selectedFaces.delete(faceId);
      this.restoreFace(faceId);
    } else {
      this.selectedFaces.add(faceId);
      this.paintFace(faceId, SELECT);
    }
  }

  /** Take out of the selection, and out of the hover, every face and edge of a
   *  body that is not shown. Returns the faces it took out, or null when the
   *  selection did not change (an edge alone gives an empty list).
   *
   *  The eye toggle keeps this Highlighter (setModel's visibility-only path),
   *  so a face selected before its body was hidden stayed selected with
   *  nothing on screen to show it, and Delete then removed it on the hidden
   *  body. What is not drawn is not pickable; it is not selected either.
   *  Whole-body selections stay: the Browser row still shows those. */
  dropHidden(): number[] | null {
    const hidden = (bodyId: string | undefined) => bodyId !== undefined && this.bodyById(bodyId)?.mesh.visible === false;
    const faceHidden = (faceId: number) => bodyOfFace(this.view, faceId)?.mesh.visible === false;
    if (this.hoveredFace != null && faceHidden(this.hoveredFace)) this.hoverFace(null);
    if (this.hoveredEdge && hidden(this.hoveredEdge.body)) this.hoverEdge(null);
    let changed = false;
    const faces: number[] = [];
    // toggling repaints as it removes, so the body is its own colours when it
    // is shown again
    for (const f of [...this.selectedFaces]) {
      if (!faceHidden(f)) continue;
      this.toggleSelectFace(f);
      faces.push(f);
      changed = true;
    }
    for (const e of [...this.selectedEdges]) {
      if (!hidden(e.body)) continue;
      this.toggleSelectEdge(e);
      changed = true;
    }
    return changed ? faces : null;
  }

  /** the currently selected edge lines (for pre-selected fillet/chamfer). */
  getSelectedEdges(): EdgeRef[] {
    return [...this.selectedEdges];
  }

  /** the currently selected face ids (for pre-selected press/pull). */
  getSelectedFaces(): number[] {
    return [...this.selectedFaces];
  }

  clearSelection() {
    this.hoverStale = true;
    for (const e of this.selectedEdges) {
      if (!this.errorEdges.has(e)) paint(e, this.edgeBase);
    }
    for (const f of this.selectedFaces) this.restoreFace(f);
    this.selectedEdges.clear();
    this.selectedFaces.clear();
  }

  // --- whole-body selection (Bodies selection mode) ---------------------------

  toggleSelectBody(bodyId: string) {
    this.hoverStale = true;
    if (this.selectedBodies.has(bodyId)) {
      this.selectedBodies.delete(bodyId);
      this.restoreBody(bodyId);
    } else {
      this.selectedBodies.add(bodyId);
      this.paintBody(bodyId, SELECT);
    }
  }

  /** select exactly this body (clearing any other body selection). */
  selectOnlyBody(bodyId: string) {
    this.clearBodySelection();
    this.toggleSelectBody(bodyId);
  }

  getSelectedBodies(): string[] {
    return [...this.selectedBodies];
  }

  clearBodySelection() {
    this.hoverStale = true;
    for (const id of this.selectedBodies) this.restoreBody(id);
    this.selectedBodies.clear();
  }

  /** paint every vertex of the body's own (already-isolated) buffer. A body's
   *  geometry holds only its own vertices now, so "the whole body" IS the
   *  whole buffer — no faceId-range scan needed (unlike paintFace below, this
   *  never needs to scope to a sub-range within a shared buffer). */
  private paintBody(bodyId: string, color: THREE.Color) {
    const body = this.bodyById(bodyId);
    if (!body) return;
    const colorAttr = body.mesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    if (!colorAttr) return;
    for (let v = 0; v < colorAttr.count; v++) colorAttr.setXYZ(v, color.r, color.g, color.b);
    this.uploadRange(colorAttr, [0, colorAttr.count - 1]);
  }

  private paintFace(faceId: number, color: THREE.Color) {
    const body = bodyOfFace(this.view, faceId);
    const tris = body?.faceTriangles.get(faceId);
    if (!body || !tris) return;
    const colorAttr = body.mesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    const index = body.mesh.geometry.getIndex();
    if (!colorAttr || !index) return;
    const range = this.forEachVertex(tris, index, (v) => {
      colorAttr.setXYZ(v, color.r, color.g, color.b);
    });
    if (range) this.uploadRange(colorAttr, range);
  }

  /** Restore one face's live color to its current base (BASE_COLOR, or the
   *  component/draft analysis color if an analysis is active). */
  private restoreFace(faceId: number) {
    const body = bodyOfFace(this.view, faceId);
    const tris = body?.faceTriangles.get(faceId);
    if (!body || !tris) return;
    const colorAttr = body.mesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    const index = body.mesh.geometry.getIndex();
    if (!colorAttr || !index) return;
    const base = body.baseColors;
    const range = this.forEachVertex(tris, index, (v) => {
      const r = base[v * 3], g = base[v * 3 + 1], b = base[v * 3 + 2];
      if (r !== undefined && g !== undefined && b !== undefined) colorAttr.setXYZ(v, r, g, b);
    });
    if (range) this.uploadRange(colorAttr, range);
  }

  /** Restore every face of a body to its base color (the whole buffer — see
   *  paintBody's note on why no range scan is needed here). */
  private restoreBody(bodyId: string) {
    const body = this.bodyById(bodyId);
    if (!body) return;
    const colorAttr = body.mesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    if (!colorAttr) return;
    const base = body.baseColors;
    for (let v = 0; v < colorAttr.count; v++) {
      const r = base[v * 3], g = base[v * 3 + 1], b = base[v * 3 + 2];
      if (r !== undefined && g !== undefined && b !== undefined) colorAttr.setXYZ(v, r, g, b);
    }
    this.uploadRange(colorAttr, [0, colorAttr.count - 1]);
    // A face still selected on this body keeps its paint. The body's paint
    // covered it and the base colours above wiped it, so it stayed SELECTED
    // but unlit: Split Body paints its targets as the body selection and now
    // leaves a face it did not use selected, and the next Press/Pull would
    // act on a face nothing showed.
    for (const f of this.selectedFaces) if (body.faceTriangles.has(f)) this.paintFace(f, SELECT);
  }

  /** Run `fn` over every vertex of the given triangle indices, returning the
   *  touched [minVertex, maxVertex] span (or null if `tris` was empty). */
  private forEachVertex(
    tris: number[],
    index: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
    fn: (v: number) => void,
  ): [number, number] | null {
    let lo = Infinity, hi = -Infinity;
    for (const t of tris) {
      for (let k = 0; k < 3; k++) {
        const v = index.getX(t * 3 + k);
        fn(v);
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    return lo <= hi ? [lo, hi] : null;
  }

  /** Scope the GPU upload of a color-attribute edit to the touched vertex span
   *  (in vertex indices, inclusive) instead of re-uploading the whole buffer. */
  private uploadRange(attr: THREE.BufferAttribute, [lo, hi]: [number, number]) {
    attr.addUpdateRange(lo * 3, (hi - lo + 1) * 3);
    attr.needsUpdate = true;
  }

  /** Set the per-face base color (component / draft analysis) and repaint every
   *  non-selected face to it. Selected faces keep their highlight but their base
   *  updates so they restore correctly on deselect. Pass `() => BASE_COLOR` to
   *  clear an analysis. Body selections re-apply on top afterward. Loops every
   *  body's own buffer (faceIds are globally unique, so the same faceId never
   *  reappears in two bodies — each body only ever repaints its own faces). */
  setBase(colorOf: (faceId: number) => THREE.Color, only?: Iterable<BodyMesh>) {
    this.hoverStale = true;
    const cache = new Map<number, THREE.Color>();
    // `only` restricts the repaint to the bodies given. A progressive load paints
    // each chunk's bodies as they arrive; without the restriction every chunk
    // would re-upload the WHOLE model's vertex colours (0.39 s at 3,071 bodies),
    // turning an O(model) job into O(chunks x model).
    for (const body of only ?? this.view.bodies) {
      const colorAttr = body.mesh.geometry.getAttribute("color") as THREE.BufferAttribute;
      const index = body.mesh.geometry.getIndex();
      if (!colorAttr || !index) continue;
      const ids = body.faceIds;
      const base = body.baseColors;
      for (let t = 0; t < ids.length; t++) {
        const fid = ids[t];
        if (fid === undefined) continue;
        let col = cache.get(fid);
        if (!col) {
          col = colorOf(fid);
          cache.set(fid, col);
        }
        const selected = this.selectedFaces.has(fid);
        for (let k = 0; k < 3; k++) {
          const v = index.getX(t * 3 + k);
          base[v * 3] = col.r;
          base[v * 3 + 1] = col.g;
          base[v * 3 + 2] = col.b;
          if (!selected) colorAttr.setXYZ(v, col.r, col.g, col.b);
        }
      }
      // This is a full-buffer rewrite (every face), not a scoped one — clear any
      // pending partial ranges a prior paintFace/paintBody left queued so the
      // renderer does a full upload here instead of replaying a stale sub-range.
      colorAttr.clearUpdateRanges();
      colorAttr.needsUpdate = true;
    }
    // whole-body selections paint on top of the base — re-apply them
    for (const id of this.selectedBodies) this.paintBody(id, SELECT);
  }
}
