// Picking: raycast the mesh (faces) and the fat edge lines (edges), then turn a
// hit into a *selector descriptor* — never a raw index. Axis-aligned geometry
// becomes a robust axis/normal selector; otherwise a nearest-to-point selector.

import * as THREE from "three";
import type { Selector } from "../types";
import type { ModelView } from "./render";
import type { BodyMesh } from "./render";
import { bodyOfHit, edgeObjects, faceIdOfHit, isScanHit, visibleBodyMeshes } from "./render";
import type { BodyEdges, EdgeRef } from "./edgeLines";
import { edgeSelectorFrom } from "./edgeMatch";
import { flushRaycastIndex } from "./raycastIndex";
import { PickRaycaster } from "./pickRaycaster";

export interface EdgeHit {
  kind: "edge";
  /** the edge itself — a stable reference, not the object that draws it */
  edge: EdgeRef;
  selector: Selector;
}

export interface FaceHit {
  kind: "face";
  faceId: number;
  selector: Selector;
  /** world-space raycast intersection — a point guaranteed ON the face's
   *  material (its centroid may not be: annular/holed faces). */
  point: [number, number, number];
}

export type Hit = EdgeHit | FaceHit;

/** A section cut, as a pick has to see it (Viewport.pickClip). */
export interface PickClip {
  /** The cut. Three keeps the side where distanceToPoint >= 0 and does not
   *  draw the other. */
  plane: THREE.Plane;
  /** How far along `ray` a solid section cap stops it, or null where there is
   *  none (SectionCaps.capAt). */
  capAt(ray: THREE.Ray): number | null;
}

/** A hit within this fraction of its distance of the cut counts as ON it,
 *  and so as kept: a face lying on the cut is drawn there. */
const ON_CUT = 1e-6;

/** `hits` (nearest first) less what a section cut hides: everything on the
 *  removed half, which is not drawn, and everything behind a cap. `stop` is
 *  how far the ray gets before a cap stops it, Infinity where none does.
 *
 *  Before this, a pick saw the whole model through any cut. Harmless while the
 *  cut looked hollow; once caps made it look solid, hovering a cap lit up a
 *  face of the removed half, and a click took it (review of 5effc008). */
export function throughCut(
  hits: THREE.Intersection[],
  ray: THREE.Ray,
  clip: PickClip | null,
): { hits: THREE.Intersection[]; stop: number } {
  if (!clip) return { hits, stop: Infinity };
  const stop = clip.capAt(ray) ?? Infinity;
  const kept = hits.filter(
    (h) =>
      h.distance <= stop * (1 + ON_CUT) && clip.plane.distanceToPoint(h.point) >= -ON_CUT * h.distance,
  );
  return { hits: kept, stop };
}

export class Picker {
  private raycaster = new PickRaycaster();
  // hiddenAt's own: it runs inside a pick that is still reading `raycaster`.
  // A plain Raycaster, because hiddenAt brings its targets up to date once
  // per pick instead of once per question.
  private probe = new THREE.Raycaster();
  private ndc = new THREE.Vector2();
  private scratch = new THREE.Vector3();
  // screen-space distance (px) of the best edge hit from the last pickEdge() —
  // lets pick() prefer a face over an edge unless the cursor is on the edge line.
  private edgeScreenDist = Infinity;
  // Raycast targets: ONE merged object per body now, so this list is ~3k long
  // instead of ~348k and the per-move filter is cheap. Hidden edges are not in
  // the geometry at all (BodyEdges rebuilds without them), so there is nothing
  // per-edge left to filter here — only whole-body visibility.
  //
  // What is cached is the list of edge OBJECTS, which a ModelView fixes for
  // life. Which of them are shown is asked on every pick, never remembered:
  // the list used to be filtered once and kept, and the eye toggle (setModel's
  // visibility-only path) changes what is shown without making a new
  // ModelView. A body hidden after the first hover stayed in it, so its
  // invisible edges were hovered, selected and filleted; a body shown after it
  // was missing from it, so none of its edges could be picked until the next
  // rebuild. The raycaster tests an invisible object like any other, so the
  // filter here is the only thing that keeps a hidden body out.
  private targetCache: { view: ModelView; draws: BodyEdges[] } | null = null;
  private edgeTargets(view: ModelView): THREE.Object3D[] {
    if (this.targetCache?.view !== view) this.targetCache = { view, draws: edgeObjects(view) };
    const targets: THREE.Object3D[] = [];
    for (const d of this.targetCache.draws) if (d.pickable) targets.push(d.object);
    return targets;
  }

  /** Drop the cached edge objects. A new ModelView already does; this is for a
   *  caller that swaps the edge objects of a view it keeps. */
  invalidate() {
    this.targetCache = null;
  }

  /** All pickable (visible) edges — also used for tangent-chain expansion. */
  visibleEdges(view: ModelView): EdgeRef[] {
    return edgeObjects(view).flatMap((d) => d.visibleRefs());
  }

