// Interactive Fillet / Chamfer (MCAD-style): pick a solid edge, then grab a
// small arrow handle on that edge and drag it to set the radius (fillet) or
// setback (chamfer) — with a LIVE preview. Unlike Extrude, a fillet/chamfer
// can't be faked client-side (a real rounded/beveled edge needs build123d/OCCT),
// so the preview is sidecar-driven: the un-committed feature is appended to the
// tree via store.setPreview() and the normal rebuild pipeline renders it.
// Commit promotes it to a real feature (records undo); Esc clears + reverts.
//
// The same tool picks the PATH of a sweep along body edges ("sweep" kind, Doug:
// "select existing non-planar geometry edges for a sweep the same way you can
// for a bevel or fillet"). Same input snapshot, ghosts, click/Shift-click
// toggling, live preview and by:"match" commit; no arrow and no value, and
// one click takes the edge's one smooth run (tangentPath), not a blend chain.

import * as THREE from "three";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import type { EdgeRef } from "../viewport/edgeLines";
import type { EdgeHit } from "../viewport/picking";
import { BlendInputEdges } from "./blendInputEdges";
import { tangentChain, tangentPath } from "./tangentChain";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import type { Viewport } from "../viewport/viewport";
import type { DocumentStore, RebuildState } from "../document/store";
import type { Feature, RebuildResult, Selector } from "../types";
import { midMatchTol, polylineMid, edgeSelectorFrom } from "../viewport/edgeMatch";
import { authorMatches } from "./authorMatch";
import { DimInput } from "../sketch/dimInput";
import { featureErrorText } from "../geometry/featureErrorText";
import { setPrompt } from "../ui/prompt";
import { snap } from "../ui/units";
import { axisDragDistance } from "./manipulator";
import { HANDLE_IDLE, HANDLE_HOT } from "../viewport/colors3d";
import { t } from "../i18n";
import { choose } from "../ui/choice";

type Phase = "pick" | "drag";
type Kind = "fillet" | "chamfer" | "sweep";
/** What a sweep keeps of itself while its path is picked: everything but the
 *  path edges (and the id, which the tool owns). */
type SweepBase = Omit<Extract<Feature, { type: "sweep" }>, "id" | "pathEdges">;
type Vec3 = [number, number, number];

const Y_AXIS = new THREE.Vector3(0, 1, 0);
// Ghost member lines (edit mode): drawn on top of the live preview, where the
// member edges themselves have been consumed into rounded faces. Colors match
// the Highlighter's SELECT / ERROR tiers so the language stays consistent.
const GHOST_SELECT = 0xff7a3c;
const GHOST_ERROR = 0xe23b3b;

/** One member edge: its selector, the sharp-model polyline snapshot it was
 *  matched to (for drawing + screen-space hit tests), its ghost line, and the
 *  tangent-chain gesture it arrived with (chain members select/deselect as one
 *  unit — recorded at add time because the preview may consume the edges,
 *  making the chain unrecomputable from the displayed model). */
interface GhostEdge {
  sel: Selector;
  mid: Vec3;
  points: Vec3[];
  line: Line2;
  chain: number;
}

export class EdgeFeatureTool {
  active = false;
  private kind: Kind = "fillet";
  private sweepBase: SweepBase | null = null; // the sweep being given a path (kind "sweep")
  private phase: Phase = "pick";
  private anchor = new THREE.Vector3(); // arrow origin = edge midpoint
  private axis = new THREE.Vector3(1, 0, 0); // drag axis (unit), fixed for the drag
  private quat = new THREE.Quaternion(); // Y -> axis, for orienting the handle
  private tangent: THREE.Vector3 | null = null; // edge direction (null = pre-selection fallback)
  private value = 2; // radius / distance in mm
  private commitToken = 0; // bumped per commit; a stale reply is dropped
  private committing = false; // a commit is waiting for its by:"match" references
  private choosingOp = false; // a sweep's Join/Cut/New question is open
  private previewId = ""; // id shared by the live preview and the committed feature

  // --- membership (create AND edit): every selected edge is a ghost line —
  // drawn through the model (depthTest off) so inner/occluded members stay
  // visible, and click-toggleable in both modes. ---
  private ghosts: GhostEdge[] = []; // membership display + toggle targets
  // the edges this blend is made from — every pick, hover and chain walk reads
  // these, never the model on screen, which is the live preview (see
  // blendInputEdges.ts). Null until taken: at start, or in edit mode once the
  // rolled-back model arrives.
  private input: BlendInputEdges | null = null;
  private unmatchedSels: Selector[] = []; // saved selectors we couldn't visualize (kept for commit)
  private savedPath: Selector[] | null = null; // a re-opened sweep's path, in its saved order

  // --- edit mode (re-opening a committed fillet/chamfer) ---
  private editId: string | null = null; // committed feature id being edited
  private editValue: number | null = null; // the value it was saved with
  private awaitingRollback = false; // waiting for the rolled-back model build
  private unsubBuild: (() => void) | null = null;

  private gizmo: THREE.Group | null = null;
  private gizmoMat: THREE.MeshBasicMaterial | null = null;
  private hovering = false;
  private grabbing = false;
  private grabValue = 0; // value at grab start (relative drag)
  private grabProj = 0; // axis projection at grab start
  private downPos = { x: 0, y: 0 };
  private downOnGizmo = false;
  private raf = 0;

  // --- the prompt banner ---
  // The tool's own instruction line, kept so a kernel refusal (below) can be
  // shown OVER it and then cleared back to it.
  private basePrompt = "";
  private failureText: string | null = null; // last refusal reported, or null

  private dim = new DimInput();
  private onDone: ((id: string | null) => void) | null = null;

  private boundMove: (e: PointerEvent) => void;
  private boundDown: (e: PointerEvent) => void;
  private boundUp: (e: PointerEvent) => void;
  private boundKey: (e: KeyboardEvent) => void;
  // the pointer left the 3D view: no input edge is under it (the viewport
  // clears its own hover the same way; this tool paints its own)
  private boundLeave = () => this.hoverInput(null);
  private boundTick: () => void;

