// Which way up a sketch opens, and what the projection button does inside one.
//
// Opening a sketch squares the camera to the plane at the nearest of the four
// in-plane turns, so you keep your bearings. SketchMode.enter asks twice, with
// no frame in between, and the first pass switches to the ortho camera: the
// second then read that camera's world matrix, which only a render refreshes,
// so "the current up" came from whatever ortho had last drawn. After an XY
// sketch that is the top view's +Y, square to an XZ plane, and float noise chose
// between four tied candidates: the sketch opened upside down and mirrored.
import { beforeEach, describe, expect, it } from "vitest";
import * as THREE from "three";
import { harness } from "./rig.testkit";
import { Viewport } from "./viewport";
import { SketchPlane } from "../sketch/plane";
import type { CameraRig, StandardView } from "./cameras";
import type { PlaneSpec } from "../types";

let rig: CameraRig;
let vp: Viewport;

/** One drawn frame: camera-controls places the camera, three refreshes it. */
function frame(n = 1) {
  for (let i = 0; i < n; i++) {
    rig.update(1 / 60);
    rig.active.updateMatrixWorld();
  }
}
const view = (v: StandardView) => { rig.setStandardView(v); frame(400); };

/** As SketchMode.enter does it: twice over, with no frame between. */
function enter(spec: PlaneSpec): SketchPlane {
  const p = new SketchPlane(spec);
  vp.enterSketchView(p.origin, p.n, p.v);
  vp.enterSketchView(p.origin, p.n, p.v);
  frame();
  return p;
}
const column = (i: number) => new THREE.Vector3().setFromMatrixColumn(rig.active.matrixWorld, i);
const expectUp = (x: number, y: number, z: number) =>
  expect(column(1).distanceTo(new THREE.Vector3(x, y, z)), `up is ${column(1).toArray().map((c) => c.toFixed(2))}`).toBeLessThan(1e-3);

beforeEach(() => {
  rig = harness().rig;
  vp = Object.assign(Object.create(Viewport.prototype), {
    rig,
    sketchOrtho: false,
    sketchPrevMode: "auto",
    syncGroundGrid() {},
    setModelDimmed() {},
    requestRender() {},
  }) as Viewport;
  frame();
});

// A wall's front face with the frame a picked face really gets: on its side, so
// the plane's own v (-X here) is not the way up.
const WALL: PlaneSpec = { origin: [0, 35, 0], normal: [0, -1, 0], xdir: [0, 0, 1] };
const TOP_FACE: PlaneSpec = { origin: [0, 0, 5], normal: [0, 0, 1], xdir: [0, 1, 0] };

describe("the way up a sketch opens", () => {
  for (const mode of ["auto", "persp", "ortho"] as const) {
    for (const [name, spec] of [["XZ", "XZ"], ["a wall face", WALL]] as const) {
      it(`${name} from ISO, after an XY sketch, in ${mode}: +X right and +Z up`, () => {
        rig.setProjectionMode(mode);
        enter("XY"); // leaves the ortho camera's matrix on a top view
        vp.exitSketchView();
        frame();
        view("iso");
        enter(spec);
        expectUp(0, 0, 1);
        expect(column(0).x).toBeCloseTo(1, 3);
      });
    }
  }

  it("a wall straight from Top, where the camera's up cannot choose: +Z up", () => {
    for (const spec of ["XZ", WALL] as const) {
      view("top");
      enter(spec);
      expectUp(0, 0, 1);
      vp.exitSketchView();
      frame();
    }
  });

  it("a top face from ISO, where +Y and -X are equally near: +Y up", () => {
    for (const spec of ["XY", TOP_FACE] as const) {
      view("iso");
      enter(spec);
      expectUp(0, 1, 0);
      vp.exitSketchView();
      frame();
    }
  });

  it("still keeps the bearings of a view turned a quarter from the plane", () => {
    rig.setViewDir(new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0));
    frame(400);
    enter("XY");
    expectUp(1, 0, 0);
  });
});

describe("the projection button inside a sketch", () => {
  it("steps the mode its label shows, and the sketch leaves that mode behind", () => {
    enter("XY");
    expect(rig.isOrtho()).toBe(true);
    expect(vp.cycleProjection()).toBe("persp"); // the label said Auto
    expect(rig.isOrtho()).toBe(false);
    vp.exitSketchView();
    expect(rig.projectionMode()).toBe("persp");
  });

  it("comes back round to the flat view, on a plane no world axis faces too", () => {
    enter({ origin: [0, 0, 0], normal: [0, -Math.SQRT1_2, Math.SQRT1_2], xdir: [1, 0, 0] });
    expect([vp.cycleProjection(), vp.cycleProjection(), vp.cycleProjection()]).toEqual(["persp", "ortho", "auto"]);
    frame(5);
    expect(rig.isOrtho(), "Auto in a sketch went to perspective").toBe(true);
    vp.exitSketchView();
    expect(rig.projectionMode()).toBe("auto");
  });
});

describe("where a pixel is on the sketch plane", () => {
  const W = 800, H = 600;
  const at = (x: number, y: number, p: SketchPlane) => {
    rig.active.updateMatrixWorld();
    return vp.screenToPlane(x, y, p.plane);
  };
  beforeEach(() => {
    Object.assign(vp, {
      canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }) },
      ndc: new THREE.Vector2(),
      sharedRaycaster: new THREE.Raycaster(),
    });
  });

  for (const [name, spec, edgeOn] of [["XY", "XY", "front"], ["XZ", "XZ", "top"], ["a wall face", WALL, "right"]] as const) {
    for (const mode of ["ortho", "persp"] as const) {
      it(`${name} in ${mode}: a place when it is faced or tilted, none when it is edge-on`, () => {
        rig.setProjectionMode(mode);
        const p = enter(spec);
        rig.setProjectionMode(mode); // the sketch forces ortho; the button undoes it
        frame(5);
        expect(at(W / 2, H / 2, p)!.distanceTo(p.origin)).toBeLessThan(1e-3);
        view("iso");
        expect(at(W / 2 + 40, H / 2 + 30, p)).not.toBeNull();
        view(edgeOn);
        expect(at(W / 2, H / 2, p)).toBeNull();
      });
    }
  }

  it("a plane tilted two degrees from edge-on still takes a click", () => {
    rig.setProjectionMode("ortho");
    const p = enter("XY");
    const a = (2 * Math.PI) / 180;
    rig.setViewDir(new THREE.Vector3(0, -Math.cos(a), Math.sin(a)), new THREE.Vector3(0, 0, 1));
    frame(400);
    expect(at(W / 2, H / 2, p)).not.toBeNull();
  });
});
