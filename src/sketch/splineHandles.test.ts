// Tangent handles on a spline's fit points (types.ts `tangents`): a selected
// spline that builds as drawn shows a handle at every fit point, and dragging
// a tip sets the curve's derivative there.
//
// Entered where the user enters: the real onPointerDown / onPointerMove /
// endDrag, Esc through the real key handler, the real right-click menu, the
// real undo history (liveSketch). Read back is what the user sees: the
// spline's handles and where its drawn curve runs.
import { describe, it, expect, vi } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));
vi.mock("../ui/toast", () => ({ toast: vi.fn(() => () => {}) }));
vi.mock("../ui/prompt", () => ({ setPrompt: () => {} }));
vi.mock("../ui/menu", () => ({ contextMenu: vi.fn(), dismissContextMenu: vi.fn() }));

// the key handler asks isEditableTarget, which narrows with instanceof
const g = globalThis as unknown as Record<string, unknown>;
for (const k of ["HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLElement"]) g[k] ??= class {};

import { liveSketch, PX } from "./liveSketch.testkit";
import { splineTangentAt } from "./spline";
import { entityPolyline } from "./region";
import { reflection } from "./mirror";
import { offsetEntity } from "./modify";
import { contextMenu, type CtxItem } from "../ui/menu";
import { t } from "../i18n";
import type { ResolvedEntity } from "./snap";
import type { SketchConstraint } from "../types";

type Spline = Extract<ResolvedEntity, { type: "spline" }>;
type P = { x: number; y: number };
const SP = (id: string, pts: [number, number][], extra: Partial<Spline> = { asDrawn: true }): ResolvedEntity =>
  ({ type: "spline", id, points: pts.map(([x, y]) => ({ x, y })), ...extra }) as ResolvedEntity;
const L = (id: string, x1: number, y1: number, x2: number, y2: number): ResolvedEntity => ({ type: "line", id, x1, y1, x2, y2 });

const WAVE: [number, number][] = [[0, 0], [10, 8], [20, 0], [30, 8]];
const spline = (live: ReturnType<typeof liveSketch>, id = "s") => live.ent(id) as Spline;
/** where fit point k's P + T/3 tip (sign 1) or P - T/3 tip (sign -1) is drawn */
const tip = (sp: Spline, k: number, sign: 1 | -1 = 1): P => {
  const p = sp.points[k]!, T = splineTangentAt(sp, k);
  return { x: p.x + (sign * T.x) / 3, y: p.y + (sign * T.y) / 3 };
};

type Live = ReturnType<typeof liveSketch>;
const internals = (live: Live) => live.s as unknown as {
  onKey(e: KeyboardEvent): void;
  dim: unknown; patternFlow: unknown;
  reflectEntity(e: ResolvedEntity, r: ReturnType<typeof reflection>, renumber: Map<string, unknown>): ResolvedEntity;
};
function esc(live: Live) {
  const s = internals(live);
  (s as { dim: unknown }).dim = { isActive: false, ownsTarget: () => false, hide() {} };
  s.onKey({ key: "Escape", target: null, preventDefault() {}, stopPropagation() {} } as unknown as KeyboardEvent);
}
/** press on `from`, move to `to` in steps, optionally release */
function dragTo(live: Live, from: P, to: P, release = true) {
  live.press(from.x, from.y);
  for (let i = 1; i <= 4; i++) live.move(from.x + ((to.x - from.x) * i) / 4, from.y + ((to.y - from.y) * i) / 4);
  if (release) live.release();
}
function doubleClick(live: Live, p: P) {
  const ev = { button: 0, clientX: p.x * PX, clientY: p.y * PX, pointerId: 1, shiftKey: false, ctrlKey: false, metaKey: false, preventDefault() {}, stopPropagation() {} } as unknown as PointerEvent;
  live.s.lastPress = null;
  live.s.onPointerDown(ev);
  live.s.endDrag(1);
  live.s.onPointerDown(ev);
  live.s.endDrag(1);
}
function rightClick(live: Live, p: P): CtxItem[] {
  vi.mocked(contextMenu).mockClear();
  live.s.onContextMenu({ clientX: p.x * PX, clientY: p.y * PX, preventDefault() {} } as unknown as MouseEvent);
  return (vi.mocked(contextMenu).mock.calls[0]?.[2] ?? []) as CtxItem[];
}