  /** General selection: a face wins over an edge unless the cursor is right on
   *  the edge line — within edgeBandPx(), which is EDGE_NEAR_PX on ordinary
   *  geometry and shrinks to a fifth of the face on a SMALL one (task #56: a
   *  3mm face at 300mm is ~11px, so a fixed 3px halo eats all of it). The
   *  dedicated edge tools call pickEdgeAt() directly and keep the generous
   *  EDGE_PICK_THRESHOLD radius.
   *
   *  Knock-on, deliberate: viewport.ts consults the sketch REGION only when the
   *  hit is not an edge (handleHover/handleClick), so on a small face under a
   *  visible sketch a near-border click that used to be an EDGE now resolves as
   *  a face and the region wins. The documented EDGE > sketch REGION > body FACE
   *  order is untouched — only the "is this an edge" boundary moved, and it
   *  moves identically for every pick() consumer: left-click select, the
   *  feature-selection hook (viewport.onHit -> main.ts's featureForFace, which
   *  now fires on near-border clicks where nothing used to happen), Measure, the
   *  right-click canvas menu, and the Project tool's hover. Press/Pull's
   *  dispatcher joins that list on feat/presspull-dispatch, where it picks with
   *  pickEntity() — this file's own pick() — rather than the plain
   *  pickFaceForPressPull raycast it still uses here. */
  pick(
    clientX: number,
    clientY: number,
    rect: DOMRect,
    camera: THREE.Camera,
    view: ModelView,
    clip: PickClip | null = null,
  ): Hit | null {
    // Body BVHs are built after the first paint, not during setModel (see
    // raycastIndex.ts). If a pick beats that, build them now: three-mesh-bvh
    // would otherwise fall back to a brute-force scan of every triangle. Free
    // once the queue has drained, which is the normal case.
    flushRaycastIndex();
    this.ndc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.ndc, camera);
    // one Mesh per visible body now (not caching this list like visibleEdges —
    // body counts are small, unlike edge counts, so a per-move filter is cheap).
    const { hits: fHits, stop } = throughCut(
      this.raycaster.intersectObjects(visibleBodyMeshes(view), false),
      this.raycaster.ray,
      clip,
    );
    const fHit = fHits[0];
    let face: FaceHit | null = null;
    // A scan hit is no face (see isScanHit), but fHit stays set below: the scan
    // still hides the edges behind it.
    if (fHit && !isScanHit(fHit)) {
      const faceId = faceIdOfHit(fHit);
      const point = fHit.point.clone();
      const normal =
        fHit.normal?.clone().transformDirection(fHit.object.matrixWorld) ??
        new THREE.Vector3(0, 0, 1);
      face = { kind: "face", faceId, selector: faceSelector(normal, point), point: [point.x, point.y, point.z] };
    }

    // Edges BEHIND the surface must not win. pickEdge deliberately ranks by
    // screen distance rather than depth, which is right for choosing between
    // edges you can see, but it also let an edge on the FAR side of the body
    // take the click: the raycaster reports it, and it can easily be nearer the
    // cursor in screen space than any visible edge. Edge materials are
    // depthTest:true, so that edge is not even drawn where it wins.
    //
    // This is why small faces got dramatically worse at shallow angles: tilting
    // the view projects the far-side edges right next to the near-side ones, so
    // a letter counter that merely loses SOME pixels head-on can lose all of
    // them at 60 degrees.
    //
    // The cutoff has to be tight. A percentage of the view distance is useless
    // on a thin part, where the far edge of a 2mm plate is only 2mm behind the
    // face. Two pixels' worth of world size AT THAT DEPTH is scale-free and
    // still comfortably admits an edge lying on the surface it bounds.
    //
    // A section cap hides edges the same way, so with no face hit in front of
    // it the cap is the surface.
    const front = fHit ? fHit.distance : stop;
    const maxDepth = Number.isFinite(front) ? front + 2 * worldPerPixel(camera, front, rect.height) : undefined;
    // With NO surface under the cursor there is no depth to limit by, and the
    // grab radius reaches 13 px back over the model: an edge behind a body
    // whose outline passes that near was picked from the empty canvas beside
    // it. There each candidate is asked at ITS OWN pixel instead (hiddenAt).
    const hidden = maxDepth === undefined ? this.hiddenAt(clientX, clientY, rect, camera, view, clip) : undefined;
    const edge = this.pickEdge(clientX, clientY, rect, camera, view, maxDepth, clip, hidden);

