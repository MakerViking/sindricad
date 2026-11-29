// "Remove the snap that is in the way" (widen-timeline round 3, g4-snap).
//
// Thomas drew a second rectangle from a corner of the first to the middle of
// the first one's bottom edge. Both clicks snapped, so the sketch quietly got a
// corner join and a midpoint tie he never asked for one by one. Typing a new
// width on the second rectangle was then refused, naming constraint KINDS
// ("Coincident, Midpoint"), and the only way forward was to know which glyph to
// find and delete. The refusal now names the shapes as the sketch shows them
// and offers to remove a snap that alone is in the way and apply the typed
// width, as one undo step.
//
// Only a join the DRAW made is ever offered: the draw marks it (`snap: true`,
// SketchMode.emitSnapCoincidences). A corner join added on purpose with the
// constraint tool, or one saved before the mark existed, is never offered, so
// one click can never detach two profiles the user joined deliberately. When
// two snaps each free it, both are offered and the user picks; more are listed.
//
// Entered where the user enters: the rectangle is DRAWN through the real
// pointer handlers (only the snap finder is stubbed, to say what each click
// landed on), the width goes through SketchMode.applyDimensionEdit (the canvas
// badge and the inspector of an open sketch both land in editDimension), the
// real solve pump, the real planegcs, the real undo history.

import { describe, it, expect, vi, beforeEach } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));
vi.mock("../ui/prompt", () => ({ setPrompt: () => {} }));
type Action = { label: string; onClick: () => void };
const toasts: { msg: string; action?: Action; secondaryAction?: Action }[] = [];
vi.mock("../ui/toast", () => ({
  toast: (msg: string, o: { action?: Action; secondaryAction?: Action } = {}) => {
    toasts.push({ msg, ...o });
    return () => {};
  },
}));
import * as THREE from "three";
import { liveSketch, PX } from "./liveSketch.testkit";
import type { SketchConstraint } from "../types";
import { rectCorners } from "./region";
import { snapOffer, snapsInTheWay, SNAP_SEARCH_BUDGET_MS } from "./dimConflict";
import { noteEntityId } from "./id";

const rect = (id: string, x: number, y: number, width: number, height: number) =>
  ({ type: "rectangle", id, x, y, width, height }) as never;

const geo = (s: { entities: any[] }) =>
  JSON.stringify(s.entities.filter((e) => e.type === "rectangle").map((e) => [e.id, +e.x.toFixed(6), +e.y.toFixed(6), +e.width.toFixed(6), +e.height.toFixed(6)]));
const corners = (e: any) => rectCorners(e.x, e.y, e.width, e.height);

type Hit = { at: [number, number]; kind: "endpoint" | "midpoint"; ref?: { id: string; idx: number }; curve?: string };

/** A sketch with Rectangle 1 (e1): 40 x 20, bottom-left on the origin, both
 *  sides typed. `hits` are what the snap finder reports under the cursor. */
function sketchWithR1(hits: Hit[], extra: SketchConstraint[] = []) {
  noteEntityId("e1"); // as enter() does for a loaded id: a drawn shape never reuses it
  const live = liveSketch([rect("e1", 20, 10, 40, 20)] as never, [
    { type: "coincident", e1: "__origin__", p1: 0, e2: "e1", p2: 0 },
    { type: "distance", line: "e1~0", value: 40, id: "c1" },
    { type: "distance", line: "e1~3", value: 20, id: "c2" },
    ...extra,
  ] as SketchConstraint[]);
  const s = live.s as any;
  // only the snap FINDER is stubbed: what a click landed on, as snap() reports it
  s.snapAt = (cx: number, cy: number) => {
    const p = new THREE.Vector2(cx / PX, cy / PX);
    const h = hits.find((k) => Math.hypot(k.at[0] - p.x, k.at[1] - p.y) < 1e-6);
    const world = new THREE.Vector3(p.x, p.y, 0);
    return h ? { p, kind: h.kind, ref: h.ref, curve: h.curve, world } : { p, kind: "free", world };
  };
  // the draw tool's dim box, with nothing typed in it
  s.dim = {
    isActive: false, isUserDriven: () => false, getValue: () => null,
    show() {}, hide() {}, updateFromCursor() {}, position() {}, placeAt() {},
  };
  s.showSnap = () => {};
  s.entityCurve = () => ({});
  s.candidates = [];
  return live;
}

/** Thomas's shape: Rectangle 2 DRAWN from Rectangle 1's top-left corner to the
 *  middle of its bottom edge, both clicks snapped. */