describe("dragging a tangent handle", () => {
  it("sets the handle from the tip, bends the drawn curve, and leaves the fit points where they were", async () => {
    const live = liveSketch([SP("s", WAVE)]);
    await live.settle();
    live.s.selected.add("s");
    const before = structuredClone(spline(live));
    const from = tip(before, 1, 1), to = { x: from.x + 2, y: from.y + 4 };
    dragTo(live, from, to);
    await live.settle();
    const after = spline(live);
    expect(after.points).toEqual(before.points);
    const P1 = before.points[1]!;
    expect(after.tangents?.[1]).toEqual({ x: 3 * (to.x - P1.x), y: 3 * (to.y - P1.y) });
    expect([after.tangents?.[0], after.tangents?.[2], after.tangents?.[3]]).toEqual([null, null, null]);
    // the effect: the drawn curve changed, and only in the two spans at point 1
    const a = entityPolyline(before), b = entityPolyline(after);
    expect(b.slice(32)).toEqual(a.slice(32));
    expect(Math.max(...b.slice(0, 32).map((q, i) => q.distanceTo(a[i]!)))).toBeGreaterThan(0.3);
  });

  it("the other tip turns the handle the other way round", async () => {
    const live = liveSketch([SP("s", WAVE)]);
    await live.settle();
    live.s.selected.add("s");
    const sp = spline(live), from = tip(sp, 2, -1), to = { x: from.x - 1, y: from.y + 3 };
    dragTo(live, from, to);
    const P2 = sp.points[2]!;
    expect(spline(live).tangents?.[2]).toEqual({ x: -3 * (to.x - P2.x), y: -3 * (to.y - P2.y) });
  });

  it("is one undo step, and undo takes the handle away again", async () => {
    const live = liveSketch([SP("s", WAVE)]);
    await live.settle();
    live.s.selected.add("s");
    const sp = spline(live), from = tip(sp, 1);
    dragTo(live, from, { x: from.x + 3, y: from.y });
    await live.settle();
    expect(spline(live).tangents).toBeTruthy();
    live.s.undoEdit();
    await live.settle();
    expect(spline(live).tangents).toBeUndefined();
    expect(spline(live).points).toEqual(sp.points);
  });

  it("Esc mid-drag puts the handle back as it was", async () => {
    const live = liveSketch([SP("s", WAVE)]);
    await live.settle();
    live.s.selected.add("s");
    const from = tip(spline(live), 1);
    dragTo(live, from, { x: from.x + 3, y: from.y - 2 }, false);
    expect(spline(live).tangents?.[1], "the drag moved the handle").toBeTruthy();
    esc(live);
    live.release();
    await live.settle();
    expect(spline(live).tangents).toBeUndefined();
  });

  it("a click on a tip that does not move changes nothing", async () => {
    const live = liveSketch([SP("s", WAVE)]);
    await live.settle();
    live.s.selected.add("s");
    const p = tip(spline(live), 1);
    live.click(p.x, p.y);
    await live.settle();
    expect(spline(live).tangents).toBeUndefined();
    expect(live.s.selected.has("s")).toBe(true);
  });

  it("is capped at five times the longer chord beside the point", async () => {
    const live = liveSketch([SP("s", WAVE)]);
    await live.settle();
    live.s.selected.add("s");
    const sp = spline(live), from = tip(sp, 1);
    dragTo(live, from, { x: from.x + 500, y: from.y });
    const T = spline(live).tangents![1]!;
    const chord = Math.hypot(10, 8); // both chords at point 1 are this long
    expect(Math.hypot(T.x, T.y)).toBeCloseTo(5 * chord, 9);
  });

  it("only on a selected spline: unselected, the same press grabs nothing of it", async () => {
    const live = liveSketch([SP("s", WAVE)]);
    await live.settle();
    const from = tip(spline(live), 1);
    dragTo(live, from, { x: from.x + 3, y: from.y });
    await live.settle();
    expect(spline(live).tangents).toBeUndefined();
  });

  it("an older spline (not as drawn) has no handles", async () => {
    const live = liveSketch([SP("s", WAVE, {})]);
    await live.settle();
    live.s.selected.add("s");
    const from = tip(spline(live), 1);
    dragTo(live, from, { x: from.x + 3, y: from.y });
    await live.settle();
    expect(spline(live).tangents).toBeUndefined();
  });

  it("dragging a fit point carries its handle along unchanged (a rigid vector)", async () => {
    const T = { x: 6, y: -3 };
    const live = liveSketch([SP("s", WAVE, { asDrawn: true, tangents: [null, T, null, null] })]);
    await live.settle();
    live.s.selected.add("s");
    await live.drag([10, 8], [12, 11]);
    const after = spline(live);
    expect(after.points[1]!.x).toBeCloseTo(12, 6);
    expect(after.tangents?.[1]).toEqual(T);
  });
});