    // edge only when on the line (or there's no face under the cursor at all).
    // The band depends on the face being competed for, so measure it — but only
    // when an edge is already inside the WIDEST band the policy can produce.
    // edgeBandPx() never exceeds EDGE_NEAR_PX, so beyond that the face has
    // already won and projecting its triangles on every pointermove would be
    // pure cost on a hover path that runs per rAF over thousands of bodies.
    if (edge && !face) return edge;
    if (edge && face && fHit && this.edgeScreenDist <= EDGE_NEAR_PX) {
      const extent = faceScreenExtentPx(bodyOfHit(fHit), face.faceId, camera, rect);
      if (this.edgeScreenDist <= edgeBandPx(extent)) return edge;
    }
    return face;
  }

  /** Edge-only pick. Returns a precise single-edge (by:nearest) selector — used
   *  by fillet/chamfer where you want exactly the edge you clicked, not its
   *  whole axis group. Also sets this.ndc for a follow-up face pick. An edge on
   *  the half a section cut removes is not drawn, so it is not picked.
   *  `maxDepth` and `hidden` are the two ways to leave out an edge that is not
   *  drawn, see pickEdgeOn. */
  pickEdge(
    clientX: number,
    clientY: number,
    rect: DOMRect,
    camera: THREE.Camera,
    view: ModelView,
    maxDepth?: number,
    clip: PickClip | null = null,
    hidden?: (world: THREE.Vector3) => boolean,
  ): EdgeHit | null {
    return this.pickEdgeOn(clientX, clientY, rect, camera, this.edgeTargets(view), maxDepth, clip, hidden);
  }

  /** pickEdge over edge objects the caller supplies instead of a model's —
   *  the fillet/chamfer tool picks from a snapshot of its input edges, because
   *  the model on screen is its own live preview (see edgeFeatureTool.ts).
   *
   *  An edge that is not drawn must not be picked, and there are two tests
   *  for it. `maxDepth` is a limit along the CURSOR's ray, which is what
   *  pick() has when a face is under the cursor and the edge has to be within
   *  a few pixels of it. `hidden` (hiddenAt) asks each candidate at its own
   *  pixel, which is what a pick with the whole 13 px grab radius needs: the
   *  far border of the face under the cursor is deeper than that face is at
   *  the cursor, by more the shallower the view, so a cursor-ray limit would
   *  throw out the outline edge the user is reaching for.
   *
   *  The edge tools passed neither, so Fillet lit and took an edge on the far
   *  side of the body from the middle of the face in front of it. */
  pickEdgeOn(
    clientX: number,
    clientY: number,
    rect: DOMRect,
    camera: THREE.Camera,
    targets: THREE.Object3D[],
    maxDepth?: number,
    clip: PickClip | null = null,
    hidden?: (world: THREE.Vector3) => boolean,
  ): EdgeHit | null {
    const eHits = this.castEdges(clientX, clientY, rect, camera, targets);
    if (!eHits.length) return null;

    const cands: EdgeCandidate[] = [];
    for (const h of eHits) {
      // an edge behind the surface at this pixel is not drawn there, so it must
      // not be pickable there either (see pick())
      if (maxDepth !== undefined && h.distance > maxDepth) continue;
      const p: THREE.Vector3 = (h as any).pointOnLine ?? h.point;
      if (clip && clip.plane.distanceToPoint(p) < -ON_CUT * h.distance) continue;
      this.scratch.copy(p).project(camera);
      const sx = (this.scratch.x * 0.5 + 0.5) * rect.width + rect.left;
      const sy = (-this.scratch.y * 0.5 + 0.5) * rect.height + rect.top;
      cands.push({ hit: h, point: p, sx, sy, d: Math.hypot(sx - clientX, sy - clientY), z: this.scratch.z });
    }
    // Nearest the cursor on screen first, so `hidden` (a raycast each) is
    // asked of as few candidates as it takes to find one that is drawn.
    cands.sort((a, b) => a.d - b.d);
    let near: EdgeCandidate | null = null; // the nearest one that is drawn
    let best: EdgeCandidate | null = null;
    for (const c of cands) {
      if (near && c.d > near.d + STACKED_PX) break;
      // Of two edges drawn on ONE pixel, the one in FRONT. Seen square on, a
      // box's near and far top edges are one line on screen; which was
      // "nearer" came down to 0.0035 px of camera rounding, and the Fillet
      // tool took the edge on the far side of the part as often as not. NDC z
      // grows away from the camera (pickVertex does the same for corners).
      if (near && (Math.hypot(c.sx - near.sx, c.sy - near.sy) > STACKED_PX || c.z >= best!.z)) continue;
      if (hidden?.(c.point)) continue;
      near ??= c;
      best = c;
    }
    if (!near || !best) return null; // every candidate was occluded
    // used by pick() to decide edge vs face: how near AN edge is, which the
    // choice between two on one pixel does not change
    this.edgeScreenDist = near.d;

    // three reports the instance (segment) index as `faceIndex` on a
    // LineSegments2 hit; the owning BodyEdges maps it back to the edge.
    const draw = best.hit.object.userData.edges as BodyEdges | undefined;
    const edge = draw?.refAtSegment(best.hit.faceIndex ?? -1);
    if (!edge) return null;
    const selector = edgeSelectorFrom({ points: edge.points, body: edge.body });
    if (!selector) return null;
    return { kind: "edge", edge, selector };
  }

  /** Every edge line within the edge-pick radius of the cursor, as the
   *  raycaster reports them (sorted by depth, not by screen distance). */
  private castEdges(clientX: number, clientY: number, rect: DOMRect, camera: THREE.Camera, targets: THREE.Object3D[]) {
    this.ndc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.ndc, camera);
    // Wide candidate threshold (three.js Line2 threshold is ~0.5× screen px, so
    // this is a forgiving grab radius). We then choose the edge nearest the
    // cursor IN SCREEN SPACE — the raycaster sorts by camera depth, which would
    // otherwise grab a front edge that's visually farther from the cursor.
    this.raycaster.params.Line2 = { threshold: EDGE_PICK_THRESHOLD };
    (this.raycaster as any).camera = camera;
    // NOTE: each LineMaterial's .resolution is kept in sync by
    // setEdgeResolution() on resize, and set at creation time in buildBodyMesh()
    // (render.ts) — no per-move sync needed here.
    // skip hidden lines (flush-seam-hidden contact rims, hidden bodies) — the
    // raycaster tests invisible objects too, which would give ghost edge picks
    return this.raycaster.intersectObjects(targets, false);
  }

  /** A test for "this point of an edge is not drawn", for the candidates of a
   *  pick at this cursor: where the point is on screen, a visible body surface
   *  lies in front of it by more than the two-pixel allowance pick() gives an
   *  edge. occluderAt below asks about the CURSOR's pixel instead, which is
   *  the same question only within a few pixels of the cursor.
   *
   *  One case is let through although the surface covers the point's own
   *  pixel: the surface is a face the edge itself lies on, and a line's width
   *  to one side of the point nothing covers it. That is an edge a hair inside
   *  the horizon of its own face. The edge where a fillet meets the wall below
   *  it sits a fraction of a pixel inside the fillet's horizon from most
   *  views: on its exact pixel the fillet is in front of it by half a
   *  millimetre, and the line is drawn there all the same, half of it past the
   *  outline. Asked only at its own pixel, the outline edge of a rounded part
   *  could not be picked from beside the part.
   *
   *  Only the edge's OWN face is forgiven that way. The pixels beside the
   *  point used to be asked whatever covered it, and an edge tens of
   *  millimetres behind another solid, within a pixel and a half of that
   *  solid's outline, passed as drawn (a row of cylinders seen along the row).
   *  It also means a hidden candidate costs one ray and one short look-up
   *  where it cost five rays, and on a crowded view most candidates are
   *  hidden.
   *
   *  Under a section cut (`clip`) the surface is the one the cut shows. */
  hiddenAt(
    clientX: number,
    clientY: number,
    rect: DOMRect,
    camera: THREE.Camera,
    view: ModelView,
    clip: PickClip | null = null,
  ): (world: THREE.Vector3) => boolean {
    const shown = visibleBodyMeshes(view);
    if (!shown.length) return () => false;
    let meshes: THREE.Mesh[] | null = null;
    const ndc = new THREE.Vector3();
    const at = new THREE.Vector2();
    const v = new THREE.Vector3();
    return (world) => {
      // once per pick, and only for a pick that gets as far as asking
      meshes ??= this.meshesNear(clientX, clientY, rect, camera, shown);
      ndc.copy(world).project(camera);
      for (const probe of DRAWN_PROBES) {
        at.set(ndc.x + (2 * probe[0]) / rect.width, ndc.y - (2 * probe[1]) / rect.height);
        this.probe.setFromCamera(at, camera);
        const ray = this.probe.ray;
        const { hits, stop } = throughCut(this.probe.intersectObjects(meshes, false), ray, clip);
        const front = hits[0]?.distance ?? stop;
        if (!Number.isFinite(front)) return false;
        const allowance = 2 * worldPerPixel(camera, front, rect.height);
        const depth = v.copy(world).sub(ray.origin).dot(ray.direction);
        if (depth <= front + allowance) return false;
        // Covered on its own pixel. The pixels beside it are worth asking only
        // when what covers it is a face the edge lies on; a section cap
        // (no hit, a finite stop) is nobody's face.
        if (probe === OWN_PIXEL && !(hits[0] && faceReaches(hits[0], world, allowance))) return true;
      }
      return true;
    };
  }

  /** The bodies that can hide a candidate of a pick at this cursor: those
   *  whose bounding sphere comes within the edge grab radius of the cursor's
   *  ray, brought up to date for a raycast. hiddenAt casts a ray per
   *  candidate, and each ray over an assembly's few thousand bodies is a
   *  matrix inverse per body; near one cursor there are a handful. */
  private meshesNear(clientX: number, clientY: number, rect: DOMRect, camera: THREE.Camera, shown: THREE.Mesh[]): THREE.Mesh[] {
    flushRaycastIndex();
    const cursor = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.probe.setFromCamera(cursor, camera);
    const ray = this.probe.ray.clone();
    const sphere = new THREE.Sphere();
    const reachPx = EDGE_PICK_THRESHOLD + DRAWN_PROBE_PX;
    const near: THREE.Mesh[] = [];
    for (const m of shown) {
      m.updateWorldMatrix(true, false);
      const geo = m.geometry;
      if (!geo.boundingSphere) geo.computeBoundingSphere();
      if (!geo.boundingSphere) continue;
      sphere.copy(geo.boundingSphere).applyMatrix4(m.matrixWorld);
      const along = sphere.center.clone().sub(ray.origin).dot(ray.direction) + sphere.radius;
      const reach = reachPx * worldPerPixel(camera, Math.max(0, along), rect.height);
      if (ray.distanceSqToPoint(sphere.center) <= (sphere.radius + reach) ** 2) near.push(m);
    }
    return near;
  }

  /** A test for "this world point lies BEHIND the first visible body surface
   *  at this pixel", by more than the two-pixel allowance pick() gives an
   *  edge: such a point is not drawn there, so it must not be pickable there.
   *  With no body under the cursor nothing is behind anything. Under a
   *  section cut (`clip`) the first surface is the one the cut shows: the
   *  removed half hides nothing, and a cap hides what is behind it. */
  occluderAt(
    clientX: number,
    clientY: number,
    rect: DOMRect,
    camera: THREE.Camera,
    view: ModelView,
    clip: PickClip | null = null,
  ): (world: THREE.Vector3) => boolean {
    flushRaycastIndex();
    this.ndc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.ndc, camera);
    const { hits, stop } = throughCut(this.raycaster.intersectObjects(visibleBodyMeshes(view), false), this.raycaster.ray, clip);
    const front = hits[0]?.distance ?? stop;
    if (!Number.isFinite(front)) return () => false;
    const limit = front + 2 * worldPerPixel(camera, front, rect.height);
    const ray = this.raycaster.ray.clone();
    const v = new THREE.Vector3();
    return (world) => v.copy(world).sub(ray.origin).dot(ray.direction) > limit;
  }

  /** A body CORNER under the cursor: an end of a visible edge within `maxPx`
   *  screen pixels, the nearest one not hidden behind the surface, with every
   *  edge that ends there (straight ones first: a corner is stored as an END
   *  of one of them, and a straight edge's fingerprint is the least
   *  ambiguous).
   *
   *  Only the edges the edge raycast reports near the cursor are looked at.
   *  Every edge ending within `maxPx` of the cursor passes within `maxPx` of
   *  it, inside the raycast's grab radius, and on a large model the other way
   *  (projecting both ends of every visible edge, on every pointer move) was
   *  the cost the merged edge targets above exist to avoid. `behind` is
   *  occluderAt's test, when the caller already has it for this pixel. A
   *  corner on the half a section cut removes (`clip`) is not drawn, so it is
   *  not picked, as pickEdge does not pick an edge there. */
  pickVertex(
    clientX: number,
    clientY: number,
    rect: DOMRect,
    camera: THREE.Camera,
    view: ModelView,
    maxPx: number,
    clip: PickClip | null = null,
    behind = this.occluderAt(clientX, clientY, rect, camera, view, clip),
  ): { point: THREE.Vector3; edges: EdgeRef[] } | null {
    const near = new Set<EdgeRef>();
    for (const h of this.castEdges(clientX, clientY, rect, camera, this.edgeTargets(view))) {
      const ref = (h.object.userData.edges as BodyEdges | undefined)?.refAtSegment(h.faceIndex ?? -1);
      if (ref) near.add(ref);
    }
    const eye = this.raycaster.ray.origin;
    const w = new THREE.Vector3();
    let best: THREE.Vector3 | null = null;
    let bestD = maxPx;
    let bestZ = Infinity;
    for (const e of near) {
      for (const p of [e.points[0], e.points[e.points.length - 1]]) {
        if (!p) continue;
        w.set(p[0], p[1], p[2]);
        if (clip && clip.plane.distanceToPoint(w) < -ON_CUT * w.distanceTo(eye)) continue;
        this.scratch.copy(w).project(camera);
        const sx = (this.scratch.x * 0.5 + 0.5) * rect.width + rect.left;
        const sy = (-this.scratch.y * 0.5 + 0.5) * rect.height + rect.top;
        const d = Math.hypot(sx - clientX, sy - clientY);
        // Of two corners on one pixel, the one in FRONT: a prism's top and
        // bottom corners seen square on (as a sketch on its top face sees
        // them) tie, and the last one looked at used to win, which was the
        // hidden one as often as not. NDC z grows away from the camera.
        const stacked = best !== null && Math.abs(d - bestD) <= STACKED_PX;
        if ((stacked ? this.scratch.z >= bestZ : d > bestD) || behind(w)) continue;
        best = w.clone();
        bestD = d;
        bestZ = this.scratch.z;
      }
    }
    if (!best) return null;
    const at = best;
    const tol = 1e-4 * Math.max(1, at.length());
    const onCorner = (p: EdgeRef["points"][number] | undefined) =>
      !!p && Math.hypot(p[0] - at.x, p[1] - at.y, p[2] - at.z) <= tol;
    const ending = [...near].filter((e) => onCorner(e.points[0]) || onCorner(e.points[e.points.length - 1]));
    ending.sort((a, b) => Number(a.points.length !== 2) - Number(b.points.length !== 2));
    return { point: at, edges: ending };
  }
}