  constructor(
    private viewport: Viewport,
    private store: DocumentStore,
  ) {
    this.boundMove = (e) => this.onMove(e);
    this.boundDown = (e) => this.onDown(e);
    this.boundUp = (e) => this.onUp(e);
    this.boundKey = (e) => this.onKey(e);
    this.boundTick = () => this.tick();
  }

  /** Which feature the tool is making, for saying what is busy. */
  get toolKind(): Kind {
    return this.kind;
  }

  private get field() {
    return this.kind === "fillet"
      ? { name: "radius", label: t("feature.dim.radius") }
      : { name: "distance", label: t("feature.dim.distance") };
  }

  /** Show the tool's instruction line, remembering it: a kernel refusal is
   *  displayed over the top and this is what it clears back to. */
  private prompt(text: string) {
    this.basePrompt = text;
    setPrompt(this.failureText ?? text);
  }

  /** Say so when the kernel REFUSED the live preview.
   *
   *  main.ts suppresses the feature-error toast for the whole time a preview is
   *  live (a preview's failures usually resolve on commit or cancel), so a
   *  fillet/chamfer OCCT will not perform — "Failed creating a chamfer, try a
   *  smaller length value(s)", which it says for most edges of some bodies —
   *  left the UNCHANGED model on screen and said nothing at all. That is field
   *  report a0a76571: "the chamfer appears to have the same size regardless of
   *  the value I enter". Reported once per distinct message, from the build
   *  listener, so a preview that keeps failing states it once and not per frame.
   */
  private reportPreviewFailure(result: RebuildResult) {
    const err = (result.featureErrors ?? []).find((e) => e.feature_id === this.previewId);
    const text = err ? featureErrorText(err, result.bodies, this.store.document.features) : null;
    if (text === this.failureText) return;
    this.failureText = text;
    setPrompt(text ? t(`feature.edge.previewFailed.${this.kind}`, { text }) : this.basePrompt);
  }

  /** `sweep` is required with kind "sweep": the sweep (profile, operation)
   *  whose path the picked edges become. */
  start(kind: Kind, onDone: (id: string | null) => void, sweep?: SweepBase) {
    if (this.active) return;
    if (kind === "sweep" && !sweep) return;
    this.active = true;
    this.kind = kind;
    this.sweepBase = sweep ?? null;
    this.phase = "pick";
    this.onDone = onDone;
    this.tangent = null;
    this.previewId = ""; // no preview yet — nothing for a build to blame on us
    this.viewport.suspendPicking = true; // we drive our own edge-only picking
    this.snapshotInput(); // before any preview exists — this model IS the input
    const el = this.viewport.domElement;
    el.addEventListener("pointermove", this.boundMove);
    el.addEventListener("pointerdown", this.boundDown, true);
    el.addEventListener("pointerup", this.boundUp);
    el.addEventListener("pointerleave", this.boundLeave);
    window.addEventListener("keydown", this.boundKey, true);

    // pre-selection (Ctrl-click): skip the pick phase and go straight to the drag.
    // Not for a sweep: Sweep builds straight from a pre-selection (startSweep)
    // and only opens the picker when there is none.
    const pre = kind === "sweep" ? [] : this.viewport.selectedEdgeSelectors();
    if (pre.length) {
      this.beginDrag(pre, this.anchorFromSelectors(pre), null);
    } else {
      this.prompt(t(`feature.edge.pick.${kind}`));
    }

    // Subscribed after the pre-selection, so its replay of the current build
    // state already knows which phase the tool is in.
    this.unsubBuild = this.store.onBuild((s) => {
      if (this.phase === "pick") {
        this.followModel(s);
        return;
      }
      // A preview the kernel refuses has to say so — see reportPreviewFailure.
      if (s.building || !s.result) return;
      this.reportPreviewFailure(s.result);
    });
  }

  /** In the pick phase the model on screen IS the input, so the snapshot has
   *  to follow it. A build in flight is about to replace that model (the
   *  viewport only takes a settled build), so nothing is pickable until it
   *  lands: an edge picked off the outgoing model stores a point the new body
   *  may not have, and the edges the build adds were not pickable at all. */
  private followModel(s: RebuildState) {
    if (s.building) {
      if (!this.input) return; // progress ticks repeat this
      this.disposeInput();
      this.viewport.domElement.style.cursor = "default";
      this.viewport.requestRender();
      this.prompt(t("feature.edge.waitForBuild"));
      return;
    }
    // Still holding a snapshot means no build ran since it was taken (the
    // replay at subscribe, or a re-emit of the same build): it is current.
    if (this.input) return;
    this.snapshotInput();
    this.viewport.requestRender();
    this.prompt(t(`feature.edge.pick.${this.kind}`));
  }

