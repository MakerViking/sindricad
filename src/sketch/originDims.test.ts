// Quick origin dimensions: select, press H or V, get a dimension from the
// origin (a tester's FreeCAD habit). H is the horizontal distance, from the
// vertical origin axis; V the vertical one, from the horizontal axis.
//
// What is pinned here is the EFFECT, through the same entry the key reaches
// (SketchMode.originDimension, which main.ts calls for both actions) on a live
// sketch with the real solver: which constraint lands, at what value, that the
// geometry did not move, that it is the same constraint the Dimension tool
// makes of the same picks, and how it behaves on undo, on a repeat, and on a
// point the sketch already holds.
import { describe, it, expect, vi, beforeEach } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));
vi.mock("../ui/toast", () => ({ toast: vi.fn(() => () => {}) }));
vi.mock("../ui/menu", () => ({ contextMenu: vi.fn(), dismissContextMenu: vi.fn() }));

import * as THREE from "three";
import { liveSketch } from "./liveSketch.testkit";
import { compileAndSolve } from "./sketchSolve";
import { resolveDim, isDimError, type DimTarget } from "./dimensionTool";
import { ORIGIN_X_ID, ORIGIN_Y_ID } from "./origin";
import { originDimOperand } from "./originDims";
import { toast } from "../ui/toast";
import { t } from "../i18n";
import type { ResolvedEntity } from "./snap";
import type { SketchConstraint } from "../types";
import mainSrc from "../main.ts?raw";

const line = (id: string, x1: number, y1: number, x2: number, y2: number): ResolvedEntity =>
  ({ type: "line", id, x1, y1, x2, y2 });

const toasts = () => vi.mocked(toast).mock.calls.map((c) => c[0]);

/** the constraints added since `from`, ids stripped */
const added = (cons: SketchConstraint[], from: number) =>
  cons.slice(from).map((c) => {
    const { id: _id, ...rest } = c as SketchConstraint & { id?: string };
    return rest;
  });

/** every user entity's coordinates, to show nothing moved */
const coords = (ents: ResolvedEntity[]) =>
  JSON.stringify(ents.filter((e) => !e.id.startsWith("__")), (_k, v) => (typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v));

/** the dimension the Dimension tool makes of picks `a` then `b` (Enter, no
 *  placement click), ids stripped: what a hand-made one is */
function byHand(a: DimTarget, b: DimTarget) {
  const r = resolveDim([a, b]);
  if (isDimError(r)) throw new Error(r.message);
  return { c: r.make(r.measure()), pair: r.parallelPair };
}

beforeEach(() => vi.mocked(toast).mockClear());

