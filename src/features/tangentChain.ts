// Tangent-continuous ("G1") edge chains, walked over a snapshot of input edges
// (blendInputEdges.ts). Two walks share one notion of "these two edges meet
// smoothly": an endpoint within a scale-relative coincidence tolerance, with
// end tangents within 10 degrees.
//
//   tangentChain  what Fillet/Chamfer select: every edge the clicked one
//                 blends into, breadth-first, held to the flat loop the chain
//                 establishes (see the field report notes below).
//   tangentPath   what a Sweep follows: ONE run of edges, end to end, out from
//                 both ends of the clicked edge. It is not held to a plane,
//                 because a path that leaves the plane is what a sweep along
//                 body edges is for (Doug: a stiffening rib round the compound
//                 curve of a dust extractor's rim).

import * as THREE from "three";
import type { EdgeRef } from "../viewport/edgeLines";

type Vec3 = [number, number, number];
type End = { p: Vec3; t: THREE.Vector3 }; // endpoint + unit tangent there

const G1_COS = Math.cos((10 * Math.PI) / 180); // tangents within 10°

/** endpoint coincidence, relative to the model's size */
const joinTolOf = (diag: number) => Math.max(1e-4, 1e-5 * diag);

/** An edge's two ends, each with the unit tangent of the polyline segment
 *  that reaches it (head: first->second, tail: prev->last), or [] for an
 *  edge with fewer than two points. */
function endsOf(l: EdgeRef): End[] {
  const pts = l.points as Vec3[];
  const first = pts[0];
  const second = pts[1];
  const last = pts[pts.length - 1];
  const prev = pts[pts.length - 2];
  if (!first || !second || !last || !prev) return [];
  const tHead = new THREE.Vector3(
    second[0] - first[0], second[1] - first[1], second[2] - first[2]).normalize();
  const tTail = new THREE.Vector3(
    last[0] - prev[0], last[1] - prev[1], last[2] - prev[2]).normalize();
  return [{ p: first, t: tHead }, { p: last, t: tTail }];
}

const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// --- tangent-chain propagation (MCAD "G1 chain") --------------------------
// A fillet/chamfer cannot terminate mid-tangency: an edge that blends
// smoothly into a neighbour (e.g. a straight rim stretch meeting a rounded
// corner arc) drags that neighbour into the operation — OCCT has no way to
// end the blend at their joint. So every pick expands across
// tangent-continuous connections, and deselection removes the same chain.
//
// Field report 77f004a6: filleting one rim of an extruded hexagon also
// fillets edges nowhere near it — the other cap, and a near-duplicate ring
// a hair off the true one (an OCCT tessellation artefact). A tangent angle
// under 10 degrees was the only test, and a side/connector edge whose
// endpoint lands within the coincidence tolerance of a rim vertex, with a
// tangent that reads as parallel there, passed it regardless of which flat
// loop it belongs to. `EdgeRef` carries no face/kind data to tell a rim
// edge from a side edge directly, so the guard below infers it from the
// chain's own shape, but carefully: two nearly-parallel straight edges
// (exactly what a G1 pair is, by definition) do not pin down a plane —
// their cross product is near-zero and its direction is noise, so an
// earlier version of this guard that fit a plane from any two chain
// members could lock onto a wrong plane and wave a bridge straight
// through. Instead, a plane is only trusted when one actual edge in the
// chain is itself curved — 3+ sample points spanning real area, which a
// straight connector never has — because a real arc's own samples pin the
// plane without relying on a second, near-parallel edge to cross against.
// A straight rim stretch blending into its neighbouring fillet arc within
// one sketch loop stays coplanar with that arc, so that legitimate chain
// is unaffected; a side edge or a second ring a fraction of a millimetre
// away in the extrude direction is not, and no longer joins. Known
// limitation: a bare straight-sided loop with no arc anywhere in the chain
// (this report's hexagon, before any rounding exists) gives the guard
// nothing to anchor a plane on, so it stays inactive — Shift-click (see
// addSingle) is the reliable escape hatch for that case, and for a
// genuinely non-planar tangent loop (a blend around a 3D corner) the guard
// would otherwise be too strict for.
//
// The chain used to walk the model ON SCREEN, which once a preview is up is
// the blend itself, so the "near-duplicate ring" was most likely the
// preview's own fillet boundary rather than a tessellation artefact. It now
// walks the input edges (blendInputEdges.ts), where no preview edge can
// appear. The plane guard stays: a blend committed EARLIER in the timeline
// puts the same kind of generated edges into the input body for real.

/** All input edges tangent-connected to `start` (including `start`), walked
 *  breadth-first across shared endpoints whose end-tangents are colinear
 *  AND which stay in the flat plane the chain has established so far.
 *  `all` is the input edge set, `diag` its bounding-box diagonal. */