// How near on screen (px) two corners, or two edges, must be to count as one
// pixel, where pickVertex and pickEdgeOn take the one in front rather than the
// nearer.
const STACKED_PX = 0.5;

// How far to each side of an edge point hiddenAt also looks, px: about what
// an edge line covers beside its centre (an idle edge is 1.6 px wide, the
// edge tools' overlay 2.8). The point's own pixel comes first, and decides
// alone unless the edge's own face is what covers it.
const DRAWN_PROBE_PX = 1.5;
const OWN_PIXEL: readonly [number, number] = [0, 0];
const DRAWN_PROBES: readonly (readonly [number, number])[] = [
  OWN_PIXEL, [DRAWN_PROBE_PX, 0], [-DRAWN_PROBE_PX, 0], [0, DRAWN_PROBE_PX], [0, -DRAWN_PROBE_PX],
];

const reachLocal = new THREE.Vector3();
const reachClosest = new THREE.Vector3();
const reachTri = new THREE.Triangle();

/** Does the B-rep FACE a body raycast landed on (`hit`) come within `tol` of
 *  the world point `world`? True for a point of an edge that bounds that
 *  face, wherever on the face the ray landed; false for a point of anything
 *  else behind it. hiddenAt asks it with the two-pixel depth allowance, so a
 *  face that only passes that near the point would not have hidden it anyway.
 *
 *  A walk down the body's raycast tree around the point, so the size of the
 *  face does not matter (one textured face has had 50,000 triangles). Without
 *  a tree, the face's own triangle list. */
