// Adding a fit point to a spline you have drawn, and taking one out again
// (TA 9e8e0b6e, John R: "How to add additional points to a spline to edit its
// shape?"). There was no way to: the points a spline was drawn with were the
// only ones it would ever have, so a curve that needed one more bend had to be
// drawn again.
//
// Entered where the user enters: a double-click on the curve through the real
// onPointerDown / endDrag, and the real right-click menu, with the real solve
// pump and undo history (liveSketch). Read back is what the user sees: the
// spline's fit points, where its curve runs, and where its constrained ends
// sit after the solve.
import { describe, it, expect, vi } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));
vi.mock("../ui/toast", () => ({ toast: vi.fn(() => () => {}) }));
vi.mock("../ui/prompt", () => ({ setPrompt: () => {} }));
vi.mock("../ui/menu", () => ({ contextMenu: vi.fn(), dismissContextMenu: vi.fn() }));

import { liveSketch, PX } from "./liveSketch.testkit";
import { splinePolyline } from "./spline";
import { contextMenu, type CtxItem } from "../ui/menu";
import { t } from "../i18n";
import type { ResolvedEntity } from "./snap";
import type { SketchConstraint } from "../types";

type Spline = Extract<ResolvedEntity, { type: "spline" }>;
type P = { x: number; y: number };
const SP = (id: string, pts: [number, number][], flags: { asDrawn?: true; closed?: true } = { asDrawn: true }): ResolvedEntity =>
  ({ type: "spline", id, points: pts.map(([x, y]) => ({ x, y })), ...flags });
const L = (id: string, x1: number, y1: number, x2: number, y2: number): ResolvedEntity => ({ type: "line", id, x1, y1, x2, y2 });

const WAVE: [number, number][] = [[0, 0], [10, 8], [20, 0], [30, 8]];

/** the spline `id` as it stands */
const spline = (live: ReturnType<typeof liveSketch>, id = "s") => live.ent(id) as Spline;

/** the point of the DRAWN curve nearest `p`, and how far it is */
function onCurve(sp: Spline, p: P): number {
  let best = Infinity;
  const pl = splinePolyline(sp.points, 400, sp.closed);
  for (let i = 1; i < pl.length; i++) {
    const a = pl[i - 1]!, b = pl[i]!;
    const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    const u = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(a.x + u * dx - p.x, a.y + u * dy - p.y));
  }
  return best;
}

/** how far the curve of `after` strays from the curve of `before`, at most */
const strays = (before: Spline, after: Spline) =>
  Math.max(...splinePolyline(after.points, 64, after.closed).map((q) => onCurve(before, q)));

/** a double-click at plane point (x, y): two presses on one spot, each released */
function doubleClick(live: ReturnType<typeof liveSketch>, x: number, y: number) {
  const ev = { button: 0, clientX: x * PX, clientY: y * PX, pointerId: 1, shiftKey: false, ctrlKey: false, metaKey: false, preventDefault() {}, stopPropagation() {} } as unknown as PointerEvent;
  live.s.lastPress = null; // a fresh gesture
  live.s.onPointerDown(ev);
  live.s.endDrag(1);
  live.s.onPointerDown(ev);
  live.s.endDrag(1);
}

/** a right-click at plane point (x, y): the menu it opened */
function rightClick(live: ReturnType<typeof liveSketch>, x: number, y: number): CtxItem[] {
  vi.mocked(contextMenu).mockClear();
  live.s.onContextMenu({ clientX: x * PX, clientY: y * PX, preventDefault() {} } as unknown as MouseEvent);
  return (vi.mocked(contextMenu).mock.calls[0]?.[2] ?? []) as CtxItem[];
}
const item = (items: CtxItem[], key: string) => items.find((i) => i.label === t(key));

/** a point ON the drawn curve, in span `span` part way `f` along its samples */
function curvePoint(sp: Spline, span: number, f = 0.5): P {
  const pl = splinePolyline(sp.points, 16, sp.closed);
  const q = pl[span * 16 + Math.round(f * 16)]!;
  return { x: q.x, y: q.y };
}

