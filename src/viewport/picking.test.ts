// The occlusion tolerance for edge picking, and the edge-priority BAND.
//
// pickEdge ranks candidates by SCREEN distance, not depth, which is right when
// choosing between edges you can actually see. It also meant an edge on the FAR
// side of the body could take the click: the raycaster reports it, and it is
// often nearer the cursor in screen space than any visible edge. Edge materials
// are depthTest:true, so that edge is not even drawn where it was winning.
//
// The reported symptom (task #56) was that small faces lose most of their
// clickable pixels head-on and ALL of them at 60 degrees. Occluded edges are
// one half of that cause and are fixed above; the screen-space band is the
// other half, and it is what "the edge band on a small face" below pins.
//
// These tests pin the tolerance, because getting it wrong in either direction
// is silently bad: too tight and an edge lying ON the surface it bounds stops
// being pickable; too loose and the far side of a thin plate keeps winning.
import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { EDGE_NEAR_PX, Picker, edgeBandPx, faceScreenExtentPx, worldPerPixel } from "./picking";
import { buildBodyMesh } from "./render";
import type { ModelView } from "./render";
import type { RebuildResult } from "../types";

const HEIGHT_PX = 800;

describe("worldPerPixel", () => {
  it("scales with distance under perspective", () => {
    const c = new THREE.PerspectiveCamera(45, 1.6, 0.1, 10000);
    const near = worldPerPixel(c, 300, HEIGHT_PX);
    const far = worldPerPixel(c, 600, HEIGHT_PX);
    expect(far / near).toBeCloseTo(2, 6);
    // sanity: a 45 degree fov at 300mm over 800px is a few tenths of a mm
    expect(near).toBeGreaterThan(0.2);
    expect(near).toBeLessThan(0.4);
  });

  it("ignores distance under orthographic, where a pixel is a fixed size", () => {
    const o = new THREE.OrthographicCamera(-80, 80, 50, -50, -1000, 1000);
    expect(worldPerPixel(o, 300, HEIGHT_PX)).toBeCloseTo(worldPerPixel(o, 1200, HEIGHT_PX), 12);
    expect(worldPerPixel(o, 300, HEIGHT_PX)).toBeCloseTo(100 / HEIGHT_PX, 12);
  });

  it("follows ortho zoom, so zooming in tightens the tolerance too", () => {
    const o = new THREE.OrthographicCamera(-80, 80, 50, -50, -1000, 1000);
    const wide = worldPerPixel(o, 300, HEIGHT_PX);
    o.zoom = 4;
    expect(worldPerPixel(o, 300, HEIGHT_PX)).toBeCloseTo(wide / 4, 12);
  });

  it("returns 0 rather than dividing by a zero-height viewport", () => {
    const c = new THREE.PerspectiveCamera(45, 1.6, 0.1, 10000);
    expect(worldPerPixel(c, 300, 0)).toBe(0);
  });
});

describe("the occlusion cutoff pick() derives from it", () => {
  // pick() admits an edge at up to faceDistance + 2 * worldPerPixel
  const cutoff = (cam: THREE.Camera, faceDist: number) =>
    faceDist + 2 * worldPerPixel(cam, faceDist, HEIGHT_PX);

  it("keeps an edge lying on the face it bounds", () => {
    const c = new THREE.PerspectiveCamera(45, 1.6, 0.1, 10000);
    // same depth as the surface, give or take raycast/line-width slop
    expect(300.05).toBeLessThanOrEqual(cutoff(c, 300));
  });

  it("rejects the far edge of a THIN plate, which is the case that matters", () => {
    // A 2mm plate at 300mm. This is why the tolerance cannot be a percentage of
    // the view distance: 2mm is 0.67% of 300mm, so any sane percentage would
    // admit it — and thin plates are exactly where small faces live.
    const c = new THREE.PerspectiveCamera(45, 1.6, 0.1, 10000);
    expect(302).toBeGreaterThan(cutoff(c, 300));
  });

  it("rejects the far side of an ordinary body by a wide margin", () => {
    const c = new THREE.PerspectiveCamera(45, 1.6, 0.1, 10000);
    expect(400).toBeGreaterThan(cutoff(c, 300)); // 100mm cube
  });

  it("stays tight when zoomed right in, where world units are small", () => {
    const c = new THREE.PerspectiveCamera(45, 1.6, 0.1, 10000);
    // 5mm from a detail: a pixel is ~5um, so even 0.05mm behind is rejected
    expect(5.05).toBeGreaterThan(cutoff(c, 5));
    expect(5.00002).toBeLessThanOrEqual(cutoff(c, 5));
  });
});

// --- The edge band on a small face (task #56) -------------------------------
//
// Field report: a small face on a tilted view cannot be selected at all. The
// configuration it was measured in is 45 degree fov, 1440x900, face at 300mm,
// which puts one screen pixel at ~0.276mm — so a 3mm face is ~10.9px across and
// a fixed 3px edge halo on all four borders eats most or all of it.
//
// The model below is analytic and deterministic on purpose: the clickable area
// of a w x h px face with a `band` px halo inside each border. It is a model of
// the pick, not the pick itself — it proves the BAND POLICY, and only the
// hand-test in the app proves the extent is measured against the right face.
const FOV = 45;
const VIEW_W = 1440;
const VIEW_H = 900;
const FACE_DIST = 300;

const bandCam = new THREE.PerspectiveCamera(FOV, VIEW_W / VIEW_H, 0.1, 10000);
/** mm -> screen px in the measured configuration (reuses the shipped helper
 *  rather than re-deriving tan(fov/2), so the test cannot drift from pick()). */
const px = (mm: number) => mm / worldPerPixel(bandCam, FACE_DIST, VIEW_H);

/** Fraction of a w x h px face that is further than `band` px from every border
 *  — i.e. the part of it that resolves as a FACE rather than as one of its
 *  bounding edges. */
const clickable = (w: number, h: number, band: number) =>
  Math.max(0, 1 - (2 * band) / w) * Math.max(0, 1 - (2 * band) / h);

/** A row of the field table: a square face of `mm` seen at `tiltDeg`, which
 *  foreshortens one screen dimension by cos(tilt). */
const row = (mm: number, tiltDeg: number) => {
  const w = px(mm);
  const h = px(mm) * Math.cos((tiltDeg * Math.PI) / 180);
  return {
    w,
    h,
    before: clickable(w, h, EDGE_NEAR_PX),
    after: clickable(w, h, edgeBandPx(Math.min(w, h))),
  };
};