describe("H / V on a selected point", () => {
  it("H adds the horizontal distance from the origin at what it measures, and nothing moves", async () => {
    const live = liveSketch([line("e0", 10, 20, 40, 30)]);
    live.s.selected.add("e0@1");
    const before = coords(live.s.entities);
    const n = live.s.constraints.length;
    live.s.originDimension("h");
    await live.settle();
    expect(added(live.s.constraints, n)).toEqual([{ type: "p2lDistance", e: "e0", p: 1, line: ORIGIN_Y_ID, value: 40 }]);
    expect(coords(live.s.entities)).toBe(before);
    expect([...live.s.overIdx]).toEqual([]);
    expect(toasts()).toEqual([]);
    // it carries an id, which is what makes it a parameter (dN) and editable
    expect((live.s.constraints.at(-1) as { id?: string }).id).toBeTruthy();
  });

  it("V adds the vertical distance, from the horizontal axis", async () => {
    const live = liveSketch([line("e0", 10, 20, 40, 30)]);
    live.s.selected.add("e0@1");
    live.s.originDimension("v");
    await live.settle();
    expect(added(live.s.constraints, 0)).toEqual([{ type: "p2lDistance", e: "e0", p: 1, line: ORIGIN_X_ID, value: 30 }]);
  });

  it("is the very constraint the Dimension tool makes of the point and the axis", async () => {
    const live = liveSketch([line("e0", 10, 20, 40, 30)]);
    const e0 = live.ent("e0")!;
    const axis = live.ent(ORIGIN_Y_ID)!;
    const hand = byHand({ kind: "point", e: e0, p: 0, pos: new THREE.Vector2(10, 20) }, { kind: "entity", e: axis });
    live.s.selected.add("e0@0");
    live.s.originDimension("h");
    await live.settle();
    expect(added(live.s.constraints, 0)).toEqual([hand.c]);
  });

  it("dimensions every selected point, each at its own distance", async () => {
    const live = liveSketch([line("e0", 10, 20, 40, 30), { type: "point", id: "p1", x: -7, y: 3 }]);
    live.s.selected.add("e0@0");
    live.s.selected.add("e0@1");
    live.s.selected.add("p1");
    live.s.originDimension("h");
    await live.settle();
    expect(added(live.s.constraints, 0)).toEqual([
      { type: "p2lDistance", e: "e0", p: 0, line: ORIGIN_Y_ID, value: 10 },
      { type: "p2lDistance", e: "e0", p: 1, line: ORIGIN_Y_ID, value: 40 },
      { type: "p2lDistance", e: "p1", p: 0, line: ORIGIN_Y_ID, value: 7 },
    ]);
  });

  it("a point left of the axis stays left of it when its value is edited", async () => {
    // p2l_distance is unsigned; the hand-made dimension relies on the solve
    // moving the point continuously, so it keeps its side. Same here.
    const live = liveSketch([{ type: "point", id: "p1", x: -25, y: -15 }]);
    live.s.selected.add("p1");
    live.s.originDimension("h");
    await live.settle();
    const c = live.s.constraints.at(-1) as Extract<SketchConstraint, { type: "p2lDistance" }>;
    expect(c.value).toBeCloseTo(25, 9);
    c.value = 30;
    live.s.requestSolve();
    await live.settle();
    const p = live.ent("p1") as Extract<ResolvedEntity, { type: "point" }>;
    expect(p.x).toBeCloseTo(-30, 6);
    expect(p.y).toBeCloseTo(-15, 6);
  });

  it("a circle's or an arc's centre is what it dimensions", async () => {
    const live = liveSketch([
      { type: "circle", id: "c1", x: 50, y: 12, radius: 5 },
      { type: "arc", id: "a1", x1: 30, y1: 40, x2: 10, y2: 40, mx: 20, my: 50 },
    ]);
    live.s.selected.add("c1");
    live.s.selected.add("a1");
    live.s.originDimension("h");
    await live.settle();
    const got = added(live.s.constraints, 0) as Extract<SketchConstraint, { type: "p2lDistance" }>[];
    expect(got.map((c) => [c.e, c.p, c.line])).toEqual([["c1", 0, ORIGIN_Y_ID], ["a1", 2, ORIGIN_Y_ID]]);
    expect(got[0]!.value).toBeCloseTo(50, 9);
    expect(got[1]!.value).toBeCloseTo(20, 9);
  });
});

