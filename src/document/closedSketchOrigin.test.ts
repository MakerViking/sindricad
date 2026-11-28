// A CLOSED sketch re-solved headlessly (a parameter drives one of its
// dimensions) must keep the sketch origin exactly as the open sketch does:
// a corner that is Coincident with __origin__ is anchored there. The headless
// path used to solve without the origin, so the solver was free to move the
// corner (0.09 mm drift measured), and the rebuilt body shifted.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));

import { DocumentStore } from "./store";
import { solveSketchFeature } from "../sketch/headlessSolve";
import type { CadDocument, Feature, RebuildReply, SketchConstraint } from "../types";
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

beforeEach(() => void vi.stubGlobal("window", { setTimeout, clearTimeout }));
afterEach(() => void vi.unstubAllGlobals());

// rectangle with its bottom-left corner coincident to the origin and its
// width driven by a parameter. Nothing else pins it, so only the origin does.
const doc = (): CadDocument =>
  ({
    parameters: {},
    paramDefs: { w: { expr: "40", value: 40, unit: "mm", target: { kind: "constraint", sketch: "s", constraint: "cw" } } },
    features: [
      {
        id: "s", type: "sketch", plane: "XY", name: "Sketch1",
        entities: [{ id: "r1", type: "rectangle", x: 20, y: 12.5, width: 40, height: 25 }],
        constraints: [
          { type: "coincident", e1: "__origin__", p1: 0, e2: "r1", p2: 0 },
          { type: "distance", id: "cw", line: "r1~0", value: 40 },
        ] as SketchConstraint[],
      },
    ],
  }) as unknown as CadDocument;

describe("closed-sketch headless solve keeps the origin", () => {
  it("a parameter change keeps a corner coincident to the origin at 0,0", async () => {
    const store = new DocumentStore(backend(), doc());
    store.headlessSolve = solveSketchFeature;
    expect(store.setParamExpr("w", "55", "mm")).toBeNull();
    await settle();
    const f = store.document.features[0] as Extract<Feature, { type: "sketch" }>;
    const r = f.entities.find((e) => e.id === "r1") as { x: number; y: number; width: number; height: number };
    expect(r.width).toBeCloseTo(55, 6);
    // a rectangle is stored by its CENTRE: corner 0 is (x - w/2, y - h/2)
    expect(Math.abs(r.x - r.width / 2)).toBeLessThan(1e-9);
    expect(Math.abs(r.y - r.height / 2)).toBeLessThan(1e-9);
    // and no synthetic origin leaks into the saved sketch
    expect(f.entities.map((e) => e.id)).toEqual(["r1"]);
  });
});
