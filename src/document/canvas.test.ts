// Canvas placement math (document/canvas.ts): where the picture's corners land
// on its plane, how a calibration rescales it, and which plane it is on.
// Measured in WORLD space through the same corner function the viewport draws
// with (canvasLayer.canvasWorldCorners), so a test cannot pass on numbers the
// screen does not show.
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import type { CanvasRef, Feature, PlaneDef } from "../types";
import {
  MAX_CANVASES, calibrateCanvas, canvasCorners, canvasHeight, canvasPlaneOf, imageToPlane, movedCanvas, nextCanvasId,
  onImage, pixelToPlane, planeToImage, planeToPixel, refacedPlane, sanitizeCanvases, sanitizeFaceSelector, uprightRotation,
} from "./canvas";
import { canvasWorldCorners } from "../viewport/canvasLayer";
import { SketchPlane } from "../sketch/plane";

const HASH = "a".repeat(64);
const canvas = (over: Partial<CanvasRef> = {}): CanvasRef => ({
  id: "cv1",
  name: "photo",
  image: { hash: HASH, ext: "png", width: 400, height: 200 },
  plane: "XY",
  x: 0,
  y: 0,
  rotation: 0,
  width: 100,
  opacity: 0.5,
  ...over,
});

/** A plane tilted off every axis, the shape a body face's plane has. */
const n = new THREE.Vector3(1, 2, 3).normalize();
const x0 = new THREE.Vector3(3, -1, 0.3);
const xd = x0.clone().sub(n.clone().multiplyScalar(x0.dot(n))).normalize();
const TILTED: PlaneDef = { origin: [12, -7, 31], normal: [n.x, n.y, n.z], xdir: [xd.x, xd.y, xd.z] };

const close = (a: number, b: number, eps = 1e-9) => expect(Math.abs(a - b)).toBeLessThan(eps);
const dist = (a: THREE.Vector3, b: THREE.Vector3) => a.distanceTo(b);

describe("placement on the plane", () => {
  it("keeps the image's aspect ratio", () => {
    expect(canvasHeight(canvas())).toBe(50);
    expect(canvasHeight(canvas({ image: { hash: HASH, ext: "png", width: 300, height: 600 } }))).toBe(200);
  });

  it("puts the centre at (x, y) and the corners a width and a height apart", () => {
    const c = canvas({ x: 10, y: -4 });
    const [tl, tr, br, bl] = canvasCorners(c);
    expect(tl).toEqual([-40, 21]);
    expect(tr).toEqual([60, 21]);
    expect(br).toEqual([60, -29]);
    expect(bl).toEqual([-40, -29]);
  });

  it("rotates counter-clockwise about the centre", () => {
    const c = canvas({ x: 5, y: 5, rotation: 90 });
    const [x, y] = imageToPlane(c, 0.5, 0); // the middle of the right edge
    close(x, 5);
    close(y, 55); // 50 mm (half the width) straight up
  });

  it("flips mirror the picture before it is rotated", () => {
    const flipped = canvas({ flipX: true });
    const [x] = imageToPlane(flipped, 0.5, 0.25); // the picture's right side...
    close(x, -50); // ...is on the left
    const both = canvas({ flipY: true, rotation: 90 });
    const [bx, by] = imageToPlane(both, 0, 0.5); // the picture's top...
    close(bx, 25); // ...rotated 90 degrees lands on +x, because it was mirrored to the bottom first
    close(by, 0);
  });

  it("planeToImage undoes imageToPlane under rotation, flips and an offset", () => {
    const c = canvas({ x: -3, y: 8, rotation: 37, flipX: true, flipY: true, width: 64 });
    for (const [u, v] of [[0.5, 0.5], [-0.2, 0.31], [0, 0], [0.49, -0.5]] as const) {
      const [x, y] = imageToPlane(c, u, v);
      const [u2, v2] = planeToImage(c, x, y);
      close(u2, u);
      close(v2, v);
    }
    expect(onImage(c, ...imageToPlane(c, 0.4, -0.4))).toBe(true);
    expect(onImage(c, ...imageToPlane(c, 0.6, 0))).toBe(false);
  });

  it("lies in a tilted face plane at the right world size, rotated in that plane", () => {
    const c = canvas({ plane: TILTED, x: 20, y: -10, rotation: 30, width: 80, flipX: true });
    const [tl, tr, br, bl] = canvasWorldCorners(c, TILTED, 0);
    // width and height in WORLD mm, whatever the plane's tilt
    close(dist(tl!, tr!), 80, 1e-6);
    close(dist(tr!, br!), 40, 1e-6);
    close(dist(tl!, br!), Math.hypot(80, 40), 1e-6);
    // every corner on the plane
    const sp = new SketchPlane(TILTED);
    for (const p of [tl!, tr!, br!, bl!]) close(p.clone().sub(sp.origin).dot(sp.n), 0, 1e-9);
    // the centre is (20, -10) in the plane's own frame
    const mid = tl!.clone().add(br!).multiplyScalar(0.5);
    const m2 = sp.to2D(mid);
    close(m2.x, 20, 1e-9);
    close(m2.y, -10, 1e-9);
    // the top edge runs at 30 degrees to the plane's u axis, mirrored: TL->TR points along -u rotated by 30
    const edge = sp.to2D(tr!).sub(sp.to2D(tl!));
    close(Math.atan2(edge.y, edge.x), Math.atan2(-Math.sin(Math.PI / 6), -Math.cos(Math.PI / 6)), 1e-9);
  });

  it("floats off its plane by the lift, toward the normal", () => {
    const sp = new SketchPlane(TILTED);
    const [p] = canvasWorldCorners(canvas({ plane: TILTED }), TILTED, 0.01);
    close(p!.clone().sub(sp.origin).dot(sp.n), 0.01, 1e-9);
  });

  it("a drag moves it by exactly the drag", () => {
    expect(movedCanvas(canvas({ x: 1, y: 2 }), [10, 10], [13, 6])).toEqual({ x: 4, y: -2 });
  });
});