function faceReaches(hit: THREE.Intersection, world: THREE.Vector3, tol: number): boolean {
  const body = bodyOfHit(hit);
  const mesh = hit.object as THREE.Mesh;
  const geo = mesh.geometry;
  if (!body || !geo) return false;
  const faceId = body.faceIds[hit.faceIndex ?? -1];
  if (faceId === undefined) return false;
  const local = mesh.worldToLocal(reachLocal.copy(world));
  const reach = tol / (mesh.matrixWorld.getMaxScaleOnAxis() || 1);
  const near = (tri: THREE.Triangle) => tri.closestPointToPoint(local, reachClosest).distanceToSquared(local) <= reach * reach;
  const tree = geo.boundsTree;
  if (tree) {
    return tree.shapecast({
      intersectsBounds: (box) => box.distanceToPoint(local) <= reach,
      // the index is the triangle's own (the tree is built `indirect`, see
      // raycastIndex.ts), which is what faceIds is keyed on
      intersectsTriangle: (tri, index) => body.faceIds[index] === faceId && near(tri),
    });
  }
  const index = geo.getIndex();
  const pos = geo.getAttribute("position");
  if (!index || !pos) return false;
  for (const t of body.faceTriangles.get(faceId) ?? []) {
    reachTri.a.fromBufferAttribute(pos, index.getX(t * 3));
    reachTri.b.fromBufferAttribute(pos, index.getX(t * 3 + 1));
    reachTri.c.fromBufferAttribute(pos, index.getX(t * 3 + 2));
    if (near(reachTri)) return true;
  }
  return false;
}