describe("a handle at an end a tangency holds", () => {
  const ents = () => [L("l", 0, 0, 40, 0), SP("s", [[40, 0], [50, 12], [70, 10]], { asDrawn: true, tangents: [{ x: 9, y: 0 }, null, null] })];
  const cons = (): SketchConstraint[] => [{ type: "splineTangent", spline: "s", end: 0, other: "l" }];

  it("drags its length only: the direction stays the tangency's", async () => {
    const live = liveSketch(ents(), cons());
    await live.settle();
    live.s.selected.add("s");
    const from = tip(spline(live), 0, 1); // (43, 0)
    dragTo(live, from, { x: 50, y: 6 });
    await live.settle();
    const T = spline(live).tangents![0]!;
    expect(T.y).toBeCloseTo(0, 9);
    expect(T.x).toBeCloseTo(3 * 10, 6); // the cursor's x, projected on the handle
  });

  it("the solver turns the handle, not the fit points, when the line turns", async () => {
    // the line is turned to 30 degrees about the joint and Fixed there at
    // both ends, so the solve can only satisfy the tangency on the spline side
    const fixed = (): SketchConstraint[] => [...cons(), { type: "fix", e: "l", p: 0 }, { type: "fix", e: "l", p: 1 }];
    const live = liveSketch(ents(), fixed());
    await live.settle();
    const ang = Math.PI / 6;
    live.s.entities = live.s.entities.map((e) => (e.id === "l" ? L("l", 40 - 40 * Math.cos(ang), -40 * Math.sin(ang), 40, 0) : e));
    live.s.requestSolve();
    await live.settle();
    const sp = spline(live), T = sp.tangents![0]!;
    expect(Math.atan2(T.y, T.x)).toBeCloseTo(ang, 6);
    expect(Math.hypot(T.x, T.y)).toBeCloseTo(9, 6);
    expect(sp.points[1]).toEqual({ x: 50, y: 12 });
  });
});

describe("resetting a handle", () => {
  it("a double-click on a tip puts it back to automatic, one undo step", async () => {
    const live = liveSketch([SP("s", WAVE, { asDrawn: true, tangents: [null, { x: 4, y: 12 }, null, null] })]);
    await live.settle();
    live.s.selected.add("s");
    doubleClick(live, tip(spline(live), 1));
    await live.settle();
    expect(spline(live).tangents, "the last handle gone takes the field with it").toBeUndefined();
    live.s.undoEdit();
    await live.settle();
    expect(spline(live).tangents?.[1]).toEqual({ x: 4, y: 12 });
  });

  it("the right-click menu offers Reset tangent on a handled fit point, and does it", async () => {
    const live = liveSketch([SP("s", WAVE, { asDrawn: true, tangents: [null, { x: 4, y: 12 }, { x: 1, y: -9 }, null] })]);
    await live.settle();
    const items = rightClick(live, { x: 10, y: 8 });
    const reset = items.find((i) => i.label === t("sketch.menu.resetSplineTangent"));
    expect(reset).toBeTruthy();
    reset!.onClick!();
    await live.settle();
    expect(spline(live).tangents).toEqual([null, null, { x: 1, y: -9 }, null]);
    // and a fit point with no handle set offers nothing to reset
    expect(rightClick(live, { x: 30, y: 8 }).some((i) => i.label === t("sketch.menu.resetSplineTangent"))).toBe(false);
  });
});

describe("copies of a spline with handles draw the copied curve", () => {
  const src = SP("s", WAVE, { asDrawn: true, tangents: [{ x: 8, y: 14 }, null, { x: 6, y: -10 }, null] }) as Spline;
  it("a mirror image", () => {
    const live = liveSketch([src]);
    const r = reflection({ x: -5, y: -3 }, { x: 15, y: 30 });
    const m = internals(live).reflectEntity(src, r, new Map()) as Spline;
    const want = entityPolyline(src).map((q) => r.point({ x: q.x, y: q.y }));
    const got = entityPolyline(m);
    expect(Math.max(...got.map((q, i) => Math.hypot(q.x - want[i]!.x, q.y - want[i]!.y)))).toBeLessThan(1e-9);
  });

  it("an offset copy keeps the handles and moves a handled point square to its handle", () => {
    const res = offsetEntity([src], 0, 2)!;
    const copy = res.entities[1] as Spline;
    expect(copy.tangents).toEqual(src.tangents);
    const T = src.tangents![0]!, l = Math.hypot(T.x, T.y);
    expect(copy.points[0]!.x).toBeCloseTo(0 - (T.y / l) * 2, 12);
    expect(copy.points[0]!.y).toBeCloseTo(0 + (T.x / l) * 2, 12);
  });
});