async function drawnShape() {
  const live = sketchWithR1([
    { at: [0, 20], kind: "endpoint", ref: { id: "e1", idx: 3 } },
    { at: [20, 0], kind: "midpoint", curve: "e1~0" },
  ]);
  live.s.setTool("rectangle");
  live.click(0, 20);
  live.click(20, 0);
  live.s.setTool("select");
  await live.settle();
  const r2 = live.s.entities.filter((e) => e.type === "rectangle").at(-1)! as any;
  return { live, r2: r2.id as string };
}

describe("a typed width refused by snaps made while drawing", () => {
  beforeEach(() => { toasts.length = 0; });

  it("the draw marks its own snaps, and the fixture is green with the width held at 20", async () => {
    const { live, r2 } = await drawnShape();
    expect((live.s as any).conflict).toBe(false);
    expect((live.ent(r2) as any).width).toBeCloseTo(20, 6);
    // the two joins the clicks made, each marked as made by the draw
    const made = live.s.constraints.filter((c) => (c as any).snap);
    expect(made).toEqual([
      { type: "coincident", e1: "e1", p1: 3, e2: r2, p2: 3, snap: true },
      { type: "midpoint", e: r2, p: 1, line: "e1~0", snap: true },
    ]);
  });

  it("names the shapes and lets the user pick between the two snaps; the first drops the latest and applies the width as one undo step", async () => {
    const { live, r2 } = await drawnShape();
    const geoBefore = geo(live.s);
    const consBefore = JSON.stringify(live.s.constraints);
    toasts.length = 0;

    (live.s as any).applyDimensionEdit(r2, "width", 30);
    await live.settle();

    // refused whole: nothing moved, nothing added
    expect(geo(live.s)).toBe(geoBefore);
    expect(JSON.stringify(live.s.constraints)).toBe(consBefore);
    expect(toasts).toHaveLength(1);
    const t0 = toasts[0]!;
    // the shapes as the sketch names them, never constraint kinds or raw ids
    expect(t0.msg).toContain("Rectangle 2 held at the middle of Rectangle 1");
    expect(t0.msg).toContain("Rectangle 1 joined to Rectangle 2");
    expect(t0.msg).not.toMatch(/Coincident|Midpoint|\be\d+\b/);
    // either one alone frees it: one button each, the most recent snap first
    expect(t0.action?.label).toContain("Rectangle 2 held at the middle of Rectangle 1");
    expect(t0.secondaryAction?.label).toContain("Rectangle 1 joined to Rectangle 2");

    t0.action!.onClick();
    await live.settle();

    const b = live.ent(r2) as any;
    const a = live.ent("e1") as any;
    expect((live.s as any).conflict).toBe(false);
    expect(b.width).toBeCloseTo(30, 4);
    // the join the user kept still holds: Rectangle 2's top-left on Rectangle 1's
    expect(corners(b)[3]!.distanceTo(corners(a)[3]!)).toBeLessThan(1e-6);
    // Rectangle 1 (both sides typed) did not move
    expect(a.width).toBeCloseTo(40, 6);
    expect(a.height).toBeCloseTo(20, 6);
    expect(corners(a)[0]!.length()).toBeLessThan(1e-6);
    const after = live.s.constraints as any[];
    expect(after.some((c) => c.type === "midpoint")).toBe(false);
    expect(after.filter((c) => c.type === "coincident")).toHaveLength(2);
    expect(after.find((c) => c.id === "c1")).toMatchObject({ value: 40 });
    expect(after.find((c) => c.id === "c2")).toMatchObject({ value: 20 });
    expect(after.some((c) => c.type === "distance" && c.line === `${r2}~0` && Math.abs(c.value - 30) < 1e-9)).toBe(true);

    // one undo step gives back the snap AND the old width together
    live.s.undoEdit();
    await live.settle();
    expect(geo(live.s)).toBe(geoBefore);
    expect(JSON.stringify(live.s.constraints)).toBe(consBefore);
  });

  it("the second button drops the corner join instead and keeps the midpoint", async () => {
    const { live, r2 } = await drawnShape();
    (live.s as any).applyDimensionEdit(r2, "width", 30);
    await live.settle();
    toasts[0]!.secondaryAction!.onClick();
    await live.settle();
    const a = live.ent("e1") as any, b = live.ent(r2) as any;
    expect((live.s as any).conflict).toBe(false);
    expect(b.width).toBeCloseTo(30, 4);
    // its bottom-right still at the middle of Rectangle 1's bottom edge
    expect(corners(b)[1]!.distanceTo(new THREE.Vector2(20, 0))).toBeLessThan(1e-6);
    expect(a.width).toBeCloseTo(40, 6);
    const after = live.s.constraints as any[];
    expect(after.some((c) => c.type === "midpoint")).toBe(true);
    expect(after.some((c) => c.type === "coincident" && c.e2 === r2)).toBe(false);
  });

  it("never drops a dimension the user typed: a conflict held only by typed dimensions offers nothing", async () => {
    const typed = [
      { type: "coincident", e1: "__origin__", p1: 0, e2: "e1", p2: 0 },
      { type: "distance", line: "e1~0", value: 40, id: "c1" },
      { type: "distance", line: "e1~3", value: 20, id: "c2" },
      { type: "p2pDistanceX", e1: "e1", p1: 3, e2: "e2", p2: 3, value: 0, id: "c3" },
      { type: "p2pDistanceX", e1: "e1", p1: 3, e2: "e2", p2: 1, value: 20, id: "c4" },
    ] as SketchConstraint[];
    const live = liveSketch([rect("e1", 20, 10, 40, 20), rect("e2", 10, 10, 20, 20)] as never, typed);
    live.s.requestSolve();
    await live.settle();
    expect((live.s as any).conflict).toBe(false);
    toasts.length = 0;
    (live.s as any).applyDimensionEdit("e2", "width", 30);
    await live.settle();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.action).toBeUndefined();
    expect(live.s.constraints).toHaveLength(typed.length);
  });

  it("an offer clicked after the sketch moved on does nothing to the sketch", async () => {
    const { live, r2 } = await drawnShape();
    (live.s as any).applyDimensionEdit(r2, "width", 30);
    await live.settle();
    const offer = toasts[0]!.action!;
    // the user deletes the midpoint glyph by hand first
    (live.s as any).deleteConstraint(live.s.constraints.findIndex((c) => c.type === "midpoint"));
    await live.settle();
    const consNow = JSON.stringify(live.s.constraints);
    const geoNow = geo(live.s);
    offer.onClick();
    await live.settle();
    expect(JSON.stringify(live.s.constraints)).toBe(consNow);
    expect(geo(live.s)).toBe(geoNow);
  });
});