describe("calibrate", () => {
  it("scales about the first point so the two points end up the typed distance apart", () => {
    const c = canvas({ x: 7, y: -3, rotation: 23, flipY: true });
    const p1 = imageToPlane(c, -0.3, 0.1);
    const p2 = imageToPlane(c, 0.35, -0.2);
    const next = calibrateCanvas(c, p1, p2, 250)!;
    const after = { ...c, ...next };
    // the SAME image points, measured after
    const q1 = imageToPlane(after, -0.3, 0.1);
    const q2 = imageToPlane(after, 0.35, -0.2);
    close(q1[0], p1[0], 1e-9); // the first point has not moved
    close(q1[1], p1[1], 1e-9);
    close(Math.hypot(q2[0] - q1[0], q2[1] - q1[1]), 250, 1e-9);
    // rotation and flips untouched, aspect kept
    expect(after.rotation).toBe(23);
    expect(after.flipY).toBe(true);
    close(canvasHeight(after) / after.width, canvasHeight(c) / c.width);
  });

  it("calibrated world width on a tilted plane is what the calibration implies", () => {
    // two points 30% of the width apart, horizontally on the picture, told to be 42 mm apart:
    // the whole picture is then 140 mm wide in the world
    const c = canvas({ plane: TILTED, rotation: -12, width: 55 });
    const next = calibrateCanvas(c, imageToPlane(c, -0.1, 0), imageToPlane(c, 0.2, 0), 42)!;
    const [tl, tr] = canvasWorldCorners({ ...c, ...next }, TILTED, 0);
    close(dist(tl!, tr!), 140, 1e-6);
  });

  it("refuses two points in one place, and a distance that is not positive", () => {
    const c = canvas();
    expect(calibrateCanvas(c, [1, 1], [1, 1], 10)).toBeNull();
    expect(calibrateCanvas(c, [0, 0], [1, 0], 0)).toBeNull();
    expect(calibrateCanvas(c, [0, 0], [1, 0], -5)).toBeNull();
    expect(calibrateCanvas(c, [0, 0], [1, 0], Number.NaN)).toBeNull();
    expect(calibrateCanvas(c, [0, 0], [1, 0], Infinity)).toBeNull();
  });
});

