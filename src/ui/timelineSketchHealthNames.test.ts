// The red-sketch chip names what is in conflict the way the sketch shows it
// (g4-snap): "Rectangle 4 held at the middle of Rectangle 2", not the constraint
// kinds "(Length x2, Offset, Coincident, Midpoint)" round 2 shipped, which the
// user cannot find on the canvas.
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

const rect = (id: string, x: number, y: number, width: number, height: number) => ({ type: "rectangle", id, x, y, width, height });

describe("the red-sketch chip names shapes", () => {
  it("says which rectangle is held where, never constraint kinds or raw ids", async () => {
    const red: Sk = {
      id: "s1", type: "sketch", plane: "XY", name: "s1",
      entities: [rect("e0", -20, -40, 40, 80), rect("e17", -20, -40, 46, 86), rect("e73", -33, -40, 20, 86), rect("e75", -9, -40, 20, 86)] as Sk["entities"],
      constraints: [
        { type: "coincident", e1: "__origin__", p1: 0, e2: "e0", p2: 2 },
        { type: "distance", line: "e0~0", value: 40, id: "c1" },
        { type: "distance", line: "e0~3", value: 80, id: "c2" },
        { type: "offset", pairs: [0, 1, 2, 3].map((k) => ({ src: `e0~${k}`, cpy: `e17~${k}` })), value: 3, id: "c18" },
        { type: "distance", line: "e73~0", value: 20, id: "c74" },
        { type: "coincident", e1: "e17", p1: 3, e2: "e73", p2: 3 },
        { type: "coincident", e1: "e17", p1: 2, e2: "e75", p2: 2 },
        { type: "midpoint", e: "e75", p: 0, line: "e17~0" },
        { type: "distance", line: "e75~0", value: 20, id: "c76" },
      ],
    };
    const [c] = await chips([red]);
    expect(c!.classList.contains("warn")).toBe(true);
    const title = String(c!.title ?? c!.attrs?.title ?? "");
    expect(title).toMatch(/conflict/i);
    expect(title).toContain("Rectangle 4 held at the middle of Rectangle 2");
    expect(title).not.toMatch(/Length x|Coincident|Midpoint|\be(0|17|73|75)\b/);
  });
});
