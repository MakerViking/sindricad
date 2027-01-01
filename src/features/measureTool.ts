// Measure (Inspect): click a face or edge to read its size, or a second one to
// read the distance between them. While aiming, whatever would be picked lights
// up under the cursor. Between two picks the tool reports the TRUE SHORTEST
// distance (min over vertex↔triangle both ways + segment↔segment — exact for
// planar faces / straight edges at any tessellation), draws a marker line
// between the closest pair, and lists the closest-approach ΔX/ΔY/ΔZ + angle.
// Computed from the tessellated model: instant, no rebuild round-trip.
//
// The triangles are chords, so on anything round that instant answer is a little
// off (a hole's rim reads short, its wall reads small). It is marked "≈", and
// the kernel's own area, length, radius and centre replace it as soon as the
// sidecar answers. The shortest distance has no kernel query yet, so against
// curved geometry it keeps its "≈".

import * as THREE from "three";
import type { EdgeRef } from "../viewport/edgeLines";
import type { Viewport } from "../viewport/viewport";
import type { Hit } from "../viewport/picking";
import { setPrompt } from "../ui/prompt";
import { getUnit, toDisplay, fmtNumber, fmtLength, fieldText } from "../ui/units";
import { esc } from "../ui/escape";
import { isImeComposing } from "../ui/focus";
import { edgeSelectorFrom, polylineMid } from "../viewport/edgeMatch";
import type { EdgeFingerprint, FaceFingerprint, Selector } from "../types";
import type { DocumentStore } from "../document/store";
import { t } from "../i18n";

type Probe =
  | { kind: "face"; faceId: number; point: THREE.Vector3; dir: THREE.Vector3; area: number; fp?: FaceFingerprint }
  | { kind: "edge"; line: EdgeRef; point: THREE.Vector3; dir: THREE.Vector3; length: number; fp?: EdgeFingerprint }
  // A point on an imported scan. A scan is ONE face of up to millions of
  // triangles, so it can never be a face probe: closestPair would walk every
  // one of them against the other probe. A point is what you measure a scan by.
  | { kind: "point"; point: THREE.Vector3; dir: THREE.Vector3 };

/** The closest pair of points between two probes, and how far apart they are. */
interface Near { d: number; pa: THREE.Vector3; pb: THREE.Vector3 }

/** The kernel's size may differ from the triangles' by this much (relative) and
 *  still be the same face or edge. Chords take off a few percent at most; a
 *  neighbour that won the lookup instead is usually further out than that. */
const SAME_SIZE = 0.1;

/** Geometry soup for shortest-distance: triangles (faces only), segments, points. */
interface Soup {
  tris: THREE.Triangle[];
  segs: [THREE.Vector3, THREE.Vector3][];
  pts: THREE.Vector3[];
}

export class MeasureTool {
  active = false;
  private probes: Probe[] = [];
  /** closestPair of the two probes: kept, because a kernel answer redraws the
   *  readout and the pair walk is far too slow to repeat for that. */
  private near: Near | null = null;
  private panel: HTMLDivElement | null = null;
  private onDone: (() => void) | null = null;
  private boundDown: (e: PointerEvent) => void;
  private boundMove: (e: PointerEvent) => void;
  private boundKey: (e: KeyboardEvent) => void;

  constructor(
    private viewport: Viewport,
    private store: Pick<DocumentStore, "queryReferences" | "screenIsCurrent" | "buildEpoch">,
  ) {
    this.boundDown = (e) => this.onDown(e);
    this.boundMove = (e) => this.onMove(e);
    this.boundKey = (e) => this.onKey(e);
  }

  start(onDone?: () => void) {
    if (this.active) return;
    this.active = true;
    this.onDone = onDone ?? null;
    this.probes = [];
    this.near = null;
    this.viewport.suspendPicking = true;
    this.viewport.clearSelection();
    const el = this.viewport.domElement;
    el.addEventListener("pointerdown", this.boundDown, true);
    el.addEventListener("pointermove", this.boundMove, true);
    window.addEventListener("keydown", this.boundKey, true);
    this.buildPanel();
    this.update();
    setPrompt(t("feature.measure.prompt"));
  }

  /** Start measuring with the first probe already picked (right-click →
   *  "Measure from here"): same as start() + one click on `hit`. */
  startWith(hit: Hit, onDone?: () => void) {
    if (this.active) return;
    this.start(onDone);
    const probe = this.toProbe(hit);
    if (!probe) return;
    this.addProbe(probe);
    setPrompt(t("feature.measure.promptSecond"));
  }