describe("which plane a canvas is on", () => {
  const datum = { id: "d1", type: "datumPlane", plane: "XY", offset: 15 } as Feature;

  it("follows a datum plane's offset, the way a sketch on it does", () => {
    const c = canvas({ planeId: "d1", plane: { origin: [0, 0, 5], normal: [0, 0, 1], xdir: [1, 0, 0] } });
    const p = canvasPlaneOf(c, undefined, [datum], new Map()) as PlaneDef;
    expect(p.origin).toEqual([0, 0, 15]);
  });

  it("uses the re-found face plane when there is one, else the cached plane", () => {
    const cached: PlaneDef = { origin: [0, 0, 10], normal: [0, 0, 1], xdir: [1, 0, 0] };
    const moved: PlaneDef = { origin: [0, 0, 14], normal: [0, 0, 1], xdir: [1, 0, 0] };
    const c = canvas({ plane: cached, face: { kind: "face", by: "match", fp: { centroid: [0, 0, 10], normal: [0, 0, 1] }, body: "body1" } });
    expect(canvasPlaneOf(c, undefined, [], new Map([["cv1", moved]]))).toBe(moved);
    expect(canvasPlaneOf(c, undefined, [], new Map())).toBe(cached);
  });

  it("never picks up a FEATURE's resolved plane by sharing its id", () => {
    const c = canvas({ id: "f1" });
    const featurePlane: PlaneDef = { origin: [9, 9, 9], normal: [0, 0, 1], xdir: [1, 0, 0] };
    expect(canvasPlaneOf(c, { f1: featurePlane }, [], new Map())).toBe("XY");
  });

  it("re-derives a moved face's plane the way the sidecar does for a sketch", () => {
    const cached: PlaneDef = { origin: [0, 0, 10], normal: [0, 0, 1], xdir: [1, 0, 0] };
    // the face rose to z = 14 and its fingerprint normal points the other way
    const p = refacedPlane(cached, [5, 6, 14], [0, 0, -1])!;
    expect(p.normal).toEqual([0, 0, 1]); // flipped back to the cached side
    expect(p.origin).toEqual([0, 0, 14]); // the world origin projected onto it, not the centroid
    expect(p.xdir).toEqual([1, 0, 0]); // no in-plane spin
    // a tilt keeps the x axis as close to the old one as the new plane allows
    const tilt = refacedPlane(cached, [0, 0, 10], [0.1, 0, 1])!;
    const xdir = new THREE.Vector3(...tilt.xdir);
    close(xdir.dot(new THREE.Vector3(...tilt.normal)), 0, 1e-12);
    expect(xdir.x).toBeGreaterThan(0.99);
    expect(refacedPlane(cached, [0, 0, 0], [0, 0, 0])).toBeNull();
  });
});

describe("ids and untrusted files", () => {
  it("gives canvases their own id space", () => {
    expect(nextCanvasId([])).toBe("cv1");
    expect(nextCanvasId([canvas({ id: "cv2" }), canvas({ id: "cv7" }), canvas({ id: "f9" })])).toBe("cv8");
  });

  it("keeps a well-formed canvas exactly", () => {
    const good = canvas({ planeId: "d1", flipX: true, locked: true, hidden: true, onTop: true, rotation: 12 });
    expect(sanitizeCanvases([good])).toEqual([good]);
  });

  it("drops what a hostile or damaged file could put there", () => {
    const bad: unknown[] = [
      null, 7, "x",
      canvas({ id: "" }),
      { ...canvas({ id: "h1" }), image: { hash: "../../etc/passwd", ext: "png", width: 1, height: 1 } },
      { ...canvas({ id: "h2" }), image: { hash: HASH, ext: "svg", width: 1, height: 1 } },
      { ...canvas({ id: "h3" }), image: { hash: HASH, ext: "png", width: 0, height: 1 } },
      { ...canvas({ id: "h4" }), width: Number.NaN },
      { ...canvas({ id: "h5" }), width: -3 },
      { ...canvas({ id: "h6" }), plane: "ZZ" },
      { ...canvas({ id: "h7" }), plane: { origin: [0, 0], normal: [0, 0, 1], xdir: [1, 0, 0] } },
      { ...canvas({ id: "h8" }), x: "1" },
    ];
    expect(sanitizeCanvases(bad)).toEqual([]);
    expect(sanitizeCanvases({ not: "an array" })).toEqual([]);
    // a duplicate id is kept once; an out-of-range opacity is clamped; junk flags are dropped
    const dup = sanitizeCanvases([canvas(), canvas(), { ...canvas({ id: "cv2" }), opacity: 7, locked: "yes" }]);
    expect(dup.map((c) => c.id)).toEqual(["cv1", "cv2"]);
    expect(dup[1]!.opacity).toBe(1);
    expect(dup[1]!.locked).toBeUndefined();
  });
});

describe("upright on a wall", () => {
  /** pickFacePlane's frame for a vertical face: x axis world Z. */
  const wall = (n: [number, number, number]): PlaneDef => ({ origin: [0, 0, 0], normal: n, xdir: [0, 0, 1] });

  it("turns the picture so its top points to world +Z on every side face", () => {
    for (const n of [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0.6, -0.8, 0]] as [number, number, number][]) {
      const plane = wall(n);
      const c = canvas({ plane, rotation: uprightRotation(plane) });
      const [tl, , , bl] = canvasWorldCorners(c, plane, 0);
      const up = tl!.clone().sub(bl!).normalize();
      close(up.z, 1, 1e-9); // bottom-left to top-left is straight up
    }
  });

  it("CONTROL: without it, the picture on a side face lies on its side", () => {
    const plane = wall([0, -1, 0]);
    const [tl, , , bl] = canvasWorldCorners(canvas({ plane }), plane, 0);
    close(tl!.clone().sub(bl!).normalize().z, 0, 1e-9);
  });

  it("leaves horizontal planes and the upright origin planes at 0", () => {
    expect(uprightRotation("XY")).toBe(0);
    expect(uprightRotation("XZ")).toBe(0);
    expect(uprightRotation("YZ")).toBe(0);
    expect(uprightRotation({ origin: [0, 0, 5], normal: [0, 0, -1], xdir: [1, 0, 0] })).toBe(0);
    expect(uprightRotation(wall([0, -1, 0]))).toBe(-90);
  });

  it("stands upright on a sloped face too", () => {
    const n = new THREE.Vector3(0, -1, 1).normalize();
    const plane: PlaneDef = { origin: [0, 0, 0], normal: [n.x, n.y, n.z], xdir: [1, 0, 0] };
    const c = canvas({ plane, rotation: uprightRotation(plane) });
    const [tl, , , bl] = canvasWorldCorners(c, plane, 0);
    const up = tl!.clone().sub(bl!).normalize();
    const zOnPlane = new THREE.Vector3(0, 0, 1).projectOnPlane(n).normalize();
    close(up.dot(zOnPlane), 1, 1e-9);
  });
});