  /** Re-open a committed fillet/chamfer for editing: the model rolls back to
   *  just before the feature (its member edges exist again), the saved edges
   *  show as orange ghost lines (click one to remove it, click any other edge
   *  to add it), the saved value seeds the input, and commit REPLACES the
   *  feature in place (same id, one undo step). Returns false when this
   *  feature can't be tool-edited (parameter-driven value, or selectors
   *  without a point) — the caller falls back to the inspector. */
  startEdit(featureId: string, onDone: (id: string | null) => void): boolean {
    if (this.active) return false;
    const f = this.store.document.features.find((x) => x.id === featureId);
    if (!f || (f.type !== "fillet" && f.type !== "chamfer" && f.type !== "sweep")) return false;
    let value = 0;
    let sels: Selector[];
    if (f.type === "sweep") {
      // A sweep's path edges re-open here; a sketch path or a helix has no
      // edges to pick and stays the inspector's.
      if (f.helixCircle || !f.pathEdges?.length) return false;
      sels = f.pathEdges;
    } else {
      const v = f.type === "fillet" ? f.radius : f.distance;
      const field = f.type === "fillet" ? "radius" : "distance";
      if (typeof v !== "number" || this.store.isParamBound({ kind: "feature", feature: f.id, field }))
        return false; // parameter-driven value — inspector's job
      value = v;
      sels = Array.isArray(f.edges) ? f.edges : [f.edges];
    }
    if (!sels.length) return false;
    // A face an older version's "Re-pick face" stored among the edges is no edge
    // and has no ghost to click away, so it is left out here: the build refuses
    // it (geom_select._refuse_a_face_pick), and this edit is the way out.
    sels = sels.filter((s) => s.kind !== "face");
    if (!sels.every((s) => selectorPoint(s))) return false; // structural selectors — can't re-anchor

    this.active = true;
    this.kind = f.type;
    if (f.type === "sweep") {
      const { id: _id, pathEdges: _edges, ...base } = f;
      this.sweepBase = base;
      this.savedPath = sels;
    }
    this.phase = "drag";
    this.onDone = onDone;
    this.tangent = null;
    this.editId = featureId;
    this.previewId = featureId; // keep the SAME id through preview and commit
    this.value = value;
    this.editValue = value;
    this.unmatchedSels = [];
    this.awaitingRollback = true;

    this.viewport.suspendPicking = true;
    const el = this.viewport.domElement;
    el.addEventListener("pointermove", this.boundMove);
    el.addEventListener("pointerdown", this.boundDown, true);
    el.addEventListener("pointerup", this.boundUp);
    el.addEventListener("pointerleave", this.boundLeave);
    window.addEventListener("keydown", this.boundKey, true);
    this.prompt(t("feature.rollingBack"));

    // Roll the model to just before the feature; the roll-back build shows the
    // sharp member edges, which we snapshot as ghosts before pushing the live
    // preview back on top of them. A build already in flight when the edit
    // opens settles FIRST, with the older document (the feature still in it),
    // so the roll-back is told apart by its epoch, read before it is asked for.
    const from = this.store.buildEpoch;
    this.store.beginEditPreview(featureId);
    this.unsubBuild = this.store.onBuild((s) => {
      if (s.building || !s.result) return;
      if (this.awaitingRollback) {
        if (this.store.buildEpoch === from) return;
        this.awaitingRollback = false;
        this.snapshotInput(); // the rolled-back model: the edges before this feature
        this.seedGhosts(sels);
        if (this.kind === "sweep") this.findUnseenPath();
        this.enterEditUI();
        if (sels.length) this.pushPreview();
        else this.afterMembershipChange(); // only a stray face was saved: ask for edges
      } else if (this.editId) {
        this.reportPreviewFailure(s.result);
        this.recolorGhostsFromDiagnostics(s.result.diagnostics);
      }
    });
    return true;
  }

  /** Match each saved selector to a rendered sharp edge and build its ghost.
   *  Selectors that don't match (stale midpoint) are kept for commit but have
   *  no visual — the sidecar still resolves them by nearest at build time. */
  private seedGhosts(sels: Selector[]) {
    for (const sel of sels) {
      const mid = selectorPoint(sel);
      if (!mid) {
        this.unmatchedSels.push(sel);
        continue;
      }
      const line = this.input?.byMid(mid) ?? this.byFingerprint(sel);
      if (line) this.addGhost(sel, line.points as Vec3[]);
      else this.unmatchedSels.push(sel);
    }
  }

  /** A sweep's path picks that seedGhosts could not place: an upstream edit
   *  moved the rim (a taller box raises every top edge), and a curved edge
   *  cannot be found again from its saved midpoint here. Ask the sidecar what
   *  each one resolves to on the rolled-back model, the same resolution the
   *  build makes, and draw it on the edge with that midpoint, so the picker
   *  shows the path the sweep ACTUALLY follows whether or not the saved
   *  references have been refreshed yet. The pick keeps its own selector;
   *  only where it is drawn comes from the answer. */
  private findUnseenPath() {
    const editId = this.editId;
    const pending = this.unmatchedSels.filter(
      (s): s is Selector & { body: string } => s.kind === "edge" && typeof (s as { body?: string }).body === "string");
    if (!editId || !pending.length) return;
    const ask = this.store.queryReferences?.(
      pending.map((sel) => ({ kind: "edge" as const, body: sel.body, sel })), editId);
    if (!ask) return;
    void ask.then((results) => {
      if (!this.active || this.editId !== editId || !this.input) return; // closed or moved on
      for (const r of results) {
        const sel = pending[r.index];
        const got = r.ok && r.entities.length === 1 ? r.entities[0]!.sel : null;
        if (!sel || !got || got.kind !== "edge" || got.by !== "match") continue;
        const line = this.input.byMid(got.fp.mid as Vec3);
        if (!line || !this.unmatchedSels.includes(sel)) continue;
        const mid = polylineMid(line.points as Vec3[]);
        if (mid && this.ghosts.some((g) => Math.hypot(g.mid[0] - mid[0], g.mid[1] - mid[1], g.mid[2] - mid[2]) < 1e-6)) continue;
        this.unmatchedSels = this.unmatchedSels.filter((x) => x !== sel);
        this.addGhost(sel, line.points as Vec3[]);
      }
      this.viewport.requestRender();
    }, () => {}); // unreachable sidecar: the picks stay unseen, and still commit
  }

  /** A saved by:"match" edge whose midpoint no longer lies within the matching
   *  tolerance because an upstream dimension moved it: find it again by what
   *  the fingerprint says it is (a parallel straight edge of the same length),
   *  nearest first. Only a clear winner counts: with two candidates nearly as
   *  near the edge stays unseen (still committed, the sidecar resolves it). */
  private byFingerprint(sel: Selector): EdgeRef | null {
    if (sel.kind !== "edge" || sel.by !== "match" || !this.input) return null;
    const fp = sel.fp;
    const reach = Math.max(midMatchTol(this.input.diag), Math.min(10, 0.25 * (fp.length ?? 0)));
    const found: { ref: EdgeRef; d: number }[] = [];
    for (const ref of this.input.refs) {
      const pts = ref.points as Vec3[];
      const m = polylineMid(pts);
      const a = pts[0];
      const b = pts[pts.length - 1];
      if (!m || !a || !b) continue;
      const d = Math.hypot(m[0] - fp.mid[0], m[1] - fp.mid[1], m[2] - fp.mid[2]);
      if (d > reach) continue;
      const chord = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      if (fp.curve === "line") {
        if (chord < 1e-9) continue;
        const dot = Math.abs(
          ((b[0] - a[0]) * fp.dir[0] + (b[1] - a[1]) * fp.dir[1] + (b[2] - a[2]) * fp.dir[2]) / chord,
        );
        if (dot < 0.995) continue; // not parallel
        if (fp.length != null && Math.abs(chord - fp.length) > Math.max(1, 0.1 * fp.length)) continue;
      } else {
        continue; // curved edges: a midpoint shift alone cannot tell which arc it was
      }
      found.push({ ref, d });
    }
    found.sort((x, y) => x.d - y.d);
    const first = found[0];
    if (!first) return null;
    const second = found[1];
    if (second && second.d < 2 * first.d + 0.25) return null;
    return first.ref;
  }