describe("a double-click on a spline's curve adds a fit point there", () => {
  it("between the two fit points either side of the click, ON the curve, and the curve hardly moves", async () => {
    const live = liveSketch([SP("s", WAVE)]);
    await live.settle();
    const before = structuredClone(spline(live));
    const at = curvePoint(before, 1); // the middle of the second span
    doubleClick(live, at.x, at.y);
    await live.settle();
    const after = spline(live);
    expect(after.points).toHaveLength(5);
    // the drawn points stay, in order, with the new one between 1 and 2
    expect([after.points[0], after.points[1], after.points[3], after.points[4]]).toEqual(before.points);
    const added = after.points[2]!;
    expect(Math.hypot(added.x - at.x, added.y - at.y), "the point lands where the click was").toBeLessThan(1e-3);
    expect(onCurve(before, added), "on the curve as it was").toBeLessThan(1e-3);
    // It moves a little, and it cannot not: the drawn curve leaves each fit
    // point heading from the point before it to the point after it (spline.ts),
    // so the two fit points either side now head for the new one. Measured
    // for a point added mid-span: 0.46 mm on this sharp wave of 10 mm spans,
    // 0.13 to 0.16 mm on a gentle arch of the same spacing (a quarter of the
    // way along a span: up to 0.78 and 0.22 mm).
    expect(strays(before, after)).toBeLessThan(0.5);
    expect(after.asDrawn, "it still builds as drawn").toBe(true);
  });

  it("a click a little off the curve puts the point on the curve, not where the cursor was", async () => {
    const live = liveSketch([SP("s", WAVE)]);
    await live.settle();
    const before = structuredClone(spline(live));
    const at = curvePoint(before, 0, 0.4);
    doubleClick(live, at.x + 0.2, at.y - 0.2);
    await live.settle();
    const after = spline(live);
    expect(after.points).toHaveLength(5);
    expect(onCurve(before, after.points[1]!)).toBeLessThan(1e-3);
  });

  it("is one undo step", async () => {
    const live = liveSketch([SP("s", WAVE)]);
    await live.settle();
    const before = structuredClone(spline(live));
    const at = curvePoint(before, 2);
    doubleClick(live, at.x, at.y);
    await live.settle();
    expect(spline(live).points).toHaveLength(5);
    live.s.undoEdit();
    await live.settle();
    expect(spline(live).points).toEqual(before.points);
  });

  it("the constraints on its ends still hold the same ends", async () => {
    // fixed at its start, its end joined to a line's start
    const cons: SketchConstraint[] = [
      { type: "fix", e: "s", p: 0 },
      { type: "coincident", e1: "s", p1: 1, e2: "l", p2: 0 },
    ];
    const live = liveSketch([SP("s", WAVE), L("l", 30, 8, 40, 8)], cons);
    await live.settle();
    const at = curvePoint(spline(live), 2);
    doubleClick(live, at.x, at.y);
    await live.settle();
    const after = spline(live);
    expect(after.points).toHaveLength(5);
    expect(live.s.constraints).toEqual(cons);
    expect(after.points[0]).toEqual({ x: expect.closeTo(0, 6), y: expect.closeTo(0, 6) });
    expect(after.points[4]).toEqual({ x: expect.closeTo(30, 6), y: expect.closeTo(8, 6) });
    // and the join is still a join: dragging the line's start takes the spline's end
    await live.drag([30, 8], [32, 10]);
    const l = live.ent("l") as Extract<ResolvedEntity, { type: "line" }>;
    const end = spline(live).points[4]!;
    expect(Math.hypot(end.x - l.x1, end.y - l.y1)).toBeLessThan(1e-6);
    expect(Math.hypot(end.x - 32, end.y - 10)).toBeLessThan(1e-3);
  });

  it("on a closed spline, in the span back to the first point, the first point stays first", async () => {
    const live = liveSketch([SP("s", [[0, 0], [20, 0], [20, 15], [0, 15]], { asDrawn: true, closed: true })]);
    await live.settle();
    const before = structuredClone(spline(live));
    const at = curvePoint(before, 3); // the closing span, (0,15) back to (0,0)
    doubleClick(live, at.x, at.y);
    await live.settle();
    const after = spline(live);
    expect(after.points).toHaveLength(5);
    expect(after.points.slice(0, 4)).toEqual(before.points);
    expect(after.closed).toBe(true);
    expect(onCurve(before, after.points[4]!)).toBeLessThan(1e-3);
  });

  it("on a line it still takes the whole chain", async () => {
    const live = liveSketch([L("a", 0, 0, 10, 0), L("b", 10, 0, 10, 10)]);
    await live.settle();
    doubleClick(live, 5, 0);
    expect([...live.s.selected].sort()).toEqual(["a", "b"]);
  });
});