describe("the edge band on a small face (task #56)", () => {
  it("makes a 3mm face head-on go from a fifth clickable to over a third", () => {
    const r = row(3, 0);
    expect(r.w).toBeCloseTo(10.86, 2);
    expect(r.h).toBeCloseTo(10.86, 2);
    expect(r.before).toBeCloseTo(0.2, 3);
    expect(r.after).toBeCloseTo(0.36, 3);
  });

  it("makes a 3mm face at 60 degrees clickable AT ALL — the field report", () => {
    const r = row(3, 60);
    expect(r.w).toBeCloseTo(10.86, 2);
    expect(r.h).toBeCloseTo(5.43, 2);
    // 11 x 5 px with a 3px halo on all four borders: not one pixel of it is a
    // face. This is the reported bug, reproduced as a number.
    expect(r.before).toBe(0);
    expect(r.after).toBeCloseTo(0.48, 3);
  });

  it("helps a 6mm face at 60 degrees too — its SHORT side is what matters", () => {
    // 22 x 11 px. The long side is well past the cap; the band still shrinks,
    // because the policy reads the SMALLER dimension. A "faces wider than 22px
    // are unchanged" reading of the cap would be wrong here.
    const r = row(6, 60);
    expect(r.w).toBeCloseTo(21.73, 2);
    expect(r.h).toBeCloseTo(10.86, 2);
    expect(r.before).toBeCloseTo(0.324, 3);
    expect(r.after).toBeCloseTo(0.48, 3);
  });

  it("leaves an ordinary face bit-identical — the safety property", () => {
    // 87 x 43 px: both dimensions clear EDGE_NEAR_PX / 0.2 = 15px, so the cap
    // holds the band at 3px and this pick is the same pick as before the
    // change. toBe on the raw float, not toBeCloseTo: "unchanged" means equal.
    const r = row(24, 60);
    expect(r.after).toBe(r.before);
    expect(edgeBandPx(Math.min(r.w, r.h))).toBe(EDGE_NEAR_PX);
  });

  it("FAILS if the band ever reverts to a constant", () => {
    // The pair is the point: a constant band satisfies the second and cannot
    // satisfy the first. This is the test that has to go red if edgeBandPx is
    // replaced by `return EDGE_NEAR_PX`.
    expect(edgeBandPx(px(3) * Math.cos(Math.PI / 3))).toBeLessThan(EDGE_NEAR_PX);
    expect(edgeBandPx(px(24) * Math.cos(Math.PI / 3))).toBe(EDGE_NEAR_PX);
  });

  it("never grows as the face shrinks", () => {
    let prev = 0;
    for (let e = 0; e <= 40; e += 0.25) {
      const b = edgeBandPx(e);
      expect(b).toBeGreaterThanOrEqual(prev);
      prev = b;
    }
  });

  it("keeps a floor, so a tiny face's edges stay selectable", () => {
    // A 1mm face at 300mm is under 4px. Scaling all the way down would leave it
    // no edge halo at all and its bounding edges would become unpickable in
    // general selection — the opposite complaint.
    expect(edgeBandPx(px(1))).toBe(0.75);
    expect(edgeBandPx(0)).toBe(0.75);
  });

  it("engages the cap exactly at 15px of minimum screen extent", () => {
    expect(edgeBandPx(14.9)).toBeLessThan(EDGE_NEAR_PX);
    expect(edgeBandPx(15)).toBe(EDGE_NEAR_PX);
    expect(edgeBandPx(Infinity)).toBe(EDGE_NEAR_PX);
  });
});

// --- Measuring the face's screen extent -------------------------------------
//
// These cover the ways the measurement can go WRONG rather than its arithmetic.
// Every bail-out must return Infinity, because Infinity is what makes
// edgeBandPx give EDGE_NEAR_PX, i.e. exactly today's behaviour — an implicit
// contract worth asserting rather than only documenting.
const FACE_ID = 7;

/** One `mm` square in the XY plane at world z = `z`, as the minimum a
 *  faceScreenExtentPx call needs: an indexed geometry plus its faceId -> local
 *  triangle map, exactly as buildBodyMesh produces. */
function quadBody(mm: number, z: number) {
  const h = mm / 2;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute(
    "position",
    new THREE.Float32BufferAttribute([-h, -h, z, h, -h, z, h, h, z, -h, h, z], 3),
  );
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  const mesh = new THREE.Mesh(geo);
  mesh.updateMatrixWorld();
  return { mesh, faceTriangles: new Map<number, number[]>([[FACE_ID, [0, 1]]]) };
}

const VIEW = { width: VIEW_W, height: VIEW_H };