  /** Freeze the model's visible edges as this blend's input and draw them as
   *  the pickable set (in place of emphasizeEdges, which would light up the
   *  preview's generated edges too). */
  private snapshotInput() {
    this.disposeInput();
    this.input = new BlendInputEdges(this.viewport.visibleEdgeLines());
    this.viewport.addEdgeOverlay(this.input.draws);
  }

  private disposeInput() {
    if (!this.input) return;
    for (const d of this.input.draws) this.viewport.removeFromScene(d.object);
    this.input.dispose();
    this.input = null;
  }

  /** The input edge under the cursor (see snapshotInput), or null. */
  private pickInput(clientX: number, clientY: number): EdgeHit | null {
    return this.input ? this.viewport.pickEdgeOn(clientX, clientY, this.input.draws) : null;
  }

  private hoverInput(edge: EdgeRef | null) {
    this.input?.hover(edge);
    this.viewport.requestRender();
  }

  private chainCounter = 0; // one id per add gesture (chain toggles as a unit)

  private addGhost(sel: Selector, points: Vec3[], chain?: number) {
    const mid = polylineMid(points);
    if (!mid) return; // an edge always has points; nothing to ghost otherwise
    const geo = new LineGeometry();
    const flat: number[] = [];
    for (const p of points) flat.push(p[0], p[1], p[2]);
    geo.setPositions(flat);
    const el = this.viewport.domElement;
    const mat = new LineMaterial({
      color: GHOST_SELECT,
      linewidth: 3.5,
      worldUnits: false,
      depthTest: false,
      transparent: true,
    });
    mat.resolution.set(el.clientWidth, el.clientHeight);
    const line = new Line2(geo, mat);
    line.renderOrder = 998;
    this.viewport.addToScene(line);
    this.ghosts.push({ sel, mid, points, line, chain: chain ?? ++this.chainCounter });
  }

  private removeGhost(g: GhostEdge) {
    this.ghosts = this.ghosts.filter((x) => x !== g);
    this.viewport.removeFromScene(g.line);
    g.line.geometry.dispose();
    (g.line.material as LineMaterial).dispose();
  }

  private disposeGhosts() {
    for (const g of [...this.ghosts]) this.removeGhost(g);
    this.unmatchedSels = [];
  }

  /** Screen-space hit test against the ghost polylines (Line2 raycast is
   *  finicky with tool-owned materials; a projected-point distance check is
   *  robust and cheap at ghost counts). Tests distance to each SEGMENT, not
   *  just the sample points — a straight edge tessellates as exactly its two
   *  endpoints, so a point-only test left its entire visible middle (the
   *  natural place to click a long edge) unhittable. */
  private ghostAt(clientX: number, clientY: number): GhostEdge | null {
    for (const g of this.ghosts) {
      const screen = g.points.map((p) => this.viewport.projectToScreen(new THREE.Vector3(p[0], p[1], p[2])));
      if (screen.length < 2) {
        if (screen.some((s) => Math.hypot(s.x - clientX, s.y - clientY) < 8)) return g;
        continue;
      }
      for (let i = 0; i < screen.length - 1; i++) {
        const a = screen[i];
        const b = screen[i + 1];
        if (a && b && distToSegment(clientX, clientY, a, b) < 8) return g;
      }
    }
    return null;
  }

  /** The edges one click adds: a blend's whole G1 chain, held to its flat
   *  loop (field report 77f004a6), or a sweep path's one run of edges, which
   *  may leave any plane (tangentChain.ts). */
  private chainFrom(start: EdgeRef): EdgeRef[] {
    const all = this.input?.refs ?? [];
    const diag = this.input?.diag ?? 100;
    return this.kind === "sweep" ? tangentPath(start, all, diag) : tangentChain(start, all, diag);
  }

  /** Add an edge AND its tangent chain as ghosts (skipping already-ghosted).
   *  The whole gesture shares one chain id, so it deselects as one unit. */
  private addWithChain(line: EdgeRef) {
    const chainId = ++this.chainCounter;
    for (const l of this.chainFrom(line)) {
      const pts = l.points as Vec3[];
      const sel = edgeSelectorFrom({ points: pts, body: l.body });
      if (!sel) continue;
      const mid = sel.point;
      if (this.ghosts.some((g) => Math.hypot(g.mid[0] - mid[0], g.mid[1] - mid[1], g.mid[2] - mid[2]) < 1e-6)) continue;
      this.addGhost(sel, pts, chainId);
    }
  }

  /** Add exactly this edge, no tangent chain — the Shift-click escape hatch
   *  from auto-expansion (field report 77f004a6), for a legitimate 3D chain
   *  the plane guard above is too strict for, or just to pick one edge out
   *  of a loop on purpose. Still its own chain id (of one), so a later
   *  click on this ghost alone removes it, same as any other member. */
  private addSingle(line: EdgeRef) {
    const pts = line.points as Vec3[];
    const sel = edgeSelectorFrom({ points: pts, body: line.body });
    if (!sel) return;
    const mid = sel.point;
    if (this.ghosts.some((g) => Math.hypot(g.mid[0] - mid[0], g.mid[1] - mid[1], g.mid[2] - mid[2]) < 1e-6)) return;
    this.addGhost(sel, pts);
  }

  /** Remove a ghost AND everything added in the same gesture (its chain id) —
   *  recorded at add time, so removal works even after the live preview has
   *  consumed the chain's edges in the displayed model. */
  private removeWithChain(g: GhostEdge) {
    for (const ghost of [...this.ghosts]) {
      if (ghost.chain === g.chain) this.removeGhost(ghost);
    }
  }