export function tangentChain(start: EdgeRef, all: readonly EdgeRef[], diag: number): EdgeRef[] {
  const joinTol = joinTolOf(diag);
  const PLANE_TOL = Math.max(1e-3, 1e-4 * diag); // flatness of a rim/loop

  const chain = new Set<EdgeRef>([start]);
  // the chain's flat plane, once an actual curved member pins one down —
  // unset while every member so far is a straight 2-point edge, so a bare
  // straight-sided loop stays as unguarded as it always was (see the
  // "known limitation" note above the function).
  let planeNormal: THREE.Vector3 | null = null;
  let planeOffset = 0;
  const tryEstablishPlane = (l: EdgeRef) => {
    if (planeNormal) return;
    const pts = l.points as Vec3[];
    if (pts.length < 3) return; // a straight edge carries no plane of its own
    const a = new THREE.Vector3(...pts[0]!);
    const b = new THREE.Vector3(...pts[Math.floor(pts.length / 2)]!);
    const c = new THREE.Vector3(...pts[pts.length - 1]!);
    const n = b.clone().sub(a).cross(c.clone().sub(a));
    if (n.lengthSq() < 1e-9) return; // near-collinear samples — not reliable yet
    n.normalize();
    planeNormal = n;
    planeOffset = n.dot(a);
  };
  const inChainPlane = (l: EdgeRef): boolean => {
    if (!planeNormal) return true;
    for (const p of l.points as Vec3[]) {
      const dist = Math.abs(planeNormal.dot(new THREE.Vector3(p[0], p[1], p[2])) - planeOffset);
      if (dist > PLANE_TOL) return false;
    }
    return true;
  };
  tryEstablishPlane(start);

  const queue: EdgeRef[] = [start];
  while (queue.length) {
    const cur = queue.pop();
    if (!cur) break;
    for (const ce of endsOf(cur)) {
      for (const cand of all) {
        if (chain.has(cand)) continue;
        for (const oe of endsOf(cand)) {
          const d = dist(ce.p, oe.p);
          if (d > joinTol) continue;
          if (Math.abs(ce.t.dot(oe.t)) < G1_COS) continue;
          if (!inChainPlane(cand)) continue;
          chain.add(cand);
          tryEstablishPlane(cand);
          queue.push(cand);
          break;
        }
      }
    }
  }
  return [...chain];
}

/** An edge's two ends, each with the unit direction pointing AWAY from the
 *  edge there (head: back along the first segment, tail: on along the last).
 *  Leaving an edge through one end means travelling along that end's `out`;
 *  entering one through an end means travelling against it. */
function outEndsOf(l: EdgeRef): End[] {
  const ends = endsOf(l);
  const [head, tail] = ends;
  if (!head || !tail) return [];
  return [{ p: head.p, t: head.t.clone().negate() }, tail];
}

/** The polyline point halfway along an edge's samples: with both ends, enough
 *  to tell an edge from its coincident twin (same three points) and from the
 *  other half of a circle (same ends, opposite middle). */
function midOf(l: EdgeRef): Vec3 | undefined {
  const pts = l.points as Vec3[];
  return pts[Math.floor(pts.length / 2)];
}

/** The same curve as `b`, drawn again: both ends and the middle coincide,
 *  either way round. A lid sitting on a box's rim has its own copy of every
 *  rim edge, and a run that stepped onto it was walking back. */
function sameCurve(a: EdgeRef, b: EdgeRef, tol: number): boolean {
  const ea = endsOf(a);
  const eb = endsOf(b);
  const ma = midOf(a);
  const mb = midOf(b);
  if (ea.length < 2 || eb.length < 2 || !ma || !mb) return false;
  const near = (x: Vec3, y: Vec3) => dist(x, y) <= tol;
  const ends = (near(ea[0]!.p, eb[0]!.p) && near(ea[1]!.p, eb[1]!.p))
    || (near(ea[0]!.p, eb[1]!.p) && near(ea[1]!.p, eb[0]!.p));
  return ends && near(ma, mb);
}

/** The run of input edges a sweep path follows from `start`: out from each of
 *  its ends, edge by edge, taking at every joint the ONE edge that carries on
 *  most smoothly (end tangents within 10 degrees), until no edge does or the
 *  run comes back round to `start` (a closed rim). Returned in path order,
 *  `start` included.
 *
 *  Unlike tangentChain there is no plane guard: the rim of a dished or domed
 *  part rises and falls, and following it is the point. A joint where two
 *  edges carry on equally smoothly does not branch the path either: a sweep
 *  needs one spine, so the better aligned edge is taken and the other is left
 *  for a Shift-click.
 *
 *  The run only ever goes FORWARD, and only on the clicked edge's body. The
 *  direction is signed: the next edge has to leave the joint the way the run
 *  arrived, not merely lie along the same line, and an edge that redraws one
 *  already on the run is never taken. Where two bodies share a rim (a lid on a
 *  box) each has its own copy of every rim edge; an unsigned test scored the
 *  copy of the edge just walked as a perfect continuation, and the run turned
 *  back along it onto the other body. */
export function tangentPath(start: EdgeRef, all: readonly EdgeRef[], diag: number): EdgeRef[] {
  const joinTol = joinTolOf(diag);
  const used: EdgeRef[] = [start];
  const pool = all.filter((e) => e.body === start.body);
  const walk = (from: End | undefined): EdgeRef[] => {
    const out: EdgeRef[] = [];
    let end = from; // the run's leading end, `t` pointing on along it
    while (end) {
      let best: { edge: EdgeRef; next: End | undefined } | null = null;
      let bestDot = G1_COS;
      for (const cand of pool) {
        if (used.includes(cand)) continue;
        const ends = outEndsOf(cand);
        ends.forEach((oe, i) => {
          if (dist(end!.p, oe.p) > joinTol) return;
          const d = -end!.t.dot(oe.t); // entering cand travels against its end's `out`
          if (d < bestDot) return;
          if (used.some((u) => sameCurve(u, cand, joinTol))) return;
          bestDot = d;
          best = { edge: cand, next: ends[1 - i] };
        });
      }
      if (!best) break;
      const { edge, next } = best as { edge: EdgeRef; next: End | undefined };
      used.push(edge);
      out.push(edge);
      end = next;
    }
    return out;
  };
  const [head, tail] = outEndsOf(start);
  const forward = walk(tail);
  const backward = walk(head); // nothing left for it once a closed rim came round
  return [...backward.reverse(), start, ...forward];
}