describe("faceScreenExtentPx", () => {
  it("measures a 3mm face at 300mm as ~11px, which is the whole bug", () => {
    const cam = new THREE.PerspectiveCamera(FOV, VIEW_W / VIEW_H, 0.1, 10000);
    cam.position.set(0, 0, FACE_DIST);
    cam.updateMatrixWorld();
    expect(faceScreenExtentPx(quadBody(3, 0), FACE_ID, cam, VIEW)).toBeCloseTo(px(3), 2);
  });

  it("returns the SHORT side of a face, not its long one", () => {
    const cam = new THREE.PerspectiveCamera(FOV, VIEW_W / VIEW_H, 0.1, 10000);
    cam.position.set(0, 0, FACE_DIST);
    cam.updateMatrixWorld();
    // 3mm tall, 24mm wide: on a 1440x900 view the pixels are square, so the
    // short side must come back even though the long one is way past the cap.
    const h = 1.5;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      "position",
      new THREE.Float32BufferAttribute([-12, -h, 0, 12, -h, 0, 12, h, 0, -12, h, 0], 3),
    );
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    const mesh = new THREE.Mesh(geo);
    mesh.updateMatrixWorld();
    const body = { mesh, faceTriangles: new Map<number, number[]>([[FACE_ID, [0, 1]]]) };
    expect(faceScreenExtentPx(body, FACE_ID, cam, VIEW)).toBeCloseTo(px(3), 2);
  });

  it("refuses a face STRADDLING the camera, which reads as a zero-px sliver", () => {
    // The case that motivates the guard, and the one that bites: you are zoomed
    // in far enough that a big face passes the near plane. The vertices behind
    // it divide by a NEGATIVE w, so they land mirrored — here exactly on top of
    // the front ones, collapsing the face's height to 0px. Unguarded that reads
    // as the smallest face imaginable and hands it the 0.75px floor band, which
    // is the opposite of what a screen-filling face should get.
    const cam = new THREE.PerspectiveCamera(FOV, VIEW_W / VIEW_H, 0.1, 10000);
    cam.position.set(0, 0, 0);
    cam.updateMatrixWorld();
    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      "position",
      // spans z = -100 (in front) to z = +100 (behind the camera)
      new THREE.Float32BufferAttribute([-1.5, -1.5, -100, 1.5, -1.5, -100, 1.5, 1.5, 100, -1.5, 1.5, 100], 3),
    );
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    const mesh = new THREE.Mesh(geo);
    mesh.updateMatrixWorld();
    const body = { mesh, faceTriangles: new Map<number, number[]>([[FACE_ID, [0, 1]]]) };
    const extent = faceScreenExtentPx(body, FACE_ID, cam, VIEW);
    expect(extent).toBe(Infinity);
    // the sentinel must survive into the band — that is what actually matters
    expect(edgeBandPx(extent)).toBe(EDGE_NEAR_PX);
  });

  it("refuses a face ENTIRELY behind the camera, which reads as ~3px", () => {
    // Same poison, cheaper to see: 3mm at 1000mm behind divides by w = -1000 and
    // comes back as a plausible-looking 3px face. It is small enough to slip
    // past the big-face early exit, so only the guard catches it.
    const cam = new THREE.PerspectiveCamera(FOV, VIEW_W / VIEW_H, 0.1, 10000);
    cam.position.set(0, 0, 0);
    cam.updateMatrixWorld();
    const extent = faceScreenExtentPx(quadBody(3, 1000), FACE_ID, cam, VIEW);
    expect(extent).toBe(Infinity);
    expect(edgeBandPx(extent)).toBe(EDGE_NEAR_PX);
  });

  it("does NOT trip that guard under an ORTHOGRAPHIC camera", () => {
    // cameras.ts builds its ortho camera with near = -10000, so geometry at
    // POSITIVE view-space z is legitimately visible there. Writing the guard
    // the obvious way — `v.z >= 0`, "behind the camera" — would return the
    // sentinel for roughly half of every ortho pick and silently revert this
    // fix in that projection. Same frustum numbers as cameras.ts.
    const cam = new THREE.OrthographicCamera(-80, 80, 50, -50, -10000, 10000);
    cam.position.set(0, 0, 0);
    cam.updateMatrixWorld();
    const extent = faceScreenExtentPx(quadBody(1.5, 100), FACE_ID, cam, VIEW);
    expect(Number.isFinite(extent)).toBe(true);
    // 1.5mm across a 160mm-wide / 100mm-tall frustum on a 1440x900 view = 13.5px
    expect(extent).toBeCloseTo(13.5, 4);
    expect(edgeBandPx(extent)).toBeLessThan(EDGE_NEAR_PX);
  });

  it("returns the sentinel for an unknown faceId or a missing body", () => {
    const cam = new THREE.PerspectiveCamera(FOV, VIEW_W / VIEW_H, 0.1, 10000);
    cam.position.set(0, 0, FACE_DIST);
    cam.updateMatrixWorld();
    expect(faceScreenExtentPx(quadBody(3, 0), 999, cam, VIEW)).toBe(Infinity);
    expect(faceScreenExtentPx(undefined, FACE_ID, cam, VIEW)).toBe(Infinity);
  });

  it("early-exits a big face to the sentinel rather than walking it", () => {
    // Both dimensions past the cap pin the band at EDGE_NEAR_PX whatever the
    // remaining triangles do, so the walk stops. The observable is that the
    // answer is the sentinel, not the (also large) true extent.
    const cam = new THREE.PerspectiveCamera(FOV, VIEW_W / VIEW_H, 0.1, 10000);
    cam.position.set(0, 0, FACE_DIST);
    cam.updateMatrixWorld();
    const extent = faceScreenExtentPx(quadBody(24, 0), FACE_ID, cam, VIEW);
    expect(extent).toBe(Infinity);
    expect(edgeBandPx(extent)).toBe(EDGE_NEAR_PX);
  });
});

// --- A DENSELY tessellated face -------------------------------------------
//
// Review found the first cut of the walk cap breaking the very safety property
// this change is sold on. It read the FIRST 256 triangles of a face, and
// triangle order out of a UV-grid tessellator — or out of OCCT's BRepMesh — is
// spatially coherent, so those 256 are a couple of ROWS. A 100mm face at 300mm
// is 362 x 362 px, nowhere near small, and it measured 9.05px at an 80x80 grid
// and 2.29px at 158x158: a 1.81px and a 0.75px band instead of 3px, and its
// bounding edges stopped winning picks.
//
// This is not a corner: render.ts records 50,074 triangles on ONE hex-textured
// face, and textureTool applies to a FACE selector, so one faceId owns them all.
// Texture is the project's flagship feature.
//
// The pair below is what makes this a real oracle rather than a bail-out check:
// the big dense face must read as the sentinel, AND the dense thin fillet band
// must still read as 5px. "Return the sentinel whenever the walk is truncated"
// was the other proposed fix and it satisfies the first while abandoning the
// second, which is the whole point of the change.

/** A `mmW` x `mmH` face in the XY plane tessellated into an nx by ny grid,
 *  emitted ROW-MAJOR — the ordering that produced the bug. faceTriangles holds
 *  local triangle indices, the convention buildBodyMesh produces (render.ts). */
function gridBody(mmW: number, mmH: number, nx: number, ny: number) {
  const pos: number[] = [];
  for (let j = 0; j <= ny; j++)
    for (let i = 0; i <= nx; i++) pos.push(-mmW / 2 + (i * mmW) / nx, -mmH / 2 + (j * mmH) / ny, 0);
  const vid = (i: number, j: number) => j * (nx + 1) + i;
  const idx: number[] = [];
  for (let j = 0; j < ny; j++)
    for (let i = 0; i < nx; i++) {
      idx.push(vid(i, j), vid(i + 1, j), vid(i + 1, j + 1));
      idx.push(vid(i, j), vid(i + 1, j + 1), vid(i, j + 1));
    }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  const mesh = new THREE.Mesh(geo);
  mesh.updateMatrixWorld();
  return {
    mesh,
    faceTriangles: new Map<number, number[]>([
      [FACE_ID, Array.from({ length: idx.length / 3 }, (_, t) => t)],
    ]),
  };
}

/** screen px -> mm in the measured configuration (the inverse of px()). */
const worldMm = (screenPx: number) => screenPx * worldPerPixel(bandCam, FACE_DIST, VIEW_H);

const faceCam = () => {
  const c = new THREE.PerspectiveCamera(FOV, VIEW_W / VIEW_H, 0.1, 10000);
  c.position.set(0, 0, FACE_DIST);
  c.updateMatrixWorld();
  return c;
};