  /** Mount the drag-phase UI (gizmo + value input) anchored to the current
   *  member set, seeded with the saved value. */
  private enterEditUI() {
    if (this.kind === "sweep") {
      this.prompt(t("feature.edge.editPrompt.sweep"));
      return; // no arrow and no value: the path is all there is to edit
    }
    const sels = this.currentSelectors();
    this.anchor.copy(this.anchorFromSelectors(sels));
    this.tangent = this.tangentFromGhosts();
    this.axis.copy(this.computeAxis());
    this.quat.setFromUnitVectors(Y_AXIS, this.axis);
    this.buildGizmo();
    this.dim.show([{ ...this.field, kind: "length" }], () => this.commit(), () => this.cancel());
    const s = this.viewport.projectToScreen(this.anchor);
    this.dim.position(s.x, s.y);
    this.dim.updateFromCursor({ [this.field.name]: this.value });
    this.prompt(t(`feature.edge.editPrompt.${this.kind}`));
    if (!this.raf) this.raf = requestAnimationFrame(this.boundTick);
  }

  /** The full member selector set (ghosted + unmatched saved selectors). */
  private currentSelectors(): Selector[] {
    const all = [...this.unmatchedSels, ...this.ghosts.map((g) => g.sel)];
    const saved = this.savedPath;
    if (this.kind !== "sweep" || !saved) return all;
    // A re-opened path commits in the order it was saved, picks added since
    // after it: placing the picks on screen (some at once, some after the
    // sidecar answers) must not reorder the document.
    const rank = (sel: Selector) => {
      const i = saved.indexOf(sel);
      return i < 0 ? saved.length : i;
    };
    return all.map((sel, k) => ({ sel, k })).sort((a, b) => rank(a.sel) - rank(b.sel) || a.k - b.k).map((x) => x.sel);
  }

  /** Route the live preview to the right store channel: edit mode replaces the
   *  committed feature at its timeline position; create mode appends. */
  private pushPreview() {
    const feature = this.buildFeature();
    if (this.editId) this.store.setEditPreview(feature);
    else this.store.setPreview(feature);
  }