/** One edge the raycast found near the cursor, as pickEdgeOn weighs it. */
interface EdgeCandidate {
  hit: THREE.Intersection;
  /** the point of the edge nearest the cursor's ray */
  point: THREE.Vector3;
  /** where that point is on screen, client px */
  sx: number;
  sy: number;
  /** its screen distance from the cursor, px */
  d: number;
  /** its NDC depth: smaller is nearer the camera */
  z: number;
}

// three.js Line2 raycast threshold is ~0.5× the on-screen pixel radius, so ~26
// gives a comfortable ~13px grab radius. Candidates are then narrowed by screen
// distance (see pickEdge), so a wide value stays precise.
const EDGE_PICK_THRESHOLD = 26;

/** World size of one screen pixel at `dist` from the camera.
 *
 *  Used to turn "a couple of pixels behind the surface" into a world distance,
 *  which is the only occlusion tolerance that behaves on both a 2mm plate and a
 *  300mm assembly. A tolerance expressed as a FRACTION of the view distance
 *  fails exactly where it matters most: the far edge of a thin plate sits well
 *  inside any sane percentage, and thin plates are where small faces live. */
export function worldPerPixel(camera: THREE.Camera, dist: number, heightPx: number): number {
  if (heightPx <= 0) return 0;
  const persp = camera as THREE.PerspectiveCamera;
  if (persp.isPerspectiveCamera) {
    return (2 * Math.tan((persp.fov * Math.PI) / 360) * Math.abs(dist)) / heightPx;
  }
  const ortho = camera as THREE.OrthographicCamera;
  if (ortho.isOrthographicCamera) {
    return (ortho.top - ortho.bottom) / (ortho.zoom || 1) / heightPx;
  }
  return 0;
}
// In general selection, only treat a click as an edge when the cursor is within
// this many screen px of the edge line; otherwise a face under the cursor wins.
// Kept TIGHT: on an edge-dense model (faceted imports) a generous radius put
// most of every face inside some edge's halo, so faces only highlighted in
// "sweet spots" between edges. 3 px = you're visibly ON the line. Fillet/
// Chamfer (pickEdgeAt) ignore this and keep the wide grab radius.
export const EDGE_NEAR_PX = 3;