describe("faceScreenExtentPx on a densely tessellated face", () => {
  it("reads a BIG face as big however finely it is tessellated", () => {
    // The reviewer's exact case. 100mm at 300mm is 362 x 362 px; 158x158 is
    // 49,928 triangles, i.e. the hex-texture density render.ts measured.
    const cam = faceCam();
    for (const n of [40, 80, 158, 200]) {
      const extent = faceScreenExtentPx(gridBody(100, 100, n, n), FACE_ID, cam, VIEW);
      expect(extent, `${n}x${n} grid`).toBe(Infinity);
      expect(edgeBandPx(extent), `${n}x${n} grid`).toBe(EDGE_NEAR_PX);
    }
  });

  it("still reads a dense THIN face as thin — not a blanket bail-out", () => {
    // A fillet band, 5 x 900 px, tessellated 2,000 cells down its length. It
    // can never satisfy the early exit, so this is the case the cap exists for.
    // Returning the sentinel on truncation would pass the test above and lose
    // this one.
    const cam = faceCam();
    for (const ny of [1, 200, 2000]) {
      const extent = faceScreenExtentPx(gridBody(worldMm(5), worldMm(900), 1, ny), FACE_ID, cam, VIEW);
      expect(extent, `1x${ny} band`).toBeCloseTo(5, 5);
      expect(edgeBandPx(extent), `1x${ny} band`).toBeCloseTo(1, 5);
    }
  });

  it("does not ALIAS against the grid it is sampling", () => {
    // Sampling every k-th triangle is not enough. On a grid whose row is R
    // triangles, a k that is a multiple of R walks one COLUMN of the face and
    // re-creates the same under-measurement in the other axis. Each of these
    // is 2,048 triangles, so a uniform 2048/256 = 8 stride lands on one column
    // of the 4x256 grid: measured 10px, band 2px, on a 40 x 400 px face. The
    // shipped sequence is irrational-stepped, which cannot be periodic with R.
    const cam = faceCam();
    for (const [nx, ny] of [[4, 256], [8, 128], [2, 512], [16, 64]] as [number, number][]) {
      const extent = faceScreenExtentPx(gridBody(worldMm(40), worldMm(400), nx, ny), FACE_ID, cam, VIEW);
      expect(extent, `${nx}x${ny} grid`).toBe(Infinity);
    }
  });
});

// --- The gate in pick() itself ---------------------------------------------
//
// Everything above tests the band POLICY. Review then reverted pick()'s gate to
// the pre-change constant and the whole 702-test suite stayed green, plus tsc —
// the deliverable ("must FAIL if the band reverts to a constant") held for the
// helper and not for the code that ships. These drive a real Picker over a real
// buildBodyMesh/BodyEdges ModelView, so they fail on that revert.
//
// The trio is the point. Small-face-at-2px alone would pass a band of zero;
// on-the-line-at-0.5px alone would pass the old constant; big-face-at-2px is
// the safety property measured through the actual pick rather than argued.

const RECT = {
  left: 0, top: 0, width: VIEW_W, height: VIEW_H,
  right: VIEW_W, bottom: VIEW_H, x: 0, y: 0, toJSON: () => ({}),
} as DOMRect;

/** One rectangular body `wPx` x `hPx` on screen, centred, with its four border
 *  edges — built through buildBodyMesh so the faceTriangles convention and the
 *  BodyEdges pick table come from the producers, not from a hand-rolled copy. */
function rectView(wPx: number, hPx: number, scan = false): ModelView {
  const hw = worldMm(wPx) / 2;
  const hh = worldMm(hPx) / 2;
  const meta = { id: "b0", name: "b0", faceStart: 0, faceCount: 1, ...(scan ? { meshOnly: true as const } : {}) };
  // a scan has no B-rep, so it has no edges either
  const edges: RebuildResult["edges"] = scan ? [] : [
    { id: "L", points: [[-hw, -hh, 0], [-hw, hh, 0]], body: "b0" },
    { id: "R", points: [[hw, -hh, 0], [hw, hh, 0]], body: "b0" },
    { id: "B", points: [[-hw, -hh, 0], [hw, -hh, 0]], body: "b0" },
    { id: "T", points: [[-hw, hh, 0], [hw, hh, 0]], body: "b0" },
  ];
  const result = {
    mesh: {
      positions: [-hw, -hh, 0, hw, -hh, 0, hw, hh, 0, -hw, hh, 0],
      indices: [0, 1, 2, 0, 2, 3],
      faceIds: [0, 0],
    },
    edges,
    bbox: { min: [-hw, -hh, 0], max: [hw, hh, 0] },
    bodies: [meta],
  } as RebuildResult;
  const body = buildBodyMesh(result, meta, edges, new THREE.Vector2(VIEW_W, VIEW_H), undefined);
  return { bodies: [body], edges: body.edges.refs, orphanEdges: null, box: new THREE.Box3() };
}

/** Click `offsetPx` inside the LEFT border of a face `wPx` wide, vertically
 *  centred so the top/bottom edges are far away and the left edge is the only
 *  candidate at that distance. */
function pickInsideLeftBorder(view: ModelView, wPx: number, offsetPx: number) {
  const cam = faceCam();
  return new Picker().pick(VIEW_W / 2 - wPx / 2 + offsetPx, VIEW_H / 2, RECT, cam, view);
}

describe("pick() gates on the measured band, not on EDGE_NEAR_PX", () => {
  // 5 x 100 px: the short side is what the policy reads, so the band is 1px.
  const small = () => rectView(5, 100);
  // 200 x 200 px: both sides clear 15px, so the band is EDGE_NEAR_PX.
  const big = () => rectView(200, 200);

  it("gives a SMALL face a pixel the old 3px band would have taken", () => {
    // 2px inside the border of a 5px-wide face. Band is 1px, so this is a face
    // now and was an edge before — the field report, through the real pick.
    expect(pickInsideLeftBorder(small(), 5, 2)?.kind).toBe("face");
  });

  it("still gives the EDGE a click that is on the line", () => {
    // 0.5px from the border is inside even the 1px band. Without this the pair
    // above is satisfied by a band of zero, which would make a small face's
    // edges unselectable — the opposite complaint MIN_EDGE_BAND_PX exists for.
    expect(pickInsideLeftBorder(small(), 5, 0.5)?.kind).toBe("edge");
  });

  it("leaves an ORDINARY face's edge winning at that same 2px", () => {
    // The safety property, measured rather than argued: at 200 x 200 px the cap
    // holds the band at 3px, so 2px from the border is still the edge's.
    expect(pickInsideLeftBorder(big(), 200, 2)?.kind).toBe("edge");
    expect(pickInsideLeftBorder(big(), 200, 6)?.kind).toBe("face");
  });
});

