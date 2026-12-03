// A sketch held to its ORIGIN must stay there when a parameter resizes it from
// outside the sketch editor (the parameters table, or an agent's param.set).
//
// The origin is synthetic: SketchMode puts it in the live entity list and it is
// never saved (sketch/origin.ts), so a Coincident or a distance to it is saved
// naming `__origin__`. The open sketch solves with the origin present. The
// closed sketch's headless re-solve (the parameter cascade, solveSketchFeature)
// solved the saved entities ALONE, so every constraint naming the origin
// compiled to nothing: a rectangle whose corner sat on the origin by Coincident
// grew about its middle when its width parameter changed, its corner sliding
// 10 mm off the origin with nothing said.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));

import { DocumentStore } from "./store";
import { solveSketchFeature } from "../sketch/headlessSolve";
import type { CadDocument, Feature, RebuildReply } from "../types";
import type { GeometryBackend } from "../geometry/client";

const backend = (): GeometryBackend =>
  ({
    async rebuild(): Promise<RebuildReply> {
      return { ok: true, result: { mesh: { positions: new Float32Array(0), indices: new Uint32Array(0), faceIds: new Uint32Array(0) }, edges: [], bbox: { min: [0, 0, 0], max: [1, 1, 1] } } };
    },
    async init() {},
    onStatus() {
      return () => {};
    },
    connected: true,
  }) as unknown as GeometryBackend;

const settle = () =>
  new Promise<void>((res) => {
    let i = 0;
    const tick = () => (++i > 30 ? res() : void setTimeout(tick, 0));
    tick();
  });

beforeEach(() => {
  vi.stubGlobal("window", { setTimeout, clearTimeout });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A 20 x 10 rectangle centred on `at`, its width locked and driven by `w`,
 *  its height locked. (Centred off the origin when nothing is to hold it there:
 *  loading an older file gives a corner lying ON the origin a Coincident.) */
function doc(extra: Extract<Feature, { type: "sketch" }>["constraints"] = [], at = { x: 10, y: 5 }): CadDocument {
  return {
    parameters: { w: 20 },
    paramDefs: {
      w: { expr: "20", value: 20, unit: "mm" },
      d1: { expr: "w", value: 20, unit: "mm", target: { kind: "constraint", sketch: "s1", constraint: "c1" } },
    },
    features: [{
      id: "s1", type: "sketch", plane: "XY",
      entities: [{ type: "rectangle", id: "r", ...at, width: 20, height: 10 }],
      constraints: [
        { type: "distance", id: "c1", line: "r~0", value: 20 },
        { type: "distance", id: "c2", line: "r~3", value: 10 },
        ...extra,
      ],
    }],
  } as CadDocument;
}

const rect = (store: DocumentStore) => {
  const s = store.document.features[0] as Extract<Feature, { type: "sketch" }>;
  return s.entities[0] as { x: number; y: number; width: number; height: number };
};

describe("a closed sketch's parameter re-solve keeps what holds it to the origin", () => {
  it("a corner Coincident with the origin stays on it as the width grows", async () => {
    const store = new DocumentStore(backend(), doc([{ type: "coincident", e1: "r", p1: 0, e2: "__origin__", p2: 0 }]));
    store.headlessSolve = solveSketchFeature;
    store.setParamExpr("w", "40");
    await settle();
    const r = rect(store);
    expect(r.width).toBeCloseTo(40, 6);
    // the bottom-left corner (index 0, rectCorners bl) is where the origin is
    expect(r.x - r.width / 2).toBeCloseTo(0, 6);
    expect(r.y - r.height / 2).toBeCloseTo(0, 6);
  });

  it("a distance from the origin keeps the top-right corner (index 2) where it says", async () => {
    const store = new DocumentStore(backend(), doc([
      { type: "p2pDistanceX", id: "c3", e1: "__origin__", p1: 0, e2: "r", p2: 2, value: 50 },
      { type: "p2pDistanceY", id: "c4", e1: "__origin__", p1: 0, e2: "r", p2: 2, value: 25 },
    ], { x: 40, y: 20 }));
    store.headlessSolve = solveSketchFeature;
    store.setParamExpr("w", "40");
    await settle();
    const r = rect(store);
    expect(r.width).toBeCloseTo(40, 6);
    expect(r.x + r.width / 2).toBeCloseTo(50, 6);
    expect(r.y + r.height / 2).toBeCloseTo(25, 6);
  });
});