describe("H / V on a selected line", () => {
  it("an upright line held vertical: H is its distance from the vertical axis, with no redundant parallel", async () => {
    const live = liveSketch([line("e0", 20, 10, 20, 50)], [{ type: "vertical", line: "e0" }]);
    live.s.requestSolve();
    await live.settle();
    const hand = byHand({ kind: "entity", e: live.ent("e0")! }, { kind: "entity", e: live.ent(ORIGIN_Y_ID)! });
    const before = coords(live.s.entities);
    const n = live.s.constraints.length;
    live.s.selected.add("e0");
    live.s.originDimension("h");
    // never added in the first place (not added and then dropped by the solve):
    // the hand-made dimension goes through the same addParallelPair, and that
    // path has no solve-time drop, so there it would stay amber
    expect(added(live.s.constraints, n)).toEqual([hand.c]);
    await live.settle();
    expect(added(live.s.constraints, n)).toEqual([hand.c]);
    expect((hand.c as { value: number }).value).toBeCloseTo(20, 9);
    expect(coords(live.s.entities)).toBe(before);
    // the Vertical already holds it parallel to the axis: a parallel on top
    // would be an amber over-constrained chip on a dimension just made
    expect([...live.s.overIdx]).toEqual([]);
  });

  it("an upright line nothing holds upright gets the parallel the hand-made one implies", async () => {
    const live = liveSketch([line("e0", 20, 10, 20, 50)]);
    const hand = byHand({ kind: "entity", e: live.ent("e0")! }, { kind: "entity", e: live.ent(ORIGIN_Y_ID)! });
    live.s.selected.add("e0");
    live.s.originDimension("h");
    await live.settle();
    expect(hand.pair).toBeDefined();
    expect(added(live.s.constraints, 0)).toEqual([{ type: "parallel", ...hand.pair }, hand.c]);
    expect([...live.s.overIdx]).toEqual([]);
  });

  it("a flat line: V is its distance from the horizontal axis, H its start point's", async () => {
    const live = liveSketch([line("e0", 15, 8, 45, 8)], [{ type: "horizontal", line: "e0" }]);
    live.s.requestSolve();
    await live.settle();
    const n = live.s.constraints.length;
    live.s.selected.add("e0");
    live.s.originDimension("v");
    await live.settle();
    const v = added(live.s.constraints, n);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ type: "p2lDistance", value: 8 });
    expect([(v[0] as { e: string }).e, (v[0] as { line: string }).line].sort()).toEqual([ORIGIN_X_ID, "e0"].sort());
    live.s.originDimension("h");
    await live.settle();
    expect(added(live.s.constraints, n + 1)).toEqual([{ type: "p2lDistance", e: "e0", p: 0, line: ORIGIN_Y_ID, value: 15 }]);
    expect([...live.s.overIdx]).toEqual([]);
  });

  it("a slanted line is its start point", async () => {
    const live = liveSketch([line("e0", 12, 5, 40, 30)]);
    live.s.selected.add("e0");
    live.s.originDimension("h");
    await live.settle();
    expect(added(live.s.constraints, 0)).toEqual([{ type: "p2lDistance", e: "e0", p: 0, line: ORIGIN_Y_ID, value: 12 }]);
  });

  it("a rectangle side parallel to the axis is the side; any other side is its first corner", () => {
    const rect: ResolvedEntity = { type: "rectangle", id: "r", x: 30, y: 20, width: 60, height: 40 };
    const side = (k: number, a: [number, number], b: [number, number]): DimTarget =>
      ({ kind: "edge", e: rect, k, a: new THREE.Vector2(...a), b: new THREE.Vector2(...b) });
    const right = side(1, [60, 0], [60, 40]);
    expect(originDimOperand(right, "h")).toBe(right);
    const asCorner = originDimOperand(right, "v");
    expect(asCorner && asCorner.kind === "point" ? [asCorner.p, asCorner.pos.x, asCorner.pos.y] : null).toEqual([1, 60, 0]);
  });
});