// --- Corners (Extrude's start and end objects, GH #41) ----------------------
//
// pickVertex looks only at the edges the edge raycast reports near the cursor
// (on a large model, projecting both ends of every visible edge on every
// pointer move was the cost), and skips a corner hidden behind a surface, as
// pick() skips an edge there. Driven through a real Picker over real
// buildBodyMesh/BodyEdges bodies.

/** A flat square body `sizePx` across at depth `z` (0 = the face camera's
 *  focus), centred `dxPx` right of the screen centre, with its four edges. */
function squareBody(id: string, sizePx: number, z: number, dxPx = 0) {
  const h = worldMm(sizePx) / 2;
  const cx = worldMm(dxPx);
  const c = (x: number, y: number): [number, number, number] => [cx + x, y, z];
  const meta = { id, name: id, faceStart: 0, faceCount: 1 };
  const edges: RebuildResult["edges"] = [
    { id: `${id}L`, points: [c(-h, -h), c(-h, h)], body: id },
    { id: `${id}R`, points: [c(h, -h), c(h, h)], body: id },
    { id: `${id}B`, points: [c(-h, -h), c(h, -h)], body: id },
    { id: `${id}T`, points: [c(-h, h), c(h, h)], body: id },
  ];
  const result = {
    mesh: { positions: [...c(-h, -h), ...c(h, -h), ...c(h, h), ...c(-h, h)], indices: [0, 1, 2, 0, 2, 3], faceIds: [0, 0] },
    edges,
    bbox: { min: c(-h, -h), max: c(h, h) },
    bodies: [meta],
  } as RebuildResult;
  return buildBodyMesh(result, meta, edges, new THREE.Vector2(VIEW_W, VIEW_H), undefined);
}

const viewOf = (...bodies: ReturnType<typeof squareBody>[]): ModelView => ({
  bodies,
  edges: bodies.flatMap((b) => b.edges.refs),
  orphanEdges: null,
  box: new THREE.Box3(),
});

/** Where a world point lands on the face camera's screen. */
const onScreen = (p: [number, number, number]) => {
  const v = new THREE.Vector3(...p).project(faceCam());
  return { x: (v.x * 0.5 + 0.5) * VIEW_W, y: (-v.y * 0.5 + 0.5) * VIEW_H };
};

describe("pickVertex", () => {
  it("names the corner within reach, with the edges that end there", () => {
    const view = viewOf(squareBody("a", 200, 0));
    const corner = view.bodies[0]!.edges.refs[0]!.points[0]!; // a's bottom-left
    const s = onScreen(corner);
    const hit = new Picker().pickVertex(s.x + 3, s.y - 2, RECT, faceCam(), view, 8);
    expect(hit, "no corner 3.6 px from one").not.toBeNull();
    expect(hit!.point.distanceTo(new THREE.Vector3(...corner))).toBeLessThan(1e-9);
    expect(hit!.edges.map((e) => e.id).sort()).toEqual(["aB", "aL"]);
  });

  it("names nothing in the middle of an edge, or past the reach", () => {
    const view = viewOf(squareBody("a", 200, 0));
    const left = onScreen(view.bodies[0]!.edges.refs[0]!.points[0]!);
    expect(new Picker().pickVertex(left.x, VIEW_H / 2, RECT, faceCam(), view, 8)).toBeNull();
    expect(new Picker().pickVertex(left.x + 9, left.y, RECT, faceCam(), view, 8)).toBeNull();
  });

  it("skips a corner hidden behind another body's face", () => {
    // b's corners sit 20 mm behind a, under its face, at b's top-left
    const back = squareBody("b", 100, -20, 0);
    const corner = back.edges.refs.find((e) => e.id === "bT")!.points[0]!;
    const s = onScreen(corner);
    expect(new Picker().pickVertex(s.x, s.y, RECT, faceCam(), viewOf(back), 8), "precondition: b's corner alone is picked").not.toBeNull();
    expect(new Picker().pickVertex(s.x, s.y, RECT, faceCam(), viewOf(squareBody("a", 400, 0), back), 8)).toBeNull();
  });

  it("takes the corner in front of two on one pixel, not the nearer by a fraction", () => {
    // A prism seen square on, as a sketch on its top face sees it: its bottom
    // corner (20 mm further away) lands on its top corner's pixel. Here it is
    // a fifth of a pixel nearer the cursor, which used to win. The cursor is
    // outside both squares, so nothing hides either corner.
    const front = squareBody("a", 200, 0);
    const back = squareBody("b", (200.3 * (FACE_DIST + 20)) / FACE_DIST, -20);
    const top = front.edges.refs.find((e) => e.id === "aT")!.points[1]!; // top-right
    const below = onScreen(back.edges.refs.find((e) => e.id === "bT")!.points[1]!);
    const s = onScreen(top);
    expect(Math.hypot(below.x - s.x, below.y - s.y), "precondition: the two corners share a pixel").toBeLessThan(0.5);
    for (const view of [viewOf(front, back), viewOf(back, front)]) {
      const hit = new Picker().pickVertex(s.x + 3, s.y - 3, RECT, faceCam(), view, 8);
      expect(hit?.point.z, "the hidden corner below was taken").toBe(0);
      expect(hit!.edges.map((e) => e.id).sort()).toEqual(["aR", "aT"]);
    }
  });
});

describe("occluderAt", () => {
  it("is true only for a point behind the first surface under the cursor", () => {
    const view = viewOf(squareBody("a", 200, 0));
    const behind = new Picker().occluderAt(VIEW_W / 2, VIEW_H / 2, RECT, faceCam(), view);
    expect(behind(new THREE.Vector3(0, 0, 0)), "a point ON the face").toBe(false);
    expect(behind(new THREE.Vector3(0, 0, 5)), "a point in front of it").toBe(false);
    expect(behind(new THREE.Vector3(0, 0, -2)), "a point 2 mm behind it").toBe(true);
    const off = new Picker().occluderAt(10, 10, RECT, faceCam(), view);
    expect(off(new THREE.Vector3(0, 0, -50)), "no body under the cursor hides nothing").toBe(false);
  });
});

describe("pick() on an imported scan", () => {
  // The sidecar resolves every face selector against the B-rep, and a scan has
  // none: a face pick made from one would bind some OTHER body's face.
  const centre = (view: ModelView) => new Picker().pick(VIEW_W / 2, VIEW_H / 2, RECT, faceCam(), view);

  it("returns no face for a click on a scan", () => {
    expect(centre(rectView(200, 200, true))).toBeNull();
  });

  it("returns the face for the same click on a solid (the control)", () => {
    expect(centre(rectView(200, 200))?.kind).toBe("face");
  });
});

