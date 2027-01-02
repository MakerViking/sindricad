// A pattern placed, edited or deleted in a sketch is an undo step of its own.
// PatternFlow changed the list and told nobody, so the step was only banked
// with the next edit: Ctrl+Z after placing a bolt circle took back the circle
// drawn before it and the pattern together. Real SketchMode, real history.
import { beforeEach, describe, expect, it, vi } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));
vi.mock("../ui/toast", () => ({ toast: () => () => {} }));
vi.mock("../ui/prompt", () => ({ setPrompt: () => {} }));

import * as THREE from "three";
import type { SketchPattern } from "../types";
import { liveSketch, type SketchInternals } from "./liveSketch.testkit";
import { PatternFlow, type PatternHost } from "./patternFlow";
import type { SketchTool } from "./sketchMode";

type Internals = SketchInternals & {
  patterns: SketchPattern[];
  patternFlow: PatternFlow;
  redoEdit(): boolean;
  commitPattern(): void;
  allPatterns(): SketchPattern[];
};

function sketchWithCircle() {
  const live = liveSketch([{ type: "circle", id: "C", x: 20, y: 20, radius: 5 }]);
  const s = live.s as Internals;
  const host = (s as unknown as { patternHost(): PatternHost }).patternHost();
  const values: Record<string, number> = {};
  Object.assign(s, {
    dim: {
      hide() {}, show() {}, updateFromCursor() {}, placeAt() {}, isActive: false, ownsTarget: () => false,
      getValue: (n: string) => values[n] ?? null, isUserDriven: (n: string) => n in values,
    },
    patternFlow: new PatternFlow(host),
    lastCursor: new THREE.Vector2(),
  });
  const place = (tool: SketchTool) => {
    s.setTool(tool);
    live.click(60, 60);
    live.move(75, 75);
    s.commitPattern();
  };
  return { ...live, s, values, place };
}

describe("a pattern is one undo step", () => {
  let k: ReturnType<typeof sketchWithCircle>;
  beforeEach(() => { k = sketchWithCircle(); });

  for (const tool of ["patternRect", "patternCircular", "boltCircle", "gridHoles", "hexHoles", "honeycomb"] as SketchTool[]) {
    it(`${tool}: undo takes the pattern and nothing else, redo brings it back`, async () => {
      k.s.entities.push({ type: "circle", id: "D", x: -20, y: 0, radius: 3 });
      k.s.requestSolve(); // the edit before it
      await k.settle();
      const before = k.s.history.depth;
      if (tool.startsWith("pattern")) k.s.selected.add("C");
      k.place(tool);
      await k.settle();
      expect(k.s.patterns.map((p) => p.type)).toEqual([tool]);
      expect(k.s.history.depth).toBe(before + 1);
      k.s.undoEdit();
      await k.settle();
      expect(k.s.patterns).toEqual([]);
      expect(k.ent("D"), "the circle drawn before it went too").toBeTruthy();
      k.s.redoEdit();
      expect(k.s.patterns.map((p) => p.type)).toEqual([tool]);
    });
  }

  it("leaving the tool keeps the pattern in hand, as a step", async () => {
    k.s.setTool("boltCircle");
    k.click(60, 60);
    k.s.setTool("line");
    await k.settle();
    expect(k.s.patterns).toHaveLength(1);
    expect(k.s.history.depth).toBe(1);
  });

  it("so does Esc, and undo with one in hand drops only that", async () => {
    k.s.setTool("boltCircle");
    k.click(60, 60);
    k.s.patternFlow.cancelPending();
    await k.settle();
    expect(k.s.history.depth).toBe(1);
    k.click(60, 60);
    expect(k.s.patternFlow.hasPending()).toBe(true);
    k.s.undoEdit();
    expect(k.s.patternFlow.hasPending()).toBe(false);
    expect(k.s.patterns).toHaveLength(1);
    expect(k.s.history.depth).toBe(1);
  });

  describe("editing one of two", () => {
    beforeEach(async () => {
      k.place("boltCircle");
      await k.settle();
      k.place("gridHoles");
      await k.settle();
    });
    const types = () => k.s.patterns.map((p) => p.type);

    it("is one step, in place, and is drawn once while it is open", async () => {
      const was = structuredClone(k.s.patterns);
      k.s.patternFlow.edit(was[0]!.id);
      k.values.count = 9;
      k.move(70, 60);
      expect(k.s.allPatterns()).toHaveLength(2);
      expect(k.s.patterns, "nothing is written before OK").toEqual(was);
      k.s.commitPattern();
      await k.settle();
      expect(types()).toEqual(["boltCircle", "gridHoles"]);
      expect(k.s.patterns[0]).toMatchObject({ count: 9 });
      expect(k.s.history.depth).toBe(3);
      k.s.undoEdit();
      expect(k.s.patterns).toEqual(was);
    });

    it("changing nothing, or Esc, is no step", async () => {
      const was = structuredClone(k.s.patterns);
      k.s.patternFlow.edit(was[0]!.id);
      k.s.commitPattern();
      k.s.patternFlow.edit(was[0]!.id);
      k.values.count = 9;
      k.move(70, 60);
      k.s.patternFlow.cancelPending();
      await k.settle();
      expect(k.s.patterns).toEqual(was);
      expect(k.s.history.depth).toBe(2);
    });

    it("Delete is one step, and undo brings it back", async () => {
      k.s.patternFlow.edit(k.s.patterns[0]!.id);
      k.s.patternFlow.deletePending();
      await k.settle();
      expect(types()).toEqual(["gridHoles"]);
      expect(k.s.history.depth).toBe(3);
      k.s.undoEdit();
      expect(types()).toEqual(["boltCircle", "gridHoles"]);
    });
  });
});