describe("the right-click menu adds and removes spline fit points", () => {
  it("Add point on the curve", async () => {
    const live = liveSketch([SP("s", WAVE)]);
    await live.settle();
    const before = structuredClone(spline(live));
    const at = curvePoint(before, 1, 0.3);
    const items = rightClick(live, at.x, at.y);
    expect(item(items, "sketch.menu.removeSplinePoint")).toBeUndefined();
    item(items, "sketch.menu.addSplinePoint")!.onClick!();
    await live.settle();
    const after = spline(live);
    expect(after.points).toHaveLength(5);
    expect(Math.hypot(after.points[2]!.x - at.x, after.points[2]!.y - at.y)).toBeLessThan(1e-3);
  });

  it("Remove point on an inner fit point, one undo step", async () => {
    const live = liveSketch([SP("s", [[0, 0], [10, 8], [15, 3], [20, 0], [30, 8]])]);
    await live.settle();
    const before = structuredClone(spline(live));
    const items = rightClick(live, 15, 3);
    expect(item(items, "sketch.menu.addSplinePoint")).toBeUndefined();
    item(items, "sketch.menu.removeSplinePoint")!.onClick!();
    await live.settle();
    expect(spline(live).points).toEqual([{ x: 0, y: 0 }, { x: 10, y: 8 }, { x: 20, y: 0 }, { x: 30, y: 8 }]);
    live.s.undoEdit();
    await live.settle();
    expect(spline(live).points).toEqual(before.points);
  });

  it("no Remove point on an end, or where the spline would have too few left", async () => {
    const live = liveSketch([
      SP("s", WAVE),
      SP("c", [[50, 0], [70, 0], [60, 15]], { asDrawn: true, closed: true }),
    ]);
    await live.settle();
    expect(item(rightClick(live, 0, 0), "sketch.menu.removeSplinePoint"), "an open spline's start").toBeUndefined();
    expect(item(rightClick(live, 30, 8), "sketch.menu.removeSplinePoint"), "its end").toBeUndefined();
    expect(item(rightClick(live, 70, 0), "sketch.menu.removeSplinePoint"), "a closed one at three points").toBeUndefined();
    expect(item(rightClick(live, 10, 8), "sketch.menu.removeSplinePoint"), "an inner point").toBeDefined();
  });

  it("nothing on a line", async () => {
    const live = liveSketch([L("a", 0, 0, 10, 0)]);
    await live.settle();
    const items = rightClick(live, 5, 0);
    expect(items.length).toBeGreaterThan(0);
    expect(item(items, "sketch.menu.addSplinePoint")).toBeUndefined();
  });
});

describe("tangent handles stay on their own fit points as points go in and out", () => {
  const T0 = { x: 12, y: 4 }, T2 = { x: 5, y: -9 };
  const handled = () => SP("s", WAVE, { asDrawn: true, ...({ tangents: [T0, null, T2, null] } as object) });

  it("a point added between two handled points gets an automatic handle; theirs move with them", async () => {
    const live = liveSketch([handled()]);
    await live.settle();
    const before = structuredClone(spline(live));
    // a point mid-way along the second span (between points 1 and 2), on the curve as drawn
    const pl = splinePolyline(before.points, 16, false, before.tangents);
    const at = pl[16 + 8]!;
    doubleClick(live, at.x, at.y);
    await live.settle();
    const after = spline(live);
    expect(after.points).toHaveLength(5);
    expect(after.tangents).toEqual([T0, null, null, T2, null]);
    // the new point is on the curve as it was drawn, handles and all
    expect(Math.hypot(after.points[2]!.x - at.x, after.points[2]!.y - at.y)).toBeLessThan(1e-3);
  });

  it("removing a point drops its handle with it and keeps the rest in line", async () => {
    const live = liveSketch([SP("s", [[0, 0], [10, 8], [20, 0], [30, 8], [40, 0]], { asDrawn: true, ...({ tangents: [T0, { x: 1, y: 1 }, T2, null, null] } as object) })]);
    await live.settle();
    item(rightClick(live, 10, 8), "sketch.menu.removeSplinePoint")!.onClick!();
    await live.settle();
    const after = spline(live);
    expect(after.points.map((q) => [q.x, q.y])).toEqual([[0, 0], [20, 0], [30, 8], [40, 0]]);
    expect(after.tangents).toEqual([T0, T2, null, null]);
  });
});