describe("calibration points in image pixels", () => {
  it("pixelToPlane and planeToPixel are each other's inverse", () => {
    const c = canvas({ x: 3, y: -9, rotation: 33, flipX: true });
    const [x, y] = pixelToPlane(c, 120, 45);
    const [px, py] = planeToPixel(c, x, y);
    close(px, 120, 1e-9);
    close(py, 45, 1e-9);
    expect(pixelToPlane(c, 200, 100)).toEqual([3, -9]); // the centre pixel is the centre
  });

  it("an edit between the clicks and Apply still scales about the clicked spot of the picture", () => {
    const before = canvas({ width: 100 });
    // clicked: pixel (100, 60) and (300, 60), 50 mm apart on the picture as it was
    const p1 = planeToPixel(before, ...pixelToPlane(before, 100, 60));
    const p2 = planeToPixel(before, ...pixelToPlane(before, 300, 60));
    // then moved and turned in the panel
    const edited = { ...before, x: 40, y: 12, rotation: 25 };
    const next = { ...edited, ...calibrateCanvas(edited, pixelToPlane(edited, ...p1), pixelToPlane(edited, ...p2), 80)! };
    const a = pixelToPlane(next, 100, 60), b = pixelToPlane(next, 300, 60);
    close(Math.hypot(b[0] - a[0], b[1] - a[1]), 80, 1e-9);
    const a0 = pixelToPlane(edited, 100, 60);
    close(a[0], a0[0], 1e-9); // the first spot stayed where the edited picture had it
    close(a[1], a0[1], 1e-9);
  });
});

describe("sanitising, bounds and the face reference", () => {
  const face = { kind: "face", by: "match", fp: { centroid: [1, 2, 3], normal: [0, 0, 1], area: 12, surface: "plane" }, body: "body1" };

  it("keeps a well-formed face fingerprint, and only its known fields", () => {
    const got = sanitizeFaceSelector({ ...face, fp: { ...face.fp, evil: "x" }, extra: { a: 1 } });
    expect(got).toEqual(face);
  });

  it("drops a bad face reference but keeps the canvas on its plane", () => {
    for (const bad of [
      { ...face, kind: "edge" },
      { ...face, by: "all" },
      { ...face, fp: { centroid: [1, 2], normal: [0, 0, 1] } },
      { ...face, fp: { ...face.fp, normal: [0, 0, Number.NaN] } },
      { ...face, fp: { ...face.fp, surface: "hyperbolic" } },
      { ...face, body: "../../etc" },
      { ...face, nth: -1 },
      "face",
    ]) {
      const [c] = sanitizeCanvases([{ ...canvas(), face: bad }]);
      expect(c, JSON.stringify(bad)).toBeDefined();
      expect(c!.face, JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("refuses placements past a kilometre, and keeps rotation within a turn", () => {
    expect(sanitizeCanvases([canvas({ x: 2e6 })])).toEqual([]);
    expect(sanitizeCanvases([canvas({ width: 5e6 })])).toEqual([]);
    // a 1000:1 image whose height would be past the bound
    expect(sanitizeCanvases([canvas({ width: 9e5, image: { hash: HASH, ext: "png", width: 1, height: 1000 } })])).toEqual([]);
    expect(sanitizeCanvases([canvas({ rotation: 1e12 })])).toEqual([]);
    expect(sanitizeCanvases([canvas({ rotation: 725 })])[0]!.rotation).toBe(5);
  });

  it("reads at most MAX_CANVASES", () => {
    const many = Array.from({ length: MAX_CANVASES + 10 }, (_, i) => canvas({ id: `cv${i + 1}` }));
    expect(sanitizeCanvases(many)).toHaveLength(MAX_CANVASES);
  });
});