// --- What is not drawn is not picked: the edge tools and the eye ------------
//
// Round 0101. Three ways an edge that was not on screen got picked, all of
// them ending in a fillet on an edge the user never saw lit:
//  - the raycast target list was filtered by visibility ONCE per model view and
//    kept, and the eye toggle changes visibility without a new model view;
//  - the edge tools (Fillet, Chamfer, a sweep path) passed no occlusion test,
//    so the 13 px grab radius reached edges on the far side of the body;
//  - of two edges drawn on one line, the nearer by a rounding error won.
// Driven through a real Picker over real buildBodyMesh/BodyEdges bodies.

/** A square face with NO edges of its own: something to hide an edge behind,
 *  with no edge on its outline to take the pick instead. */
function bareFace(id: string, sizePx: number, z: number) {
  const h = worldMm(sizePx) / 2;
  const meta = { id, name: id, faceStart: 0, faceCount: 1 };
  const result = {
    mesh: { positions: [-h, -h, z, h, -h, z, h, h, z, -h, h, z], indices: [0, 1, 2, 0, 2, 3], faceIds: [0, 0] },
    edges: [],
    bbox: { min: [-h, -h, z], max: [h, h, z] },
    bodies: [meta],
  } as RebuildResult;
  return buildBodyMesh(result, meta, [], new THREE.Vector2(VIEW_W, VIEW_H), undefined);
}

/** Show or hide a body the way setModel's visibility-only path does. */
function eye(body: ReturnType<typeof squareBody>, shown: boolean) {
  body.mesh.visible = shown;
  body.edges.setBodyVisible(shown);
}

/** The middle of one of a square body's edges, on screen. */
const edgeMidOnScreen = (body: ReturnType<typeof squareBody>, id: string) => {
  const [a, b] = body.edges.refs.find((e) => e.id === id)!.points as [number, number, number][];
  return onScreen([(a![0] + b![0]) / 2, (a![1] + b![1]) / 2, (a![2] + b![2]) / 2]);
};

describe("the eye toggle, on the model view the picker has already seen", () => {
  it("stops picking the edges of a body hidden AFTER the first pick", () => {
    const a = squareBody("a", 100, 0, -150);
    const b = squareBody("b", 100, 0, 150);
    const view = viewOf(a, b);
    const picker = new Picker();
    const at = edgeMidOnScreen(b, "bR");
    expect(picker.pickEdge(at.x, at.y, RECT, faceCam(), view)?.edge.id, "precondition: shown, it is picked").toBe("bR");
    eye(b, false);
    expect(picker.pickEdge(at.x, at.y, RECT, faceCam(), view), "an edge of a hidden body was picked").toBeNull();
    expect(picker.pick(at.x, at.y, RECT, faceCam(), view), "a hidden body gave a hit").toBeNull();
  });

  it("picks the edges of a body shown AFTER the first pick", () => {
    const a = squareBody("a", 100, 0, -150);
    const b = squareBody("b", 100, 0, 150);
    eye(b, false);
    const view = viewOf(a, b);
    const picker = new Picker();
    const at = edgeMidOnScreen(b, "bR");
    expect(picker.pickEdge(at.x, at.y, RECT, faceCam(), view), "precondition: hidden, nothing").toBeNull();
    eye(b, true);
    expect(picker.pickEdge(at.x, at.y, RECT, faceCam(), view)?.edge.id, "the body is back and its edge cannot be picked").toBe("bR");
  });
});

describe("the edge tools' pick (the wide grab radius, with hiddenAt)", () => {
  const toolPick = (x: number, y: number, view: ModelView, cam: THREE.Camera = faceCam()) => {
    const picker = new Picker();
    return picker.pickEdge(x, y, RECT, cam, view, undefined, null, picker.hiddenAt(x, y, RECT, cam, view));
  };

  it("leaves out an edge behind the face under the cursor", () => {
    // b is 20 mm behind a, wholly under its face; the cursor is on a's face,
    // on the pixel b's left edge projects to, 150 px from any edge of a
    const back = squareBody("b", 100, -20);
    const view = viewOf(squareBody("a", 400, 0), back);
    const at = edgeMidOnScreen(back, "bL");
    expect(new Picker().pickEdge(at.x, at.y, RECT, faceCam(), view)?.edge.id, "precondition: with no test, the hidden edge is what the raycast finds").toBe("bL");
    expect(toolPick(at.x, at.y, view), "an edge behind the face was picked").toBeNull();
    expect(toolPick(at.x, at.y, viewOf(back))?.edge.id, "control: nothing in front, it is picked").toBe("bL");
  });

  it("keeps the far outline edge of a face seen at a shallow angle, from well inside the face", () => {
    // A 200 px square lying flat, looked at from 10 degrees above its plane.
    // Its far edge is the outline. From 8 px inside the face the cursor's ray
    // meets the face far nearer than that edge is, so a depth limit on the
    // CURSOR's ray (what pick() uses within 3 px) would drop it.
    const body = squareBody("a", 200, 0);
    const view = viewOf(body);
    const tilt = (80 * Math.PI) / 180;
    const cam = new THREE.PerspectiveCamera(FOV, VIEW_W / VIEW_H, 0.1, 10000);
    cam.position.set(0, -FACE_DIST * Math.sin(tilt), FACE_DIST * Math.cos(tilt));
    cam.up.set(0, 0, 1);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld();
    const far = body.edges.refs.find((e) => e.id === "aT")!.points as [number, number, number][];
    const v = new THREE.Vector3((far[0]![0] + far[1]![0]) / 2, far[0]![1], 0).project(cam);
    const x = (v.x * 0.5 + 0.5) * VIEW_W;
    const y = (-v.y * 0.5 + 0.5) * VIEW_H + 8; // 8 px toward the viewer: on the face
    const picker = new Picker();
    const onFace = picker.occluderAt(x, y, RECT, cam, view);
    expect(onFace(new THREE.Vector3(0, far[0]![1], 0)), "precondition: seen from the cursor's pixel, the outline edge is 'behind' the face").toBe(true);
    expect(toolPick(x, y, view, cam)?.edge.id, "the outline edge of the face under the cursor could not be picked").toBe("aT");
  });

  it("takes the edge in front of two drawn on one line", () => {
    // A box seen square on: the far top edge lands on the near top edge's
    // line, here a sixth of a pixel further out, so it is the NEARER of the
    // two to a cursor above the line. The cursor is outside both squares:
    // nothing hides either edge.
    const front = squareBody("a", 200, 0);
    const back = squareBody("b", (200.3 * (FACE_DIST + 20)) / FACE_DIST, -20);
    const near = edgeMidOnScreen(front, "aT");
    const farLine = edgeMidOnScreen(back, "bT");
    expect(near.y - farLine.y, "precondition: the far edge is the nearer to the cursor").toBeGreaterThan(0);
    expect(near.y - farLine.y, "precondition: the two edges share a pixel").toBeLessThan(0.5);
    for (const view of [viewOf(front, back), viewOf(back, front)]) {
      for (const above of [1, 2, 4]) {
        expect(toolPick(near.x, near.y - above, view)?.edge.id, `${above} px above the line the far edge was taken`).toBe("aT");
        expect(new Picker().pick(near.x, near.y - above, RECT, faceCam(), view), "the ordinary selection agrees").toMatchObject({ kind: "edge", edge: { id: "aT" } });
      }
    }
  });

  it("still takes the nearer of two edges that are NOT on one pixel", () => {
    // the back square's edge is 3 px outside the front one's: two lines
    const front = squareBody("a", 200, 0);
    const back = squareBody("b", (206 * (FACE_DIST + 20)) / FACE_DIST, -20);
    const near = edgeMidOnScreen(front, "aT");
    const farLine = edgeMidOnScreen(back, "bT");
    expect(near.y - farLine.y).toBeGreaterThan(2);
    expect(toolPick(near.x, farLine.y - 1, viewOf(front, back))?.edge.id, "beside the far line").toBe("bT");
    expect(toolPick(near.x, near.y + 1, viewOf(front, back))?.edge.id, "beside the near line").toBe("aT");
  });
});

