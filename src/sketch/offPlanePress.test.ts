// A press while the sketch is seen edge-on (Front in an XY sketch) has no place
// on the plane. It used to store a point about 1e15 mm away, with no message;
// now every tool refuses it and says why.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: vi.fn((_m: string) => () => {}) }));
vi.mock("../ui/toast", async (orig) => ({ ...(await orig<object>()), toast }));
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({ default: "" }));

import { SketchMode, type SketchTool } from "./sketchMode";
import { liveSketch } from "./liveSketch.testkit";

const LINE = { type: "line" as const, id: "a", x1: 0, y1: 0, x2: 20, y2: 0 };

/** a sketch no pixel has a place on: Viewport.screenToPlane answers null */
function edgeOn() {
  const g = liveSketch([{ ...LINE }]);
  const s = g.s as unknown as Record<string, unknown>;
  delete s.snapAt; // the real ones, over the plane that is not there
  delete s.planePointAt;
  (s.viewport as Record<string, unknown>).screenToPlane = () => null;
  return g;
}

beforeEach(() => toast.mockClear());

describe("a press with the sketch edge-on", () => {
  for (const tool of ["line", "rectangle", "circle", "point", "select", "dimension", "trim", "fillet"] as SketchTool[]) {
    it(`${tool}: changes nothing and says so`, () => {
      const g = edgeOn();
      g.s.tool = tool;
      const before = JSON.stringify(g.s.entities);
      g.press(5, 5);
      g.press(9, 9);
      expect(JSON.stringify(g.s.entities)).toBe(before);
      expect(toast).toHaveBeenCalledTimes(2);
      expect(toast.mock.calls[0]![0]).toContain("Look At");
    });
  }

  it("Paste is refused too, not dropped on top of the original", () => {
    const g = edgeOn();
    const s = g.s as unknown as { lastPointer: unknown; pasteClipboard(): boolean };
    (SketchMode as unknown as { clip: unknown }).clip = {
      entities: [{ ...LINE }], constraints: [], anchor: { x: 0, y: 0 }, bindings: new Map(), docEpoch: -1, nonce: "n",
    };
    s.lastPointer = { x: 50, y: 50 };
    const n = g.s.entities.length;
    expect(s.pasteClipboard()).toBe(false);
    expect(g.s.entities.length).toBe(n);
    expect(toast).toHaveBeenCalledTimes(1);
  });
});
