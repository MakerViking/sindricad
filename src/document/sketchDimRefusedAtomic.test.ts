// The closed-sketch twin of sketch/dimEditAtomic.test.ts (widen-timeline fix 1).
// A width typed into the inspector for a sketch that is not open goes through
// DocumentStore.commitSketchDimension: it wrote the typed value into the
// geometry, locked it, and when the headless solve then FAILED it committed the
// written geometry and the unsatisfiable lock anyway, with a toast that
// suggested nothing had changed. A refused edit now changes nothing in the
// document, and a sketch that was already red before the edit says so.
import { describe, it, expect, beforeAll, vi } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));
vi.stubGlobal("window", { setTimeout, clearTimeout });

import { DocumentStore } from "./store";
import { solveSketchFeature } from "../sketch/headlessSolve";
import { initSolver } from "../sketch/solver";
import type { CadDocument, Feature, RebuildReply, SketchConstraint } from "../types";
import type { GeometryBackend } from "../geometry/client";

const backend = (): GeometryBackend => ({
  async rebuild(): Promise<RebuildReply> { return { ok: false, error: { message: "stub" } }; },
  async init() {},
  onStatus() { return () => {}; },
  connected: true,
} as unknown as GeometryBackend);

const rect = (id: string, x: number, y: number, width: number, height: number) => ({ type: "rectangle", id, x, y, width, height });
const cons = (): SketchConstraint[] => [
  { type: "coincident", e1: "__origin__", p1: 0, e2: "e0", p2: 2 },
  { type: "distance", line: "e0~0", value: 40, id: "c1" },
  { type: "distance", line: "e0~3", value: 80, id: "c2" },
  { type: "offset", pairs: [0, 1, 2, 3].map((k) => ({ src: `e0~${k}`, cpy: `e17~${k}` })), value: 3, id: "c18" },
  { type: "distance", line: "e73~0", value: 20, id: "c74" },
  { type: "coincident", e1: "e17", p1: 3, e2: "e73", p2: 3 },
  { type: "coincident", e1: "e17", p1: 2, e2: "e75", p2: 2 },
  { type: "midpoint", e: "e75", p: 0, line: "e17~0" },
  { type: "distance", line: "e75~0", value: 20, id: "c76" },
] as SketchConstraint[];

const doc = (): CadDocument => ({
  parameters: {},
  features: [{
    id: "f1", type: "sketch", plane: "XY", name: "Sketch1",
    entities: [rect("e0", -20, -40, 40, 80), rect("e17", -20, -40, 46, 86), rect("e73", -33, -40, 20, 86), rect("e75", -9, -40, 20, 86)],
    constraints: cons(),
  }] as Feature[],
} as unknown as CadDocument);

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const sketch = (s: DocumentStore) => s.document.features.find((f) => f.id === "f1") as Extract<Feature, { type: "sketch" }>;

beforeAll(async () => { expect(await initSolver()).toBe(true); });

describe("an inspector dimension edit on a closed sketch is never half applied", () => {
  it("a width refused by the solver leaves entities and constraints exactly as they were", async () => {
    const store = new DocumentStore(backend(), doc());
    store.headlessSolve = solveSketchFeature;
    const warnings: string[] = [];
    store.onWarning = (m) => warnings.push(m);
    const before = JSON.stringify(sketch(store));
    store.setSketchDimension("f1", 1, "width", 60); // e17, the offset copy
    await settle();
    expect(JSON.stringify(sketch(store))).toBe(before);
    // and the user hears why: the sketch was red before, held by the ties on e75
    expect(warnings.join("\n")).toMatch(/already/i);
    expect(warnings.join("\n")).toMatch(/joined to|held at the middle of/);
  });

  it("a width retyped onto a lock of a red sketch changes nothing and says so", async () => {
    const store = new DocumentStore(backend(), doc());
    store.headlessSolve = solveSketchFeature;
    const warnings: string[] = [];
    store.onWarning = (m) => warnings.push(m);
    const before = JSON.stringify(sketch(store));
    store.setSketchDimension("f1", 0, "width", 47); // e0: retypes c1
    await settle();
    expect(JSON.stringify(sketch(store))).toBe(before);
    expect(warnings.join("\n")).toMatch(/already/i);
  });
});