  private addProbe(probe: Probe) {
    this.probes.push(probe);
    const [a, b] = this.probes;
    if (a && b) this.near = this.closestPair(a, b);
    this.highlight();
    this.update();
    this.refine(probe);
  }

  /** Ask the sidecar what the picked face or edge really measures, and redraw
   *  with that. Anything short of a sure answer (no body, a model that has moved
   *  on, a refused or implausible lookup, no sidecar) leaves the "≈" readout. */
  private refine(probe: Probe) {
    if (probe.kind === "point" || isStraightEdge(probe)) return; // exact already
    // The sidecar answers about the document. While the screen shows another
    // model (a build pending, cancelled or failed), that is not this pick, and
    // asking would also run the very rebuild the user cancelled.
    if (!this.store.screenIsCurrent) return;
    let body: string | null | undefined;
    let sel: Selector | undefined;
    if (probe.kind === "face") {
      // The middle of the face rather than the click: a click near a border can
      // sit closer to the neighbour than to this face, whose chords run a little
      // off the true surface.
      const { x, y, z } = probe.point;
      body = this.viewport.faceIdToBodyId(probe.faceId);
      sel = { kind: "face", by: "nearest", point: [x, y, z] };
    } else {
      body = probe.line.body;
      sel = edgeSelectorFrom(probe.line);
    }
    if (!body || !sel) return;
    const epoch = this.store.buildEpoch;
    const ask = this.store.queryReferences([{ kind: probe.kind, body, sel }], null);
    void ask?.then((res) => {
      if (!this.probes.includes(probe) || this.store.buildEpoch !== epoch) return;
      const got = res[0]?.ok ? res[0].entities[0]?.sel : undefined;
      if (got?.by !== "match") return;
      if (probe.kind === "face" && got.kind === "face" && sameSize(got.fp.area, probe.area)) probe.fp = got.fp;
      else if (probe.kind === "edge" && got.kind === "edge" && sameSize(got.fp.length, probe.length)) probe.fp = got.fp;
      else return;
      this.update();
    }, () => {}); // sidecar unreachable: the approximate readout stands
  }

  private onMove(e: PointerEvent) {
    // live aiming feedback: light up exactly what a click would pick
    this.viewport.hoverEntity(this.viewport.pickEntity(e.clientX, e.clientY));
  }

  private onDown(e: PointerEvent) {
    if (e.button !== 0) return;
    const hit = this.viewport.pickEntity(e.clientX, e.clientY);
    // pickEntity never returns a scan (it has no B-rep face), so a scan is
    // probed here, as a point.
    const onScan = hit ? null : this.viewport.scanPointAt(e.clientX, e.clientY);
    if (!hit && !onScan) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const probe = hit
      ? this.toProbe(hit)
      : { kind: "point" as const, point: onScan!, dir: new THREE.Vector3(0, 0, 1) };
    if (!probe) return;
    if (this.probes.length >= 2) {
      this.probes = []; // a 3rd pick starts fresh
      this.near = null;
      this.viewport.setMeasureMarker(null);
    }
    this.addProbe(probe);
  }

  private onKey(e: KeyboardEvent) {
    // Window-level and capture-phase: it also sees the Escape that cancels an
    // IME conversion in a field open behind the readout. That one is the input
    // method's, not ours — exiting on it loses the picks and the typing.
    if (isImeComposing(e)) return;
    if (e.key === "Escape") this.stop();
  }