describe("what H / V skip, and say so", () => {
  it("pressing H again on the same point adds nothing and says it is already there", async () => {
    const live = liveSketch([line("e0", 10, 20, 40, 30)]);
    live.s.selected.add("e0@1");
    live.s.originDimension("h");
    await live.settle();
    const cons = [...live.s.constraints];
    const depth = live.s.history.depth;
    live.s.originDimension("h");
    await live.settle();
    expect(live.s.constraints).toEqual(cons);
    expect(live.s.history.depth).toBe(depth);
    expect(toasts()).toEqual([t("sketch.originDim.exists", { count: 1 })]);
  });

  it("a point the sketch already holds in that direction is not added, and the toast says why", async () => {
    // both ends of a line held vertical: once one end's H is set, the other's
    // follows, so the second dimension would be an amber redundant one
    const live = liveSketch([line("e0", 20, 10, 20, 50)], [{ type: "vertical", line: "e0" }]);
    live.s.requestSolve();
    await live.settle();
    const n = live.s.constraints.length;
    live.s.selected.add("e0@0");
    live.s.selected.add("e0@1");
    live.s.originDimension("h");
    await live.settle();
    expect(added(live.s.constraints, n)).toHaveLength(1);
    expect([...live.s.overIdx]).toEqual([]);
    expect(toasts()).toEqual([t("sketch.originDim.someHeld", { count: 1 })]);
    // and the one that stayed holds the line where it is
    const r = await compileAndSolve(live.s.entities, live.s.constraints);
    expect(r.conflicts).toEqual([]);
    expect(r.overDefined).toEqual([]);
  });

  it("a point already fully held adds nothing at all", async () => {
    const live = liveSketch([{ type: "point", id: "p1", x: 12, y: 9 }], [{ type: "fix", e: "p1", p: 0 }]);
    live.s.requestSolve();
    await live.settle();
    const cons = [...live.s.constraints];
    live.s.selected.add("p1");
    live.s.originDimension("v");
    await live.settle();
    expect(live.s.constraints).toEqual(cons);
    expect([...live.s.overIdx]).toEqual([]);
    expect(toasts()).toEqual([t("sketch.originDim.allHeld", { count: 1 })]);
  });

  it("a point ON the axis has no distance to drive: refused with the Dimension tool's own words", async () => {
    const live = liveSketch([line("e0", 0, 10, 30, 10)]);
    live.s.selected.add("e0@0");
    live.s.originDimension("h");
    await live.settle();
    expect(live.s.constraints).toEqual([]);
    expect(toasts()).toEqual([t("sketch.dimension.error.pointOnLine")]);
  });

  it("nothing selected: nothing added, and a hint", async () => {
    const live = liveSketch([line("e0", 10, 20, 40, 30)]);
    const depth = live.s.history.depth;
    live.s.originDimension("h");
    await live.settle();
    expect(live.s.constraints).toEqual([]);
    expect(live.s.history.depth).toBe(depth);
    expect(toasts()).toEqual([t("sketch.originDim.nothingSelected")]);
  });

  it("the origin itself, or a whole rectangle, is not something to dimension from the origin", async () => {
    const live = liveSketch([{ type: "rectangle", id: "r", x: 30, y: 20, width: 60, height: 40 }]);
    live.s.selected.add("__origin__");
    live.s.selected.add("r");
    live.s.originDimension("v");
    await live.settle();
    expect(live.s.constraints).toEqual([]);
    expect(toasts()).toEqual([t("sketch.originDim.unsupported")]);
  });
});

describe("H / V and undo", () => {
  it("a whole selection's dimensions are one undo step, and undo takes them all away", async () => {
    const live = liveSketch([line("e0", 10, 20, 40, 30)]);
    live.s.selected.add("e0@0");
    live.s.selected.add("e0@1");
    const depth = live.s.history.depth;
    live.s.originDimension("v");
    await live.settle();
    expect(live.s.constraints).toHaveLength(2);
    expect(live.s.history.depth).toBe(depth + 1);
    live.s.undoEdit();
    await live.settle();
    expect(live.s.constraints).toEqual([]);
  });
});

describe("H / V with the Dimension tool holding one pick", () => {
  it("is that pick's second operand: the dimension lands and the tool re-arms empty", async () => {
    const live = liveSketch([line("e0", 10, 20, 40, 30)]);
    live.s.tool = "dimension";
    live.s.dimPicks = [{ kind: "point", e: live.ent("e0")!, p: 1, pos: new THREE.Vector2(40, 30) }];
    live.s.originDimension("v");
    await live.settle();
    expect(added(live.s.constraints, 0)).toEqual([{ type: "p2lDistance", e: "e0", p: 1, line: ORIGIN_X_ID, value: 30 }]);
    expect(live.s.dimPicks).toEqual([]);
    expect(live.s.tool).toBe("dimension");
  });
});

describe("the keys reach it", () => {
  it("main.ts routes both actions to originDimension, H as horizontal", () => {
    const at = mainSrc.indexOf('if (action === "origin-dim-h" || action === "origin-dim-v")');
    expect(at).toBeGreaterThan(-1);
    const body = mainSrc.slice(at, at + 300);
    expect(body).toContain('sketch.originDimension(action === "origin-dim-h" ? "h" : "v")');
  });
});
