// A sketch whose constraints conflict, or whose stored geometry does not match
// them, gets an amber chip on the timeline (widen-timeline report, fix 2: f1
// looked green while every dimension edit in it was a raw coordinate write).
//
// Real DocumentStore + real planegcs solve + real Timeline: the chip is read
// back off the rendered node, not off a helper's return value.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));

import { DocumentStore } from "../document/store";
import { solveSketchFeature } from "../sketch/headlessSolve";
import { Timeline } from "./timeline";
import { FakeEl, installFakeDocument, byClass } from "./fakeDom.testkit";
import type { CadDocument, Feature, RebuildReply } from "../types";
import type { GeometryBackend } from "../geometry/client";

installFakeDocument();

const backend = (): GeometryBackend =>
  ({
    async rebuild(): Promise<RebuildReply> {
      return { ok: true, result: { mesh: { positions: new Float32Array(0), indices: new Uint32Array(0), faceIds: new Uint32Array(0) }, edges: [], bbox: { min: [0, 0, 0], max: [1, 1, 1] } } };
    },
    async init() {},
    onStatus: () => () => {},
    connected: true,
  }) as unknown as GeometryBackend;

const settle = () =>
  new Promise<void>((res) => {
    let i = 0;
    const tick = () => (++i > 40 ? res() : void setTimeout(tick, 0));
    tick();
  });

beforeEach(() => void vi.stubGlobal("window", { setTimeout, clearTimeout }));
afterEach(() => void vi.unstubAllGlobals());

type Sk = Extract<Feature, { type: "sketch" }>;
const sketch = (id: string, line: Partial<{ x2: number }>, constraints: NonNullable<Sk["constraints"]>): Sk => ({
  id, type: "sketch", plane: "XY", name: id,
  entities: [{ id: "l1", type: "line", x1: 0, y1: 0, x2: line.x2 ?? 30, y2: 0 }],
  constraints,
});

async function chips(features: Feature[]) {
  const store = new DocumentStore(backend(), { parameters: {}, paramDefs: {}, features: [] } as unknown as CadDocument);
  store.healthSolve = solveSketchFeature;
  const root = new FakeEl("div");
  const timeline = new Timeline(root as unknown as HTMLElement, store);
  store.loadDocument({ parameters: {}, paramDefs: {}, features } as CadDocument);
  await settle();
  timeline.select(null);
  return byClass(root, "timeline-node");
}

describe("sketch health on the timeline", () => {
  it("paints a sketch with conflicting constraints amber and names them", async () => {
    const [c] = await chips([
      sketch("s1", {}, [
        { type: "fix", e: "l1", p: 0 },
        { type: "horizontal", line: "l1" },
        { type: "distance", line: "l1", value: 50, id: "a" },
        { type: "distance", line: "l1", value: 40, id: "b" },
      ]),
    ]);
    expect(c!.classList.contains("warn")).toBe(true);
    expect(c!.classList.contains("error")).toBe(false);
    expect(String(c!.title ?? c!.attrs?.title ?? "")).toMatch(/conflict/i);
  });

  it("paints a sketch whose geometry does not match a consistent constraint amber", async () => {
    const [c] = await chips([
      sketch("s1", { x2: 30 }, [
        { type: "fix", e: "l1", p: 0 },
        { type: "horizontal", line: "l1" },
        { type: "distance", line: "l1", value: 50, id: "a" },
      ]),
    ]);
    expect(c!.classList.contains("warn")).toBe(true);
  });

  it("leaves a consistent sketch, and an unconstrained one, green", async () => {
    const cs = await chips([
      sketch("s1", { x2: 50 }, [
        { type: "fix", e: "l1", p: 0 },
        { type: "horizontal", line: "l1" },
        { type: "distance", line: "l1", value: 50, id: "a" },
      ]),
      sketch("s2", {}, []),
    ]);
    expect(cs.length).toBe(2);
    for (const c of cs) expect(c.classList.contains("warn")).toBe(false);
  });
});