  private toProbe(hit: Hit): Probe | null {
    if (hit.kind === "face") {
      const m = this.viewport.measureFace(hit.faceId);
      return { kind: "face", faceId: hit.faceId, point: m.centroid, dir: m.normal, area: m.area };
    }
    const raw = hit.edge.points;
    const pts = raw.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
    let length = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i], b = pts[i - 1];
      if (a && b) length += a.distanceTo(b);
    }
    // the same arc-length midpoint edge selectors use, so the measure readout
    // and a fillet pick report the same point on the edge
    const m = polylineMid(raw);
    const mid = m ? new THREE.Vector3(m[0], m[1], m[2]) : undefined;
    const first = pts[0], last = pts[pts.length - 1];
    if (!mid || !first || !last) return null;
    const dir = last.clone().sub(first).normalize();
    return { kind: "edge", line: hit.edge, point: mid, dir, length };
  }

  private soupOf(p: Probe): Soup {
    if (p.kind === "point") {
      // a zero-length segment, so segment↔segment covers point↔edge and
      // point↔point with no extra case (closestOnSegments handles degenerate)
      return { tris: [], segs: [[p.point, p.point]], pts: [p.point] };
    }
    if (p.kind === "face") {
      const tris = this.viewport.faceTriangles(p.faceId);
      const segs: [THREE.Vector3, THREE.Vector3][] = [];
      const pts: THREE.Vector3[] = [];
      for (const t of tris) {
        segs.push([t.a, t.b], [t.b, t.c], [t.c, t.a]);
        pts.push(t.a, t.b, t.c);
      }
      return { tris, segs, pts };
    }
    const pts = p.line.points.map(
      (q) => new THREE.Vector3(q[0], q[1], q[2]),
    );
    const segs: [THREE.Vector3, THREE.Vector3][] = [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      if (a && b) segs.push([a, b]);
    }
    return { tris: [], segs, pts };
  }

  /** True shortest distance between two probes: min over vertex↔triangle (both
   *  directions) and segment↔segment. Exact for planar faces and straight
   *  edges; a fine-tessellation approximation on curved geometry. */
  private closestPair(a: Probe, b: Probe): Near {
    const A = this.soupOf(a);
    const B = this.soupOf(b);
    let best = { d: Infinity, pa: a.point.clone(), pb: b.point.clone() };
    const tmp = new THREE.Vector3();

    const ptsVsTris = (pts: THREE.Vector3[], tris: THREE.Triangle[], flip: boolean) => {
      for (const p of pts) {
        for (const t of tris) {
          t.closestPointToPoint(p, tmp);
          const d = p.distanceTo(tmp);
          if (d < best.d) {
            best = flip
              ? { d, pa: tmp.clone(), pb: p.clone() }
              : { d, pa: p.clone(), pb: tmp.clone() };
          }
        }
      }
    };
    ptsVsTris(A.pts, B.tris, false);
    ptsVsTris(B.pts, A.tris, true);

    for (const [p1, q1] of A.segs) {
      for (const [p2, q2] of B.segs) {
        const [sa, sb] = closestOnSegments(p1, q1, p2, q2);
        const d = sa.distanceTo(sb);
        if (d < best.d) best = { d, pa: sa, pb: sb };
      }
    }
    return best;
  }

  /** Is the tessellated shortest distance the true one? Yes between shapes the
   *  triangles reproduce exactly, and across the gap between a flat face and
   *  something level with it, where the outline plays no part. Touching at a
   *  corner both meshes have is a true zero too: mesh corners lie on the shape. */
  private distanceIsExact(a: Probe, b: Probe, near: Near): boolean {
    if (this.isFaceted(a) && this.isFaceted(b)) return true;
    const tol = 1e-5 + 1e-6 * near.pa.length(); // mesh vertices are 32-bit floats
    if (near.d < tol && [a, b].every((p) => this.soupOf(p).pts.some((q) => q.distanceTo(near.pa) < tol))) return true;
    const gap = near.pb.clone().sub(near.pa);
    return near.d > 1e-6 && (spansFlatGap(a, b, gap) || spansFlatGap(b, a, gap));
  }

  /** Nothing round about it: a point, a straight edge, or a flat face with only
   *  straight edges round it. */
  private isFaceted(p: Probe): boolean {
    if (p.kind === "point") return true;
    if (p.kind === "edge") return isStraightEdge(p);
    if (!planeNormal(p)) return false;
    // Proved from the outline of the triangles: every stretch of it has to run
    // along a straight edge. Looking for curved edges instead would miss one the
    // viewer does not draw (a seam between two coplanar faces).
    const body = this.viewport.faceIdToBodyId(p.faceId);
    const straight = this.viewport.visibleEdgeLines()
      .filter((e) => e.body === body && e.points.length === 2)
      .map((e) => new THREE.Line3(new THREE.Vector3(...e.points[0]!), new THREE.Vector3(...e.points[1]!)));
    const q = new THREE.Vector3();
    const on = (l: THREE.Line3, v: THREE.Vector3) =>
      l.closestPointToPoint(v, true, q).distanceTo(v) < 1e-3 + 1e-6 * v.length(); // mesh vertices are 32-bit floats
    return outline(this.viewport.faceTriangles(p.faceId))
      .every(([u, v]) => straight.some((l) => on(l, u) && on(l, v)));
  }

  private highlight() {
    const faceIds = this.probes.filter((p) => p.kind === "face").map((p) => (p as { faceId: number }).faceId);
    const lines = this.probes.filter((p) => p.kind === "edge").map((p) => (p as { line: EdgeRef }).line);
    this.viewport.measureHighlight(faceIds, lines);
  }

  private buildPanel() {
    const p = document.createElement("div");
    p.className = "measure-panel";
    document.body.appendChild(p);
    this.panel = p;
  }

  private update() {
    if (!this.panel) return;
    const unit = getUnit();
    const f = toDisplay(1); // display units per mm (area uses f²)
    // Measurements are read by a person, so the number follows the locale
    // (fmtNumber) while the unit abbreviation never does. Ungrouped: a measured
    // length is a value the user goes on to type into a field.
    const L = fmtLength; // to the unit's own precision: four decimals in inches
    const A = (mm2: number) => `${fmtNumber(mm2 * f * f)} ${unit}²`;
    const xyz = (v: THREE.Vector3) => `${fieldText(v.x)}, ${fieldText(v.y)}, ${fieldText(v.z)}`;

    const rows: [string, string][] = [];
    const [a, b] = this.probes;
    if (!a) {
      rows.push(["", t("feature.measure.pick")]);
    } else if (!b) {
      const sure = isExact(a);
      if (a.kind === "face") rows.push([t("feature.measure.area"), about(sure, A(a.fp?.area ?? a.area))]);
      else if (a.kind === "edge") rows.push([t("feature.measure.length"), about(sure, L(a.fp?.length ?? a.length))]);
      // a cylinder, a sphere, a circle or an arc
      const radius = a.kind === "point" ? undefined : a.fp?.radius;
      if (radius != null) {
        rows.push([t("feature.measure.diameter"), L(radius * 2)]);
        rows.push([t("feature.measure.radius"), L(radius)]);
      }
      const at = exactPoint(a);
      rows.push([t("feature.measure.at"), about(!!at, xyz(at ?? a.point))]);
    } else {
      const near = (this.near ??= this.closestPair(a, b));
      const delta = near.pb.clone().sub(near.pa);
      const sure = this.distanceIsExact(a, b, near);
      rows.push([t("feature.measure.distance"), about(sure, L(near.d))]);
      rows.push([t("feature.measure.delta"), about(sure, xyz(delta))]);
      const ca = exactCentre(a), cb = exactCentre(b);
      rows.push([t("feature.measure.centers"), about(!!ca && !!cb, L((ca ?? a.point).distanceTo(cb ?? b.point)))]);
      // A point has no direction, so there is no angle to report against one.
      if (a.kind !== "point" && b.kind !== "point") {
        const ang = THREE.MathUtils.radToDeg(a.dir.angleTo(b.dir));
        rows.push([t("feature.measure.angle"), `${fmtNumber(ang)}°`]);
      }
      this.viewport.setMeasureMarker(near.pa, near.pb);
    }

    this.panel.innerHTML =
      `<div class="measure-title" data-i18n="tool.measure">${esc(t("tool.measure"))}</div>` +
      rows
        .map(
          ([k, v]) =>
            `<div class="measure-row"><span class="measure-k">${esc(k)}</span><span class="measure-v">${esc(v)}</span></div>`,
        )
        .join("") +
      `<div class="measure-hint" data-i18n="feature.measure.escToExit">${esc(t("feature.measure.escToExit"))}</div>`;
  }

  stop() {
    if (!this.active) return;
    const el = this.viewport.domElement;
    el.removeEventListener("pointerdown", this.boundDown, true);
    el.removeEventListener("pointermove", this.boundMove, true);
    window.removeEventListener("keydown", this.boundKey, true);
    this.panel?.remove();
    this.panel = null;
    this.viewport.setMeasureMarker(null);
    this.viewport.hoverEntity(null);
    this.viewport.clearSelection();
    this.viewport.suspendPicking = false;
    this.active = false;
    this.probes = [];
    this.near = null;
    setPrompt(null);
    const done = this.onDone;
    this.onDone = null;
    done?.();
  }
}