// The widen report's real shape, in synthetic form: the one snap that alone
// frees the width is a CORNER JOIN, the other snap on the shape (a line drawn
// from the middle of Rectangle 2's top edge) has nothing to do with it, and the
// far side is held by a dimension the user typed. Whether the corner join is
// offered depends on who made it.
describe("a corner join that is the only way out", () => {
  beforeEach(() => { toasts.length = 0; });

  // Rectangle 2 (e2): 20 x 10 on Rectangle 1's top edge, its right side held
  // 20 from the origin by a typed X distance; a line (e3) from the middle of
  // its top edge, drawn with a snap.
  const shape = (weldDrawn: boolean) => {
    const weld = { type: "coincident", e1: "e1", p1: 3, e2: "e2", p2: 0, ...(weldDrawn ? { snap: true } : {}) };
    const live = liveSketch([rect("e1", 20, 10, 40, 20), rect("e2", 10, 25, 20, 10), { type: "line", id: "e3", x1: 10, y1: 30, x2: 10, y2: 40 } as never] as never, [
      { type: "coincident", e1: "__origin__", p1: 0, e2: "e1", p2: 0 },
      { type: "distance", line: "e1~0", value: 40, id: "c1" },
      { type: "distance", line: "e1~3", value: 20, id: "c2" },
      weld,
      { type: "p2pDistanceX", e1: "__origin__", p1: 0, e2: "e2", p2: 1, value: 20, id: "c3" },
      { type: "midpoint", e: "e3", p: 0, line: "e2~2", snap: true },
    ] as SketchConstraint[]);
    return live;
  };

  it("joined on purpose (the constraint tool, or a file from before the mark): never offered, only named", async () => {
    const live = shape(false);
    live.s.requestSolve();
    await live.settle();
    expect((live.s as any).conflict).toBe(false);
    const consBefore = JSON.stringify(live.s.constraints);
    toasts.length = 0;
    (live.s as any).applyDimensionEdit("e2", "width", 30);
    await live.settle();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.action).toBeUndefined();
    expect(toasts[0]!.secondaryAction).toBeUndefined();
    expect(toasts[0]!.msg).toContain("Rectangle 1 joined to Rectangle 2");
    expect(JSON.stringify(live.s.constraints)).toBe(consBefore);
  });

  it("joined by a snap while drawing: offered alone, and the unrelated midpoint is not", async () => {
    const live = shape(true);
    live.s.requestSolve();
    await live.settle();
    toasts.length = 0;
    (live.s as any).applyDimensionEdit("e2", "width", 30);
    await live.settle();
    const t0 = toasts[0]!;
    expect(t0.msg).toContain("A snap made while drawing is in the way: Rectangle 1 joined to Rectangle 2");
    expect(t0.action).toBeTruthy();
    expect(t0.secondaryAction).toBeUndefined();
    t0.action!.onClick();
    await live.settle();
    const b = live.ent("e2") as any;
    expect((live.s as any).conflict).toBe(false);
    expect(b.width).toBeCloseTo(30, 4);
    // the typed X distance still holds its right side at 20
    expect(corners(b)[1]!.x).toBeCloseTo(20, 4);
    expect(live.s.constraints.some((c) => c.type === "midpoint")).toBe(true);
  });
});