/** One body, two faces, one edge: a rounded nose (face 0, a cylinder of
 *  radius 20 about a vertical axis 20 mm behind the focus, turned from facing
 *  the camera to `past` radians beyond its horizon on the right) and the wall
 *  that leaves it there going back (face 1). The edge "nose" is where they
 *  meet. Returns where that edge and the nose's horizon are on screen. */
function roundedNose(past = 0.09) {
  const R = 20;
  const h = worldMm(100);
  // the horizon as the face camera sees it: the eye is FACE_DIST + R from the axis
  const horizonAt = Math.acos(R / (FACE_DIST + R));
  const end = horizonAt + past;
  const at = (a: number, y: number): [number, number, number] => [R * Math.sin(a), y, -R + R * Math.cos(a)];
  const steps = 240;
  const positions: number[] = [];
  const indices: number[] = [];
  const faceIds: number[] = [];
  for (let i = 0; i <= steps; i++) positions.push(...at((end * i) / steps, -h), ...at((end * i) / steps, h));
  for (let i = 0; i < steps; i++) {
    const a = 2 * i;
    indices.push(a, a + 2, a + 3, a, a + 3, a + 1);
    faceIds.push(0, 0);
  }
  const lo = at(end, -h), hi = at(end, h);
  const n = positions.length / 3;
  positions.push(...lo, ...hi, lo[0] - 2, -h, lo[2] - 30, hi[0] - 2, h, hi[2] - 30);
  indices.push(n, n + 2, n + 3, n, n + 3, n + 1);
  faceIds.push(1, 1);
  const meta = { id: "r", name: "r", faceStart: 0, faceCount: 2 };
  const edges: RebuildResult["edges"] = [{ id: "nose", points: [lo, hi], body: "r" }];
  const result = { mesh: { positions, indices, faceIds }, edges, bbox: { min: [-R, -h, -60], max: [R, h, 0] }, bodies: [meta] } as RebuildResult;
  const body = buildBodyMesh(result, meta, edges, new THREE.Vector2(VIEW_W, VIEW_H), undefined);
  const edgeMid = at(end, 0);
  return { view: viewOf(body), edge: onScreen(edgeMid), horizon: onScreen(at(horizonAt, 0)), edgePoint: new THREE.Vector3(...edgeMid) };
}

/** ONE body of two separate solids: a bare 200 px cover at the focus (face 0,
 *  no edges) and a 100 px square `back` mm behind it with its four edges
 *  (face 1), its right edge `insidePx` inside the cover's right border. */
function coverAndSquareInOneBody(insidePx: number, back: number) {
  const scale = FACE_DIST / (FACE_DIST + back);
  const H = worldMm(200) / 2;
  const h = worldMm(100) / 2;
  const cx = worldMm((100 - insidePx) / scale - 50);
  const c = (x: number, y: number): [number, number, number] => [cx + x, y, -back];
  const meta = { id: "p", name: "p", faceStart: 0, faceCount: 2 };
  const edges: RebuildResult["edges"] = [
    { id: "pL", points: [c(-h, -h), c(-h, h)], body: "p" },
    { id: "pR", points: [c(h, -h), c(h, h)], body: "p" },
    { id: "pB", points: [c(-h, -h), c(h, -h)], body: "p" },
    { id: "pT", points: [c(-h, h), c(h, h)], body: "p" },
  ];
  const result = {
    mesh: {
      positions: [-H, -H, 0, H, -H, 0, H, H, 0, -H, H, 0, ...c(-h, -h), ...c(h, -h), ...c(h, h), ...c(-h, h)],
      indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
      faceIds: [0, 0, 1, 1],
    },
    edges,
    bbox: { min: [-H, -H, -back], max: [H, H, 0] },
    bodies: [meta],
  } as RebuildResult;
  const body = buildBodyMesh(result, meta, edges, new THREE.Vector2(VIEW_W, VIEW_H), undefined);
  return { view: viewOf(body), edge: onScreen([cx + h, 0, -back]), border: VIEW_W / 2 + 100 };
}

/** A body of `count` vertical edges and no face, the edges half a pixel
 *  apart about the screen centre at depth `z`. */
function lineStack(id: string, count: number, z: number) {
  const scale = FACE_DIST / (FACE_DIST - z);
  const h = worldMm(100);
  const meta = { id, name: id, faceStart: 0, faceCount: 0 };
  const edges: RebuildResult["edges"] = [];
  for (let i = 0; i < count; i++) {
    const x = worldMm((i - count / 2) * 0.5) / scale;
    edges.push({ id: `${id}${i}`, points: [[x, -h, z], [x, h, z]], body: id });
  }
  const result = { mesh: { positions: [], indices: [], faceIds: [] }, edges, bbox: { min: [-h, -h, z], max: [h, h, z] }, bodies: [meta] } as RebuildResult;
  return buildBodyMesh(result, meta, edges, new THREE.Vector2(VIEW_W, VIEW_H), undefined);
}