const about = (exact: boolean, text: string) => (exact ? text : `≈ ${text}`);

function sameSize(kernel: number | undefined, mesh: number): boolean {
  return kernel != null && Math.abs(kernel - mesh) <= SAME_SIZE * Math.max(kernel, mesh);
}

/** The tessellator sends a straight edge as its two endpoints and samples
 *  everything else, so two points ARE the edge. */
function isStraightEdge(p: Probe): boolean {
  return p.kind === "edge" && p.line.points.length === 2;
}

/** Are this probe's own numbers the true ones, rather than the triangles'? */
function isExact(p: Probe): boolean {
  return p.kind === "point" || isStraightEdge(p) || !!p.fp;
}

/** The sides of a face's triangles that no second triangle shares. */
function outline(tris: THREE.Triangle[]): [THREE.Vector3, THREE.Vector3][] {
  const open = new Map<string, [THREE.Vector3, THREE.Vector3]>();
  const at = (v: THREE.Vector3) => `${v.x},${v.y},${v.z}`;
  for (const t of tris) {
    for (const [u, v] of [[t.a, t.b], [t.b, t.c], [t.c, t.a]] as const) {
      const key = [at(u), at(v)].sort().join(" ");
      if (!open.delete(key)) open.set(key, [u, v]);
    }
  }
  return [...open.values()];
}