// The band is a FRACTION of the face, capped at EDGE_NEAR_PX (see edgeBandPx).
const BAND_EXTENT_FRACTION = 0.2;
// ...but never smaller than this, or a face a few px across would have no edge
// halo at all and its bounding edges would stop being selectable entirely.
const MIN_EDGE_BAND_PX = 0.75;
// Min screen extent at which the cap takes over and the band is EDGE_NEAR_PX
// again: 3 / 0.2 = 15 px. This is the SAFETY THRESHOLD — at or above it the
// pick is bit-identical to before this change.
const EXTENT_CAP_PX = EDGE_NEAR_PX / BAND_EXTENT_FRACTION;

/** Edge-priority band for a face whose smaller on-screen dimension is
 *  `minScreenExtentPx`, in CSS px.
 *
 *  Task #56, measured at 45deg fov / 900px high / face at 300mm: a 3mm face is
 *  ~10.9 x 10.9 px head-on and ~10.9 x 5.4 px at 60 degrees. A FIXED 3px halo
 *  on all four borders leaves 20% of the first clickable and 0% of the second —
 *  the field report verbatim, "the face cannot be selected at all". Occluded
 *  edges (see picking.test.ts) were the other half of that cause and are
 *  already fixed; this is the half that survives a depth test.
 *
 *  Scaling the band by the face's own screen size makes it a constant FRACTION
 *  of the face instead of a constant number of pixels. The min() cap is the
 *  safety property, and the reason ordinary parts do not shift under you: at a
 *  minimum screen extent of EXTENT_CAP_PX (15px) or more the band is 3px again,
 *  so every face that is comfortably clickable today behaves EXACTLY as it did
 *  and edges keep winning everywhere they win now. Only the faces that were
 *  unusable get a smaller halo. */
export function edgeBandPx(minScreenExtentPx: number): number {
  return Math.max(MIN_EDGE_BAND_PX, Math.min(EDGE_NEAR_PX, minScreenExtentPx * BAND_EXTENT_FRACTION));
}

/** Enough of a face to know how big it is — deliberately structural, so the
 *  extent can be measured (and tested) without a whole ModelView. */
type FaceGeometry = Pick<BodyMesh, "mesh" | "faceTriangles">;

// A long thin face (a fillet band 5px x 900px) never satisfies the early exit
// below, so the number of triangles read is also capped.
//
// The cap SAMPLES ACROSS THE WHOLE LIST rather than taking the first N, and
// that is load-bearing, not tidiness. Review found the first-N version breaking
// the change's headline safety property outright: triangle order out of a
// UV-grid tessellator (and out of OCCT's BRepMesh) is spatially coherent, so
// the first 256 triangles of a densely tessellated face are a couple of ROWS of
// it. A 100mm face at 300mm — 362 x 362 px, nowhere near small — measured 9.05px
// at an 80x80 grid and 2.29px at 158x158, i.e. it got a 1.81px or 0.75px band
// instead of 3px and its bounding edges stopped winning picks. render.ts:277
// records 50,074 triangles on ONE hex-textured face and textureTool applies to
// a FACE selector, so the flagship feature lands squarely on this.
//
// Truncation and sampling are NOT the same error. Both can only ever
// under-estimate, but a truncated walk under-estimates by the whole unwalked
// part of the face, while a spread sample is wrong only by the geometry between
// two neighbouring samples.
//
// The cost, stated honestly, because two reviews in a row have caught this
// comment claiming the wrong direction. PER SAMPLE the spread walk is DEARER
// than a sequential one: scattered indices into a large index/position buffer
// defeat the cache. Measured with the early exit disabled, 50,074 triangles:
// 24.6us sampled vs 19.9us sequential, about 24% worse. It comes out ahead only
// when the early exit fires, which it does sooner on a big face because
// consecutive samples are far apart on it. The case that pays full price is a
// long thin face — a fillet band never clears the cap on its short axis — and
// that is exactly the face you are over when you are within 3px of an edge.
// Correctness is what buys the sampling, not speed; the absolute cost is ~10us
// against a 16.6ms frame, and it only runs when an edge is already in range.
//
// The index is a low-discrepancy (Weyl / golden-ratio) sequence rather than a
// constant stride, because a constant stride aliases against exactly the
// tessellation this exists for. On a grid whose row is R triangles, a stride
// that is a multiple of R samples one COLUMN of it and re-creates the bug in
// the other axis — measured, not hypothesised: a 40 x 400 px face at 4 x 256
// cells is 2048 triangles, 2048/256 = a stride of 8, and its row is 8
// triangles, so it measured 10px and got a 2px band. A fractional stride does
// not save it either; 2048/256 is exact. An irrational step cannot be periodic
// with any R.
const EXTENT_TRI_SAMPLES = 256;
// 2/(1+sqrt(5)). Irrational, so `i * GOLDEN mod 1` never repeats a column.
const GOLDEN = 0.6180339887498949;