  /** Paint ghosts red when the sidecar's failure probe names their edge (the
   *  edgeOpFailed diagnostic carries the failed edges' midpoints). */
  private recolorGhostsFromDiagnostics(diags: import("../types").ResolveDiag[] | undefined) {
    const entry = diags?.find(
      (d) => d.kind === "edgeOpFailed" && d.feature_id === this.previewId && d.failed?.length,
    );
    const bb = this.store.buildState.result?.bbox;
    const diag = bb
      ? Math.hypot(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2])
      : 100;
    const tol = midMatchTol(diag);
    for (const g of this.ghosts) {
      const failed = !!entry?.failed?.some(
        (e) => Math.hypot(e.mid[0] - g.mid[0], e.mid[1] - g.mid[1], e.mid[2] - g.mid[2]) <= tol,
      );
      (g.line.material as LineMaterial).color.set(failed ? GHOST_ERROR : GHOST_SELECT);
    }
    this.viewport.requestRender();
  }

  private onMove(e: PointerEvent) {
    if (this.committing || this.choosingOp) return; // the confirmed inputs are frozen while the references are read
    if (this.phase === "pick") {
      const hit = this.pickInput(e.clientX, e.clientY);
      this.hoverInput(hit?.edge ?? null);
      this.viewport.domElement.style.cursor = hit ? "pointer" : "default";
      return;
    }
    if (this.grabbing) {
      const proj = axisDragDistance(this.viewport, e.clientX, e.clientY, this.anchor, this.axis);
      // snap to a clean step that scales with zoom (5/1/0.5/0.1mm), so the
      // radius/distance reads as a round number rather than 0.3425.
      const raw = this.grabValue + (proj - this.grabProj);
      const step = this.viewport.snapStep(this.anchor, e.ctrlKey || e.metaKey);
      const stepped = Math.max(step, snap(raw, step));
      if (stepped === this.value) return; // same step — don't re-trigger an OCCT rebuild
      this.value = stepped;
      this.dim.updateFromCursor({ [this.field.name]: this.value });
      this.pushPreview();
      return;
    }
    // idle: highlight the handle when hovered so it reads as grabbable
    this.hovering = this.hitGizmo(e.clientX, e.clientY);
    if (!this.hovering) {
      // ghosts and bare edges are toggle targets in BOTH modes — show it
      const g = this.ghostAt(e.clientX, e.clientY);
      const hit = g ? null : this.pickInput(e.clientX, e.clientY);
      this.hoverInput(hit?.edge ?? null);
      this.viewport.domElement.style.cursor = g || hit ? "pointer" : "default";
      return;
    }
    this.hoverInput(null);
    this.viewport.domElement.style.cursor = "grab";
  }

  private onDown(e: PointerEvent) {
    if (e.button !== 0 || this.choosingOp) return;
    if (this.committing) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (this.phase === "pick") {
      const hit = this.pickInput(e.clientX, e.clientY);
      if (!hit) return; // missed an edge — let the click orbit
      e.preventDefault();
      e.stopImmediatePropagation();
      const pts = hit.edge.points;
      const { mid, tan } = midAndTangent(pts);
      this.beginDrag([hit.selector], mid, tan, hit.edge, !e.shiftKey);
      return;
    }
    // drag phase: grabbing the handle scrubs; a clean click elsewhere commits
    this.downPos = { x: e.clientX, y: e.clientY };
    this.downOnGizmo = this.hitGizmo(e.clientX, e.clientY);
    if (this.downOnGizmo) {
      e.preventDefault();
      e.stopImmediatePropagation(); // don't let the camera orbit while dragging the handle
      this.grabbing = true;
      this.grabValue = this.value;
      this.grabProj = axisDragDistance(this.viewport, e.clientX, e.clientY, this.anchor, this.axis);
      // Grabbing the handle is as deliberate a statement of the value as typing
      // one, so hand the box back to cursor tracking — otherwise it sits frozen
      // at the typed or seeded figure while the geometry moves under it, and the
      // arrow "does not display in the input field the distance manually pushed
      // or pulled ... which makes the arrow effectively useless" (field report
      // 215db097). Typing re-locks it on the next keystroke.
      this.dim.unlock(this.field.name);
      this.viewport.domElement.style.cursor = "grabbing";
      return;
    }
    // click toggles membership in BOTH modes — a ghost hit removes that edge,
    // a bare-edge hit adds it (its tangent chain, unless Shift is held — see
    // addSingle). Either way this press is a toggle, not the
    // commit-on-clean-click gesture (downOnGizmo doubles as that latch).
    const g = this.ghostAt(e.clientX, e.clientY);
    if (g) {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.removeWithChain(g);
      this.afterMembershipChange();
      this.downOnGizmo = true;
      return;
    }
    const hit = this.pickInput(e.clientX, e.clientY);
    if (hit) {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.hoverInput(null);
      if (e.shiftKey) this.addSingle(hit.edge);
      else this.addWithChain(hit.edge);
      this.afterMembershipChange();
      this.downOnGizmo = true;
      return;
    }
    // empty-space press: leave it to camera-controls; commit decided on pointerup
  }

  private onUp(e: PointerEvent) {
    if (e.button !== 0 || this.phase !== "drag" || this.committing || this.choosingOp) return;
    if (this.grabbing) {
      this.grabbing = false;
      this.viewport.domElement.style.cursor = this.hovering ? "grab" : "default";
      return;
    }
    // a clean click on empty space (no orbit drag) commits
    const moved =
      Math.abs(e.clientX - this.downPos.x) > 3 || Math.abs(e.clientY - this.downPos.y) > 3;
    if (!this.downOnGizmo && !moved) this.commit();
  }

  private onKey(e: KeyboardEvent) {
    if (this.choosingOp) return; // the question owns Enter and Esc
    if (e.key === "Escape") this.cancel();
    // A sweep path has no value box to take the Enter, so the tool does. With
    // nothing picked yet it only says so: Esc is the way out.
    else if (e.key === "Enter" && this.kind === "sweep" && !this.committing) {
      e.preventDefault();
      if (this.phase === "drag") this.commit();
      else this.prompt(t("feature.edge.noEdges"));
    }
  }

  private beginDrag(
    edges: Selector[],
    anchor: THREE.Vector3,
    tangent: THREE.Vector3 | null,
    chainSource?: EdgeRef,
    expandChain = true,
  ) {
    // Every member gets a ghost line (visible through the model) and stays
    // click-toggleable. A direct pick expands across its tangent chain
    // unless the first click was Shift-held (expandChain false — addSingle);
    // a pre-selection expands each matched member's chain the same way
    // (unmatched selectors still commit, just without a visual).
    if (chainSource) {
      if (expandChain) this.addWithChain(chainSource);
      else this.addSingle(chainSource);
    } else {
      this.seedGhosts(edges);
      for (const g of [...this.ghosts]) {
        const line = this.input?.byMid(g.mid);
        if (line) this.addWithChain(line);
      }
    }
    if (this.kind === "sweep") {
      // the path's members, and nothing to drag: straight to the preview
      this.phase = "drag";
      this.previewId = this.store.nextId();
      this.hoverInput(null);
      this.afterMembershipChange();
      return;
    }
    this.anchor.copy(anchor);
    // A pre-selection (Ctrl-click, no chainSource) arrives with tangent=null —
    // the caller has no single picked edge to derive it from — so fall back
    // to the same ghost-averaging enterEditUI/afterMembershipChange use,
    // rather than leaving the axis pinned to the camera-right fallback for
    // the whole drag (the pre-selection entry point to this same "stuck
    // axis" bug, 194fcda1).
    this.tangent = tangent ?? this.tangentFromGhosts();
    this.phase = "drag";
    this.value = this.kind === "fillet" ? 2 : 1;
    this.previewId = this.store.nextId();
    this.axis.copy(this.computeAxis());
    this.quat.setFromUnitVectors(Y_AXIS, this.axis);
    // the input edges stay drawn: more can be clicked into the set mid-drag
    this.hoverInput(null);
    this.buildGizmo();
    this.dim.show([{ ...this.field, kind: "length" }], () => this.commit(), () => this.cancel());
    const s = this.viewport.projectToScreen(this.anchor);
    this.dim.position(s.x, s.y);
    this.dim.updateFromCursor({ [this.field.name]: this.value });
    this.prompt(t(`feature.edge.dragPrompt.${this.field.name}`));
    this.pushPreview();
    this.tick(); // place the handle now, not a frame late (see SectionTool.start)
  }

  /** keep the handle a constant on-screen size + oriented, and keep a typed value
   *  previewing live (the pointer may be still while the user types). */
  private tick() {
    if (this.phase === "drag" && this.gizmo) {
      const k = this.viewport.pixelWorldSize(this.anchor);
      this.gizmo.position.copy(this.anchor);
      this.gizmo.quaternion.copy(this.quat);
      this.gizmo.scale.setScalar(k);
      this.gizmoMat?.color.set(this.hovering || this.grabbing ? HANDLE_HOT : HANDLE_IDLE);
      const s = this.viewport.projectToScreen(this.anchor);
      this.dim.position(s.x, s.y);
      if (!this.committing && !this.grabbing && this.dim.isUserDriven(this.field.name)) {
        const v = this.dim.getValue(this.field.name);
        // Clamp FIRST and compare against the clamped figure. The guard used to
        // test the raw typed number and store a clamped one, so any entry below
        // the floor — "0", the first keystroke of "0.5", or a negative — stayed
        // different from the stored value forever and fired a full sidecar
        // rebuild EVERY FRAME for as long as that text sat in the box: a build
        // chip that never cleared, and an undo whose rebuild was immediately
        // superseded by the next preview push.
        const next = v == null ? null : Math.max(0.001, v);
        if (next != null && Math.abs(next - this.value) > 1e-6) {
          this.value = next;
          this.pushPreview();
        }
      }
      this.raf = requestAnimationFrame(this.boundTick);
    }
  }

  /** Drag axis: perpendicular to the edge and lying in the screen plane, so the
   *  handle sits clear of the edge. Falls back to the camera's right vector when
   *  there's no tangent (pre-selection) or the edge points at the camera. */
  private computeAxis(): THREE.Vector3 {
    const fwd = this.viewport.camera.getWorldDirection(new THREE.Vector3());
    if (this.tangent) {
      const perp = this.tangent.clone().cross(fwd);
      if (perp.lengthSq() > 1e-6) return perp.normalize();
    }
    return new THREE.Vector3().setFromMatrixColumn(this.viewport.camera.matrixWorld, 0).normalize();
  }

  /** A small arrow built in pixel units; tick() scales it to constant screen size.
   *  depthTest off + high renderOrder so it's always visible and grabbable. */
  private buildGizmo() {
    const mat = new THREE.MeshBasicMaterial({ color: HANDLE_IDLE, depthTest: false, depthWrite: false });
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(1.6, 1.6, 34, 12), mat);
    shaft.position.y = 6 + 17; // gap off the edge + half the shaft length
    const head = new THREE.Mesh(new THREE.ConeGeometry(5, 13, 18), mat);
    head.position.y = 6 + 34 + 6.5;
    const g = new THREE.Group();
    g.add(shaft, head);
    g.renderOrder = 999;
    shaft.renderOrder = 999;
    head.renderOrder = 999;
    this.gizmoMat = mat;
    this.gizmo = g;
    this.viewport.addToScene(g);
  }

  private hitGizmo(x: number, y: number): boolean {
    if (!this.gizmo) return false;
    const ray = this.viewport.rayFrom(x, y);
    return ray.intersectObjects(this.gizmo.children, false).length > 0;
  }

  /** Re-anchor the gizmo/input to the new member set and refresh the preview.
   *  With zero members the preview drops back to the bare model (a fillet with
   *  no edges would just error every rebuild). */
  private afterMembershipChange() {
    const sels = this.currentSelectors();
    const mode = this.editId ? "editing" : "creating";
    if (sels.length && this.kind === "sweep") {
      this.pushPreview();
      this.prompt(t(`feature.edge.members.${mode}.sweep`, { count: sels.length }));
    } else if (sels.length) {
      this.anchor.copy(this.anchorFromSelectors(sels));
      this.tangent = this.tangentFromGhosts();
      this.axis.copy(this.computeAxis());
      this.quat.setFromUnitVectors(Y_AXIS, this.axis);
      this.pushPreview();
      this.prompt(t(`feature.edge.members.${mode}.${this.kind}`, { count: sels.length }));
    } else {
      if (this.editId) this.store.setEditPreview(null);
      else this.store.setPreview(null);
      this.prompt(t("feature.edge.noEdges"));
    }
  }

  private buildFeature(sels: Selector[] = this.currentSelectors(), value: number = this.value): Feature {
    // 1 um rounding drops drag noise; an edit that left the value alone keeps
    // the saved number (a 1/32" radius re-opened in inches came back 0.794)
    if (this.kind === "sweep" && this.sweepBase) {
      return { ...this.sweepBase, id: this.previewId, type: "sweep", pathEdges: sels } as Feature;
    }
    const v = value === this.editValue ? value : Math.round(value * 1000) / 1000;
    const edges = sels.length === 1 && sels[0] ? sels[0] : sels;
    return this.kind === "fillet"
      ? { id: this.previewId, type: "fillet", edges, radius: v }
      : { id: this.previewId, type: "chamfer", edges, distance: v };
  }

  /** `opConfirmed`: a sweep's Join/Cut/New has been answered (askSweepOperation). */
  private commit(opConfirmed = false) {
    if (this.phase !== "drag") return this.cancel();
    // a second confirm while the references are being read must not re-read the
    // box: the feature is the inputs the user confirmed the first time
    if (this.committing || this.choosingOp) return;
    if (this.kind !== "sweep") {
      // A typo is refused, never replaced by the last dragged radius: that
      // committed a different fillet than the one on screen, typo and all.
      const typed = this.dim.readTyped(this.field.name);
      if (typed.kind === "unreadable") {
        setPrompt(t("feature.badNumber"));
        return;
      }
      const v = typed.kind === "value" ? typed.value : this.value;
      // Zero (or less) is nothing to make. Say so and stay: closing the tool
      // on it read as "nothing happened" (Press/Pull's rule).
      if (v < 1e-3) {
        setPrompt(t("feature.nothingToCommit"));
        return;
      }
      this.value = v;
    }
    if (this.currentSelectors().length === 0) {
      this.prompt(t("feature.edge.noEdges"));
      return; // deleting is an explicit timeline action, not an implicit empty commit
    }
    if (this.kind === "sweep" && !opConfirmed) return this.askSweepOperation();
    // Store the edges as by:"match" fingerprints authored by the sidecar off
    // the model as it is now, not as the raw click points: a point re-binds to
    // a different edge in silence after an upstream edit. The point stays the
    // fallback when nothing can be authored (authorMatches is fail-open).
    const sels = this.currentSelectors();
    const confirmed = this.value; // snapshot: later input is ignored while the read is out
    const ask = authorMatches(
      this.store,
      sels.map((sel) => ({ kind: "edge" as const, body: sel.body, sel })),
      this.editId,
    );
    if (!ask) {
      this.finishCommit(this.buildFeature(sels, confirmed));
      return;
    }
    this.committing = true;
    const token = ++this.commitToken;
    this.prompt(t("feature.extrude.panel.reading"));
    void ask.then((authored) => {
      if (!this.committing || token !== this.commitToken) return; // cancelled while reading
      this.committing = false;
      this.finishCommit(this.buildFeature(authored, confirmed));
    });
  }

  /** Join, Cut or New Body for a sweep along edges, asked the way the helix
   *  sweep asks it, with the operation the sweep has now first, so Enter keeps
   *  it: Join for a new sweep (a rib on the part the edges belong to), the
   *  saved one when re-opened, which is also how an existing sweep is switched.
   *  Answering commits; closing the question goes back to picking edges. */
  private askSweepOperation() {
    const base = this.sweepBase;
    if (!base) return;
    const ops = [
      { value: "join" as const, label: t("feature.op.join"), hint: t("feature.starters.solidOp.joinHint") },
      { value: "cut" as const, label: t("feature.op.cut"), hint: t("feature.starters.solidOp.cutHint") },
      { value: "new" as const, label: t("feature.op.newBody"), hint: t("feature.starters.solidOp.newHint") },
    ];
    ops.sort((a, b) => (a.value === base.operation ? -1 : b.value === base.operation ? 1 : 0));
    this.choosingOp = true;
    void choose(t("feature.edge.sweepOpTitle"), ops).then((op) => {
      this.choosingOp = false;
      if (!this.active || !this.sweepBase) return; // the tool ended meanwhile
      if (!op) {
        this.prompt(this.basePrompt);
        return;
      }
      this.sweepBase = { ...this.sweepBase, operation: op };
      this.commit(true);
    });
  }

  private finishCommit(feature: Feature) {
    if (this.editId) {
      const id = this.editId;
      this.store.endEditPreview(false); // replaceFeature triggers the rebuild
      this.store.replaceFeature(id, feature);
    } else {
      this.store.setPreview(null);
      this.store.addFeature(feature);
    }
    this.cleanup();
    this.onDone?.(feature.id);
  }

  cancel() {
    if (this.editId) this.store.endEditPreview();
    else this.store.setPreview(null);
    this.cleanup();
    this.onDone?.(null);
  }

  private cleanup() {
    const el = this.viewport.domElement;
    el.removeEventListener("pointermove", this.boundMove);
    el.removeEventListener("pointerdown", this.boundDown, true);
    el.removeEventListener("pointerup", this.boundUp);
    el.removeEventListener("pointerleave", this.boundLeave);
    window.removeEventListener("keydown", this.boundKey, true);
    el.style.cursor = "default";
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.dim.hide();
    this.disposeGizmo();
    this.disposeGhosts();
    this.unsubBuild?.();
    this.unsubBuild = null;
    this.editId = null;
    this.editValue = null;
    this.sweepBase = null;
    this.savedPath = null;
    this.awaitingRollback = false;
    this.basePrompt = "";
    this.failureText = null;
    this.disposeInput();
    this.viewport.clearHover();
    this.viewport.suspendPicking = false;
    this.active = false;
    this.committing = false;
    this.choosingOp = false;
    this.grabbing = false;
    this.hovering = false;
    setPrompt(null);
  }

  private disposeGizmo() {
    if (!this.gizmo) return;
    this.viewport.removeFromScene(this.gizmo);
    for (const child of this.gizmo.children) {
      if (child instanceof THREE.Mesh) child.geometry.dispose();
    }
    this.gizmoMat?.dispose();
    this.gizmo = null;
    this.gizmoMat = null;
  }

  /** Anchor for a pre-selection: average the selector points (nearest selectors
   *  carry their edge midpoint), else fall back to the model's bbox centre. */
  private anchorFromSelectors(sels: Selector[]): THREE.Vector3 {
    const acc = new THREE.Vector3();
    let n = 0;
    for (const s of sels) {
      const p = selectorPoint(s);
      if (p) {
        acc.add(new THREE.Vector3(p[0], p[1], p[2]));
        n++;
      }
    }
    if (n > 0) return acc.multiplyScalar(1 / n);
    const bb = this.store.buildState.result?.bbox;
    if (bb) {
      return new THREE.Vector3(
        (bb.min[0] + bb.max[0]) / 2,
        (bb.min[1] + bb.max[1]) / 2,
        (bb.min[2] + bb.max[2]) / 2,
      );
    }
    return acc;
  }

  /** Average unit tangent across the current ghost members, the same
   *  geometry-anchored direction CREATE mode's direct-pick beginDrag seeds
   *  from a single edge (midAndTangent) — lets computeAxis() take its
   *  edge-aware branch instead of always falling back to the camera's right
   *  vector. A chain's tangent direction (first point -> last point) is
   *  arbitrary per edge, so each is flipped to agree with the running total
   *  before adding; otherwise two anti-parallel-but-parallel edges would
   *  cancel out. A ghost whose matched chord is degenerate (coincident
   *  first/last point — midAndTangent's own null) carries no direction and
   *  is skipped rather than folded in as a fake axis: averaging in a made-up
   *  direction is worse than omitting it, and in the proven case (194fcda1)
   *  landed the drag axis 90° from where the mouse motion actually is.
   *  Returns null (computeAxis's own camera-right fallback) with no ghosts,
   *  no ghost with a usable tangent, or a degenerate average. */
  private tangentFromGhosts(): THREE.Vector3 | null {
    const acc = new THREE.Vector3();
    for (const g of this.ghosts) {
      const { tan } = midAndTangent(g.points);
      if (!tan) continue;
      if (acc.lengthSq() > 1e-9 && acc.dot(tan) < 0) tan.negate();
      acc.add(tan);
    }
    return acc.lengthSq() > 1e-6 ? acc.normalize() : null;
  }
}