// The round-2 red fixture (dimEditAtomic.test.ts), the shape of the widen
// report's own sketch: Rectangle 4 is welded to a corner of Rectangle 2 AND
// held at the middle of its bottom edge, with its own width typed, so the
// sketch is red before anything is typed.
const redCons = (drawn: boolean): SketchConstraint[] => {
  const snap = drawn ? { snap: true } : {};
  return [
    { type: "coincident", e1: "__origin__", p1: 0, e2: "e0", p2: 2 },
    { type: "distance", line: "e0~0", value: 40, id: "c1" },
    { type: "distance", line: "e0~3", value: 80, id: "c2" },
    { type: "offset", pairs: [0, 1, 2, 3].map((k) => ({ src: `e0~${k}`, cpy: `e17~${k}` })), value: 3, id: "c18" },
    { type: "distance", line: "e73~0", value: 20, id: "c74" },
    { type: "coincident", e1: "e17", p1: 3, e2: "e73", p2: 3, ...snap },
    { type: "coincident", e1: "e17", p1: 2, e2: "e75", p2: 2, ...snap },
    { type: "midpoint", e: "e75", p: 0, line: "e17~0", ...snap },
    { type: "distance", line: "e75~0", value: 20, id: "c76" },
  ] as SketchConstraint[];
};
const redEnts = () => [rect("e0", -20, -40, 40, 80), rect("e17", -20, -40, 46, 86), rect("e73", -33, -40, 20, 86), rect("e75", -9, -40, 20, 86)];

describe("a widen refused in a sketch that was already red", () => {
  beforeEach(() => { toasts.length = 0; });

  it("snaps from this build: both ways out are offered, the wording does not say to fix it by hand, and the first comes out green and wider", async () => {
    const live = liveSketch(redEnts() as never, redCons(true));
    live.s.requestSolve();
    await live.settle();
    expect((live.s as any).conflict).toBe(true);
    const geoBefore = geo(live.s);
    const consBefore = JSON.stringify(live.s.constraints);
    toasts.length = 0;
    (live.s as any).applyDimensionEdit("e0", "width", 47); // retypes c1
    await live.settle();
    expect(geo(live.s)).toBe(geoBefore);
    expect(JSON.stringify(live.s.constraints)).toBe(consBefore);
    expect(toasts).toHaveLength(1);
    const t0 = toasts[0]!;
    expect(t0.msg).toMatch(/already/i);
    // a button follows: the sentence above it does not send the user to do it by hand
    expect(t0.msg).not.toContain("Remove or fix those first");
    expect(t0.action?.label).toContain("Rectangle 4 held at the middle of Rectangle 2");
    expect(t0.secondaryAction?.label).toContain("Rectangle 2 joined to Rectangle 4");

    t0.action!.onClick();
    await live.settle();
    expect((live.s as any).conflict).toBe(false);
    const r1 = live.ent("e0") as any, r2 = live.ent("e17") as any, r4 = live.ent("e75") as any;
    expect(r1.width).toBeCloseTo(47, 4);
    expect(r2.width).toBeCloseTo(53, 4); // the offset copy followed, 3 each side
    expect(r4.width).toBeCloseTo(20, 4); // its typed width kept
    // the corner weld kept: Rectangle 4's top-right on Rectangle 2's
    expect(corners(r4)[2]!.distanceTo(corners(r2)[2]!)).toBeLessThan(1e-6);
    const after = live.s.constraints as any[];
    expect(after.some((c) => c.type === "midpoint")).toBe(false);
    expect(after).toHaveLength(redCons(true).length - 1);
    expect(after.find((c) => c.id === "c1")).toMatchObject({ value: 47 });

    live.s.undoEdit();
    await live.settle();
    expect(JSON.stringify(live.s.constraints)).toBe(consBefore);
  });

  it("joins saved before the mark existed: nothing is offered, the shapes are named, and the hand-fix sentence stays", async () => {
    const live = liveSketch(redEnts() as never, redCons(false));
    live.s.requestSolve();
    await live.settle();
    toasts.length = 0;
    (live.s as any).applyDimensionEdit("e0", "width", 47);
    await live.settle();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.action).toBeUndefined();
    expect(toasts[0]!.msg).toContain("Rectangle 4 held at the middle of Rectangle 2");
    expect(toasts[0]!.msg).toContain("Remove or fix those first");
    expect(toasts[0]!.msg).not.toMatch(/\be(0|17|73|75)\b/);
  });

  it("a width no snap can free is refused with no offer", async () => {
    // the offset copy cannot be 60 wide while Rectangle 1's typed 40 holds
    const live = liveSketch(redEnts() as never, redCons(true));
    live.s.requestSolve();
    await live.settle();
    toasts.length = 0;
    (live.s as any).applyDimensionEdit("e17", "width", 60);
    await live.settle();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.action).toBeUndefined();
  });
});

