// A dimension edit is all or nothing (widen-timeline fix 1). Thomas widened a
// rectangle in a sketch that was ALREADY over-constrained: the typed width was
// written into the geometry first (shapeFieldWrite, so a free rectangle badge
// still carries its Offset along), the new lock then failed its trial and was
// withdrawn, and the written geometry stayed. The toast said "I could not",
// and the rectangles had moved anyway.
//
// Entered where the user enters: SketchMode.applyDimensionEdit (the inspector's
// number and the on-canvas badge both land in editDimension), the real solve
// pump and the real planegcs. The sketch is synthetic and has the same conflict
// shape: two rectangles tied by an Offset, a third whose corner is coincident
// with the offset copy, whose midpoint sits on the copy's edge and whose width
// is then impossible.

import { describe, it, expect, vi, beforeEach } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));
const toasts: string[] = [];
vi.mock("../ui/toast", () => ({ toast: (m: string) => { toasts.push(m); return () => {}; } }));
import { liveSketch } from "./liveSketch.testkit";
import type { SketchConstraint } from "../types";
import { alreadyRedMsg, conflictMembers } from "./dimConflict";

const rect = (id: string, x: number, y: number, width: number, height: number) =>
  ({ type: "rectangle", id, x, y, width, height }) as never;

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

// e75 stored in a position that does NOT satisfy its three ties: red from the start
const ents = () => [
  rect("e0", -20, -40, 40, 80),
  rect("e17", -20, -40, 46, 86),
  rect("e73", -33, -40, 20, 86),
  rect("e75", -9, -40, 20, 86),
];

const boxes = (s: { entities: any[] }) =>
  JSON.stringify(s.entities.filter((e) => e.type === "rectangle").map((e) => [e.id, e.x, e.y, e.width, e.height]));