/** Where a saved edge selector sits, for re-opening it: a point pick's point,
 *  or a by:"match" fingerprint's midpoint. Null for the structural forms. */
function selectorPoint(sel: Selector): Vec3 | null {
  if ("point" in sel) return sel.point as Vec3;
  if (sel.kind === "edge" && sel.by === "match") return sel.fp.mid;
  return null;
}

/** distance from (x,y) to the nearest point on segment a-b, in screen px */
function distToSegment(x: number, y: number, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq < 1e-9 ? 0 : Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / lenSq));
  return Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy));
}

/** midpoint + unit tangent (first→last) of an edge polyline. tan is null when
 *  the chord is degenerate (coincident first/last points — a mismatched or
 *  not-yet-resolved edge) — that's "no direction data", not a direction, and
 *  must never be papered over with a made-up axis: a caller that treats it as
 *  real can land a drag axis 90° from the one its math and the user's mouse
 *  motion are aligned with (194fcda1). */
function midAndTangent(pts: [number, number, number][]): {
  mid: THREE.Vector3;
  tan: THREE.Vector3 | null;
} {
  const m = polylineMid(pts);
  const a = pts[0];
  const b = pts[pts.length - 1];
  if (!a || !b || !m) return { mid: new THREE.Vector3(), tan: null };
  const tan = new THREE.Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  if (tan.lengthSq() < 1e-9) return { mid: new THREE.Vector3(m[0], m[1], m[2]), tan: null };
  tan.normalize();
  return { mid: new THREE.Vector3(m[0], m[1], m[2]), tan };
}