describe("the offer search's limits", () => {
  const snaps = (n: number): SketchConstraint[] =>
    Array.from({ length: n }, (_, i) => ({ type: "midpoint", e: `p${i}`, p: 0, line: "L", snap: true }) as SketchConstraint);
  const edited = { type: "distance", line: "L", value: 30, id: "d" } as SketchConstraint;

  it("more ways out than buttons: the snaps are listed and there is no button to guess with", async () => {
    const list = [...snaps(4), edited];
    let solves = 0;
    const choices = await snapsInTheWay(list, new Set([0, 1, 2, 3]), edited, async () => { solves++; return true; });
    // it stops at one past the two it can offer side by side
    expect(choices).toHaveLength(3);
    expect(solves).toBe(3);
    const o = snapOffer(choices, []);
    expect(o.actions).toEqual([]);
    expect(o.msg).toMatch(/^Any one of these snaps made while drawing/);
  });

  it("stops when its time is up, and with nothing found offers nothing", async () => {
    const list = [...snaps(10), edited];
    let clock = 0;
    let solves = 0;
    const choices = await snapsInTheWay(list, new Set(list.map((_, i) => i)), edited, async () => {
      solves++;
      clock += SNAP_SEARCH_BUDGET_MS * 0.6; // a slow sketch: each solve takes most of the budget
      return false;
    }, () => clock);
    expect(choices).toEqual([]);
    expect(solves).toBe(2);
  });
});

describe("conflictImplicit follows the sketch", () => {
  it("is cleared on undo and when the constraint or entity goes", async () => {
    const live = liveSketch([rect("e1", 20, 10, 40, 20), rect("e2", 10, 10, 20, 20)] as never, [
      { type: "coincident", e1: "__origin__", p1: 0, e2: "e1", p2: 0 },
      { type: "distance", line: "e1~0", value: 40, id: "c1" },
      { type: "distance", line: "e1~3", value: 20, id: "c2" },
      { type: "coincident", e1: "e1", p1: 3, e2: "e2", p2: 3, snap: true },
      { type: "midpoint", e: "e2", p: 1, line: "e1~0", snap: true },
    ] as SketchConstraint[]);
    live.s.requestSolve();
    await live.settle();
    // planted as if a solve had blamed Rectangle 2's own ties
    (live.s as any).conflictImplicit = ["e2~v1"];
    (live.s as any).deleteConstraint(4);
    expect((live.s as any).conflictImplicit).toEqual([]);

    (live.s as any).conflictImplicit = ["e2~v1"];
    live.s.undoEdit();
    expect((live.s as any).conflictImplicit).toEqual([]);

    (live.s as any).conflictImplicit = ["e2~v1", "e1~h0"];
    live.s.selected.add("e2");
    (live.s as any).deleteSelected();
    expect((live.s as any).conflictImplicit).toEqual(["e1~h0"]);
  });
});