const extentScratch = new THREE.Vector3();
// model-view, concatenated ONCE per call. Both matrices are loop-invariant, so
// applying them separately costs a third matrix multiply on every one of up to
// 768 vertices: measured 15.4us -> 10.6us on a 256-triangle sample.
const extentMV = new THREE.Matrix4();

/** The face's SMALLER on-screen dimension in CSS px, or Infinity when it cannot
 *  be measured. Infinity is the "behave exactly as before" sentinel: it makes
 *  edgeBandPx() return EDGE_NEAR_PX, so every bail-out here is fail-safe rather
 *  than a silent behaviour change (pinned as a behaviour in picking.test.ts).
 *
 *  The smaller dimension, not the area: the case that motivated task #56 is a
 *  face that projects to an 11 x 5 px sliver, and an area — or the extent of
 *  the single hit triangle on a finely tessellated cylinder — cannot see it. */
export function faceScreenExtentPx(
  body: FaceGeometry | undefined,
  faceId: number,
  camera: THREE.Camera,
  size: { width: number; height: number },
): number {
  const tris = body?.faceTriangles.get(faceId);
  if (!body || !tris?.length) return Infinity;
  const pos = body.mesh.geometry.getAttribute("position");
  const index = body.mesh.geometry.getIndex();
  if (!pos || !index) return Infinity;
  const mw = body.mesh.matrixWorld;
  const persp = camera as THREE.PerspectiveCamera;
  const v = extentScratch;
  extentMV.multiplyMatrices(camera.matrixWorldInverse, mw);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const n = Math.min(tris.length, EXTENT_TRI_SAMPLES);
  const sampled = n < tris.length;
  for (let i = 0; i < n; i++) {
    // spread over the WHOLE face, never its first n triangles — see
    // EXTENT_TRI_SAMPLES. A face small enough to read whole is still read
    // whole, in order, so nothing about the ordinary case changes.
    const t = tris[sampled ? Math.floor(((i * GOLDEN) % 1) * tris.length) : i]!;
    for (let k = 0; k < 3; k++) {
      v.fromBufferAttribute(pos, index.getX(t * 3 + k)).applyMatrix4(extentMV);
      // A vertex at or behind the near plane projects to garbage (the
      // perspective divide flips sign through it), so one such vertex poisons
      // the whole bounding box. Such a face fills the screen anyway, so the
      // unknown sentinel is both safe and correct here. PERSPECTIVE ONLY, and
      // deliberately expressed against `near` rather than as `v.z >= 0`: the
      // ortho camera (cameras.ts builds it with near = -10000) legitimately
      // renders geometry at POSITIVE view-space z, so a sign test — the obvious
      // way to write "behind the camera" — would return the sentinel for
      // roughly half of every ortho pick and quietly revert this fix there.
      if (persp.isPerspectiveCamera && -v.z <= persp.near) return Infinity;
      v.applyMatrix4(camera.projectionMatrix); // Vector3 does the perspective divide
      const sx = (v.x * 0.5 + 0.5) * size.width;
      const sy = (-v.y * 0.5 + 0.5) * size.height;
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
    // Both dimensions only ever GROW as vertices are added, so once both clear
    // the cap the band is pinned at EDGE_NEAR_PX whatever the rest do. Because
    // the samples are spread over the whole face rather than taken in order,
    // consecutive ones are far apart on a big face and this fires within a few
    // of them — which is what keeps a per-pointermove path affordable. (Under
    // the first-N walk it did NOT: a dense grid face walked all 256 without
    // ever exiting, which is how the under-measurement above went unnoticed.)
    if (maxX - minX > EXTENT_CAP_PX && maxY - minY > EXTENT_CAP_PX) return Infinity;
  }
  return Math.min(maxX - minX, maxY - minY);
}

function faceSelector(normal: THREE.Vector3, hit: THREE.Vector3): Selector {
  const n = normal.clone().normalize();
  const near = (v: number, t: number) => Math.abs(v - t) < 1e-3;
  const axisAligned =
    (near(Math.abs(n.x), 1) && near(n.y, 0) && near(n.z, 0)) ||
    (near(Math.abs(n.y), 1) && near(n.x, 0) && near(n.z, 0)) ||
    (near(Math.abs(n.z), 1) && near(n.x, 0) && near(n.y, 0));
  if (axisAligned) {
    return {
      kind: "face",
      by: "normal",
      dir: [round(n.x), round(n.y), round(n.z)],
    };
  }
  return { kind: "face", by: "nearest", point: [hit.x, hit.y, hit.z] };
}

const round = (v: number) => Math.round(v);