describe("pick() from empty canvas beside a body", () => {
  it("does not take an edge hidden behind that body", () => {
    // `cover` has no edge on its outline (a cylinder's side has none either).
    // b is wholly behind it, 20 mm back, its right edge 6 px inside cover's
    // right border. The cursor is 3 px outside the border, on nothing, so
    // there is no face under it to limit the depth by.
    const cover = bareFace("a", 200, 0);
    const scale = FACE_DIST / (FACE_DIST + 20); // how much smaller b draws, 20 mm back
    const back = squareBody("b", 100, -20, (100 - 6) / scale - 50);
    const edge = edgeMidOnScreen(back, "bR");
    const border = VIEW_W / 2 + 100;
    expect(border - edge.x, "precondition: the edge is 6 px inside the cover").toBeCloseTo(6, 3);
    const edgeId = (view: ModelView) => {
      const hit = new Picker().pick(border + 3, edge.y, RECT, faceCam(), view);
      return hit?.kind === "edge" ? hit.edge.id : hit;
    };
    expect(edgeId(viewOf(back)), "control: with nothing in front, it is picked from there").toBe("bR");
    expect(edgeId(viewOf(cover, back)), "an edge that is not drawn was picked from beside the body").toBeNull();
  });

  it("still takes an edge a fraction of a pixel inside the horizon of its own face", () => {
    // Where a fillet meets the wall below it: from most views that edge is a
    // hair inside the fillet's own horizon, with the fillet in front of it on
    // its exact pixel by far more than the depth allowance. Its line is drawn
    // all the same, half of it past the outline, and it is the outline edge of
    // the part.
    const { view, edge, horizon, edgePoint } = roundedNose();
    expect(horizon.x - edge.x, "precondition: the edge is inside the outline").toBeGreaterThan(0.1);
    expect(horizon.x - edge.x, "precondition: by less than a line's width").toBeLessThan(1);
    const behind = new Picker().occluderAt(edge.x, edge.y, RECT, faceCam(), view);
    expect(behind(edgePoint), "precondition: on its own pixel the rounded face is in front of it").toBe(true);
    for (const outside of [1, 3, 8]) {
      const hit = new Picker().pick(horizon.x + outside, edge.y, RECT, faceCam(), view);
      expect(hit, `${outside} px outside the outline`).toMatchObject({ kind: "edge", edge: { id: "nose" } });
    }
    // and the same answer from a body whose raycast tree is gone (the face's
    // own triangle list is read instead)
    view.bodies[0]!.mesh.geometry.disposeBoundsTree();
    expect(view.bodies[0]!.mesh.geometry.boundsTree ?? null, "precondition: no tree").toBeNull();
    expect(new Picker().pick(horizon.x + 3, edge.y, RECT, faceCam(), view), "without a raycast tree").toMatchObject({ kind: "edge", edge: { id: "nose" } });
  });

  it("does not take an edge of ANOTHER solid a pixel inside the outline, far behind it", () => {
    // What the pixels beside an edge were first asked for whatever covered it:
    // an edge 1.2 px inside the outline of a solid 20 mm in front of it passed
    // as drawn, because 1.5 px to one side of it there is empty canvas. An
    // idle edge line reaches 0.8 px from its centre: nothing of this one is
    // on screen. Seen along a row of cylinders, the rims of the ones behind
    // sit just inside the outline of the one in front like that.
    const scale = FACE_DIST / (FACE_DIST + 20);
    const back = squareBody("b", 100, -20, (100 - 1.2) / scale - 50);
    const edge = edgeMidOnScreen(back, "bR");
    const border = VIEW_W / 2 + 100;
    expect(border - edge.x, "precondition: the edge is 1.2 px inside the cover").toBeCloseTo(1.2, 3);
    const from = (view: ModelView, outside: number) => {
      const picker = new Picker();
      const hit = picker.pick(border + outside, edge.y, RECT, faceCam(), view);
      const tool = picker.pickEdge(border + outside, edge.y, RECT, faceCam(), view, undefined, null, picker.hiddenAt(border + outside, edge.y, RECT, faceCam(), view));
      return { select: hit?.kind === "edge" ? hit.edge.id : hit, tool: tool?.edge.id ?? null };
    };
    for (const outside of [1, 3, 8]) {
      expect(from(viewOf(back), outside), "control: with nothing in front, it is picked from there").toEqual({ select: "bR", tool: "bR" });
      // the solid in front as another body
      expect(from(viewOf(bareFace("a", 200, 0), back), outside), `${outside} px outside another body's outline`).toEqual({ select: null, tool: null });
    }
  });

  it("does not take it either when both solids are one body", () => {
    // A pattern's copies are ONE body of separate solids: the test is about
    // the FACE in front, not about which body it belongs to.
    const { view, edge, border } = coverAndSquareInOneBody(1.2, 20);
    expect(border - edge.x, "precondition: the edge is 1.2 px inside the cover").toBeCloseTo(1.2, 3);
    for (const outside of [1, 3, 8]) {
      const picker = new Picker();
      const x = border + outside;
      expect(picker.pick(x, edge.y, RECT, faceCam(), view), `${outside} px outside the outline`).toBeNull();
      expect(picker.pickEdge(x, edge.y, RECT, faceCam(), view, undefined, null, picker.hiddenAt(x, edge.y, RECT, faceCam(), view)), `the edge tools, ${outside} px outside`).toBeNull();
    }
  });

  it("asks once about an edge another face hides, not once per pixel beside it", () => {
    // 40 edges behind a cover, all within reach of the cursor and all hidden:
    // the pick that finds none drawn asks about every one of them. Five rays
    // each was 30 to 40 microseconds per hidden edge in the browser, and a
    // crowded view has thousands behind the face under the cursor.
    const cover = bareFace("a", 400, 0);
    const lines = lineStack("b", 40, -20);
    const view = viewOf(cover, lines);
    const picker = new Picker();
    const x = VIEW_W / 2, y = VIEW_H / 2;
    let rays = 0;
    const probe = (picker as unknown as { probe: THREE.Raycaster }).probe;
    const cast = probe.intersectObjects.bind(probe);
    probe.intersectObjects = ((...a: Parameters<typeof cast>) => { rays++; return cast(...a); }) as typeof probe.intersectObjects;
    expect(new Picker().pickEdge(x, y, RECT, faceCam(), view), "precondition: with no test one of them is picked").not.toBeNull();
    expect(picker.pickEdge(x, y, RECT, faceCam(), view, undefined, null, picker.hiddenAt(x, y, RECT, faceCam(), view))).toBeNull();
    expect(rays, "precondition: every hidden edge was asked about").toBeGreaterThanOrEqual(40);
    expect(rays, "rays cast for 40 hidden edges").toBeLessThanOrEqual(44);
  });
});