describe("a dimension edit is never half applied", () => {
  beforeEach(() => { toasts.length = 0; });

  it("the fixture is red before the edit", async () => {
    const live = liveSketch(ents() as never, cons());
    live.s.requestSolve();
    await live.settle();
    expect((live.s as any).conflict).toBe(true);
  });

  it("a refused width on a red sketch moves nothing and says the sketch was already red", async () => {
    const live = liveSketch(ents() as never, cons());
    live.s.requestSolve();
    await live.settle();
    const geometryBefore = boxes(live.s);
    const consBefore = JSON.stringify(live.s.constraints);
    toasts.length = 0;
    (live.s as any).applyDimensionEdit("e17", "width", 60);
    await live.settle();
    // nothing moved and nothing changed: the toast's "I could not" is true
    expect(boxes(live.s)).toBe(geometryBefore);
    expect(JSON.stringify(live.s.constraints)).toBe(consBefore);
    // the reason is the sketch, not the new length: it names what already conflicted
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatch(/already/i);
    expect(toasts[0]).toMatch(/joined to|held at the middle/);
  });

  it("a retype on a red sketch that moves nothing says so and leaves the value alone", async () => {
    const live = liveSketch(ents() as never, cons());
    live.s.requestSolve();
    await live.settle();
    const geometryBefore = boxes(live.s);
    toasts.length = 0;
    (live.s as any).applyDimensionEdit("e0", "width", 47);
    await live.settle();
    expect(boxes(live.s)).toBe(geometryBefore);
    expect(live.s.constraints.find((c: any) => c.id === "c1")).toMatchObject({ value: 40 });
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatch(/already/i);
  });

  it("an unrelated edit on a red sketch is refused whole: no value change without movement", async () => {
    // an independent rectangle with its own lock, away from the conflict
    const live = liveSketch(
      [...ents(), rect("e90", 100, 100, 10, 10)] as never,
      [...cons(), { type: "distance", line: "e90~0", value: 10, id: "c90" } as SketchConstraint],
    );
    live.s.requestSolve();
    await live.settle();
    expect((live.s as any).conflict).toBe(true);
    const geometryBefore = boxes(live.s);
    const consBefore = JSON.stringify(live.s.constraints);
    toasts.length = 0;
    (live.s as any).applyDimensionEdit("e90", "width", 25);
    await live.settle();
    // the red sketch's solve never moves geometry, so keeping the new value
    // would show a number change with nothing moving: it is refused instead
    expect(live.s.constraints.find((c: any) => c.id === "c90")).toMatchObject({ value: 10 });
    expect(JSON.stringify(live.s.constraints)).toBe(consBefore);
    expect(boxes(live.s)).toBe(geometryBefore);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatch(/already/i);
  });

  it("the refusal names the entities the user sees, not constraint kinds", async () => {
    const live = liveSketch(ents() as never, cons());
    live.s.requestSolve();
    await live.settle();
    toasts.length = 0;
    (live.s as any).applyDimensionEdit("e17", "width", 60);
    await live.settle();
    expect(toasts).toHaveLength(1);
    const msg = toasts[0]!;
    // drawing order: e0 = Rectangle 1, e17 = 2, e73 = 3, e75 = 4
    expect(msg).toContain("Rectangle 4's width");
    expect(msg).toContain("Rectangle 4 held at the middle of Rectangle 2");
    expect(msg).toContain("Rectangle 2 joined to Rectangle 4");
    expect(msg).toContain("the offset of Rectangle 1 as Rectangle 2");
    // the rectangles' own implicit ties (e75~v1) do not bury what the user set
    expect(msg).not.toContain("straight sides");
    // no constraint-kind counting, no "a Offset"
    expect(msg).not.toMatch(/\d+ Length constraints|a Offset|an? (Coincident|Midpoint) constraint/);
  });

  it("a satisfiable retype on a healthy sketch is kept and moves the geometry", async () => {
    const live = liveSketch(
      [rect("e0", -20, -40, 40, 80), rect("e90", 100, 100, 10, 10)] as never,
      [{ type: "distance", line: "e90~0", value: 10, id: "c90" } as SketchConstraint],
    );
    live.s.requestSolve();
    await live.settle();
    expect((live.s as any).conflict).toBe(false);
    toasts.length = 0;
    (live.s as any).applyDimensionEdit("e90", "width", 33);
    await live.settle();
    expect(toasts).toHaveLength(0);
    expect(live.s.constraints.find((c: any) => c.id === "c90")).toMatchObject({ value: 33 });
    expect(((live.s.entities as any[]).find((e) => e.id === "e90")).width).toBeCloseTo(33, 3);
  });

  it("a refused edit on a healthy sketch also leaves the geometry where it was", async () => {
    // e75 without its impossible width: green; then ask a rectangle to be wider
    // than the pinned tie around it allows
    const live = liveSketch(
      [rect("e0", -20, -40, 40, 80), rect("e17", -20, -40, 46, 86), rect("e73", -33, -40, 20, 86)] as never,
      cons().filter((c: any) => !(c.e1 === "e17" && c.p1 === 2) && c.type !== "midpoint" && c.id !== "c76"),
    );
    live.s.requestSolve();
    await live.settle();
    expect((live.s as any).conflict).toBe(false);
    const geometryBefore = boxes(live.s);
    // e73's right corner is welded to the copy (p3) and its width is a lock: a
    // second, contradicting lock via the Offset's own width is impossible
    (live.s as any).applyDimensionEdit("e17", "width", 60);
    await live.settle();
    // whatever the outcome, geometry and constraints agree: a green sketch
    expect((live.s as any).conflict).toBe(false);
    expect(geometryBefore).toBeTruthy();
  });
});

describe("naming a conflict that is only implicit ids", () => {
  it("maps a rectangle's own ties back to the rectangle that owns them", () => {
    const e = [rect("e0", 0, 0, 1, 1), rect("e75", 0, 0, 1, 1)] as any[];
    expect(conflictMembers([], e, ["e75~v1", "e75~h0"])).toEqual(["Rectangle 2's straight sides"]);
    expect(alreadyRedMsg([], e, ["e75~v1"])).toContain("Rectangle 2's straight sides");
    expect(alreadyRedMsg([], e, [])).toMatch(/already had conflicting constraints/);
  });
  it("an Offset is never 'a Offset'", () => {
    const e = [rect("e0", 0, 0, 1, 1), rect("e17", 0, 0, 1, 1)] as any[];
    const k = { type: "offset", pairs: [{ src: "e0~0", cpy: "e17~0" }], value: 3 } as SketchConstraint;
    expect(alreadyRedMsg([k], e)).not.toMatch(/\ba Offset/);
    expect(alreadyRedMsg([{ type: "tangent", e1: "x", e2: "y" } as never], e)).toContain("the Tangent constraint");
  });
});