/** Unit normal of a face the kernel says is flat, else null. */
function planeNormal(p: Probe): THREE.Vector3 | null {
  return p.kind === "face" && p.fp?.surface === "plane" ? new THREE.Vector3(...p.fp.normal) : null;
}

/** Where the probe is: the middle of an edge, the centroid of a flat face. A
 *  curved face has no such point to be exact about (null). */
function exactPoint(p: Probe): THREE.Vector3 | null {
  if (p.kind === "point" || isStraightEdge(p)) return p.point;
  if (p.kind === "edge") return p.fp ? new THREE.Vector3(...p.fp.mid) : null;
  return planeNormal(p) && p.fp ? new THREE.Vector3(...p.fp.centroid) : null;
}

/** What "Centers" measures to: the centre of a circle or arc, not the point
 *  halfway along it, so two hole rims of different size read their spacing. */
function exactCentre(p: Probe): THREE.Vector3 | null {
  if (p.kind === "edge" && p.fp?.center) return new THREE.Vector3(...p.fp.center);
  return exactPoint(p);
}

/** `flat` is a flat face, `gap` runs straight out of it, and `other` is level
 *  with it all along: then the distance is the one between the two levels. */
function spansFlatGap(flat: Probe, other: Probe, gap: THREE.Vector3): boolean {
  const n = planeNormal(flat);
  if (!n || Math.abs(gap.dot(n)) < gap.length() * (1 - 1e-8)) return false;
  if (other.kind === "point") return true;
  if (other.kind === "edge") return isStraightEdge(other) && Math.abs(other.dir.dot(n)) < 1e-6;
  const m = planeNormal(other);
  return !!m && Math.abs(m.dot(n)) > 1 - 1e-10;
}

/** Closest points between segments [p1,q1] and [p2,q2] (Ericson, Real-Time
 *  Collision Detection §5.1.9), robust for parallel/degenerate segments. */
function closestOnSegments(
  p1: THREE.Vector3,
  q1: THREE.Vector3,
  p2: THREE.Vector3,
  q2: THREE.Vector3,
): [THREE.Vector3, THREE.Vector3] {
  const d1 = q1.clone().sub(p1);
  const d2 = q2.clone().sub(p2);
  const r = p1.clone().sub(p2);
  const a = d1.dot(d1);
  const e = d2.dot(d2);
  const f = d2.dot(r);
  const EPS = 1e-12;
  let s: number;
  let t: number;
  if (a <= EPS && e <= EPS) {
    s = t = 0;
  } else if (a <= EPS) {
    s = 0;
    t = THREE.MathUtils.clamp(f / e, 0, 1);
  } else {
    const c = d1.dot(r);
    if (e <= EPS) {
      t = 0;
      s = THREE.MathUtils.clamp(-c / a, 0, 1);
    } else {
      const bb = d1.dot(d2);
      const denom = a * e - bb * bb;
      s = denom > EPS ? THREE.MathUtils.clamp((bb * f - c * e) / denom, 0, 1) : 0;
      t = (bb * s + f) / e;
      if (t < 0) {
        t = 0;
        s = THREE.MathUtils.clamp(-c / a, 0, 1);
      } else if (t > 1) {
        t = 1;
        s = THREE.MathUtils.clamp((bb - c) / a, 0, 1);
      }
    }
  }
  return [p1.clone().addScaledVector(d1, s), p2.clone().addScaledVector(d2, t)];
}
