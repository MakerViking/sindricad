// The closed-sketch twin of sketch/snapInTheWay.test.ts (g4-snap): a width
// typed into the inspector for a sketch that is not open goes through
// DocumentStore.commitSketchDimension, and a constraint row of the parameters
// panel through commitSketchConstraintDim. Refused because a snap made while
// drawing pins it, the warning names the shapes the way the sketch does
// ("Rectangle 2 held at the middle of Rectangle 1", never e2 / e1~0 or
// "Midpoint") and offers to remove that snap and apply the value, as one
// document undo step. A join not made by the draw is never offered. A sketch
// that was already red names its shapes the same way.
//
// The buttons are the real ones: DocumentStore.onWarning is wired to the same
// warningToast main.ts wires it to, the toast is rendered into a fake DOM, and
// the test clicks the button the user would.
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));
vi.stubGlobal("window", { setTimeout, clearTimeout });

import { DocumentStore } from "./store";
import { solveSketchFeature } from "../sketch/headlessSolve";
import { initSolver } from "../sketch/solver";
import { rectCorners } from "../sketch/region";
import { sketchDimRows } from "../sketch/dimRows";
import { resolveRealEntities } from "../sketch/resolve";
import { warningToast } from "../ui/toast";
import { FakeEl, installFakeDocument } from "../ui/fakeDom.testkit";
import type { CadDocument, Feature, RebuildReply, SketchConstraint } from "../types";
import type { GeometryBackend } from "../geometry/client";
import mainSrc from "../main.ts?raw";

const backend = (): GeometryBackend => ({
  async rebuild(): Promise<RebuildReply> { return { ok: false, error: { message: "stub" } }; },
  async init() {},
  onStatus() { return () => {}; },
  connected: true,
} as unknown as GeometryBackend);

const rect = (id: string, x: number, y: number, width: number, height: number) => ({ type: "rectangle", id, x, y, width, height });

// Rectangle 1: 40 x 20 on the origin, both sides typed. Rectangle 2 drawn from
// Rectangle 1's top-left corner to the middle of its bottom edge: both joins
// carry the draw's mark.
const snapDoc = (): CadDocument => ({
  parameters: {},
  features: [{
    id: "f1", type: "sketch", plane: "XY", name: "Sketch1",
    entities: [rect("e1", 20, 10, 40, 20), rect("e2", 10, 10, 20, 20)],
    constraints: [
      { type: "coincident", e1: "__origin__", p1: 0, e2: "e1", p2: 0 },
      { type: "distance", line: "e1~0", value: 40, id: "c1" },
      { type: "distance", line: "e1~3", value: 20, id: "c2" },
      { type: "coincident", e1: "e1", p1: 3, e2: "e2", p2: 3, snap: true },
      { type: "midpoint", e: "e2", p: 1, line: "e1~0", snap: true },
    ] as SketchConstraint[],
  }] as Feature[],
} as unknown as CadDocument);

// A point drawn onto Rectangle 1's top edge (a snap: on that line), held 30
// from Rectangle 1's corner on the origin by a distance the user typed: a CONSTRAINT row on the panel.
// `drawn` says whether the on-line join carries the draw's mark.
const pointDoc = (drawn: boolean): CadDocument => ({
  parameters: {},
  features: [{
    id: "f1", type: "sketch", plane: "XY", name: "Sketch1",
    entities: [rect("e1", 20, 10, 40, 20), { type: "point", id: "e3", x: Math.sqrt(500), y: 20 }],
    constraints: [
      { type: "coincident", e1: "__origin__", p1: 0, e2: "e1", p2: 0 },
      { type: "distance", line: "e1~0", value: 40, id: "c1" },
      { type: "distance", line: "e1~3", value: 20, id: "c2" },
      { type: "pointOn", e: "e3", p: 0, curve: "e1~2", ...(drawn ? { snap: true } : {}) },
      { type: "p2pDistance", e1: "e1", p1: 0, e2: "e3", p2: 0, value: 30, id: "c3" },
    ] as SketchConstraint[],
  }] as Feature[],
} as unknown as CadDocument);

// The round-2 red fixture (sketchDimRefusedAtomic.test.ts): four rectangles,
// the fourth stored where its three ties cannot all hold.
const redDoc = (): CadDocument => ({
  parameters: {},
  features: [{
    id: "f1", type: "sketch", plane: "XY", name: "Sketch1",
    entities: [rect("e0", -20, -40, 40, 80), rect("e17", -20, -40, 46, 86), rect("e73", -33, -40, 20, 86), rect("e75", -9, -40, 20, 86)],
    constraints: [
      { type: "coincident", e1: "__origin__", p1: 0, e2: "e0", p2: 2 },
      { type: "distance", line: "e0~0", value: 40, id: "c1" },
      { type: "distance", line: "e0~3", value: 80, id: "c2" },
      { type: "offset", pairs: [0, 1, 2, 3].map((k) => ({ src: `e0~${k}`, cpy: `e17~${k}` })), value: 3, id: "c18" },
      { type: "distance", line: "e73~0", value: 20, id: "c74" },
      { type: "coincident", e1: "e17", p1: 3, e2: "e73", p2: 3, snap: true },
      { type: "coincident", e1: "e17", p1: 2, e2: "e75", p2: 2, snap: true },
      { type: "midpoint", e: "e75", p: 0, line: "e17~0", snap: true },
      { type: "distance", line: "e75~0", value: 20, id: "c76" },
    ] as SketchConstraint[],
  }] as Feature[],
} as unknown as CadDocument);

const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };
const sketch = (s: DocumentStore) => s.document.features.find((f) => f.id === "f1") as Extract<Feature, { type: "sketch" }>;
const ent = (s: DocumentStore, id: string) => sketch(s).entities.find((e: any) => e.id === id) as any;
const corners = (e: any) => rectCorners(e.x, e.y, e.width, e.height);

/** The toasts on screen, as the user reads them: the message and its buttons. */
const shown = () => {
  const stack = (document.body as unknown as FakeEl).children[0];
  return (stack?.children ?? []).map((el) => ({
    msg: el.children.find((c) => c.className === "toast-msg")?.textContent ?? "",
    buttons: el.children.filter((c) => c.className.startsWith("toast-action")),
  }));
};
const click = (b: FakeEl) => b.dispatch("click");

function store(doc: CadDocument) {
  const s = new DocumentStore(backend(), doc);
  s.headlessSolve = solveSketchFeature;
  s.onWarning = warningToast; // what main.ts wires
  return s;
}

beforeAll(async () => { expect(await initSolver()).toBe(true); });
// once: the toast stack is made on the first toast and kept, as in the app
installFakeDocument();
beforeEach(() => void (document.body as unknown as FakeEl).children[0]?.children.splice(0));

describe("an inspector width refused by a snap made while drawing", () => {
  it("names the shapes, shows a button per snap, and the first button drops the midpoint and applies the width in one undo step", async () => {
    const s = store(snapDoc());
    const before = JSON.stringify(sketch(s));
    s.setSketchDimension("f1", 1, "width", 30); // Rectangle 2
    await settle();
    // refused whole
    expect(JSON.stringify(sketch(s))).toBe(before);
    const toasts = shown();
    expect(toasts).toHaveLength(1);
    const w = toasts[0]!;
    expect(w.msg).toContain("Rectangle 2 held at the middle of Rectangle 1");
    expect(w.msg).not.toMatch(/Coincident|Midpoint|\be[12]\b|e1~0/);
    expect(w.buttons.map((b) => b.textContent)).toEqual([
      "Remove snap: Rectangle 2 held at the middle of Rectangle 1",
      "Remove snap: Rectangle 1 joined to Rectangle 2",
    ]);

    click(w.buttons[0]!);
    await settle();
    const a = ent(s, "e1"), b = ent(s, "e2");
    expect(b.width).toBeCloseTo(30, 4);
    expect(corners(b)[3]!.distanceTo(corners(a)[3]!)).toBeLessThan(1e-6);
    expect(a.width).toBeCloseTo(40, 6);
    expect(a.height).toBeCloseTo(20, 6);
    const cs = sketch(s).constraints as any[];
    expect(cs.some((c) => c.type === "midpoint")).toBe(false);
    expect(cs.filter((c) => c.type === "coincident")).toHaveLength(2);
    expect(cs.some((c) => c.type === "distance" && c.line === "e2~0" && Math.abs(c.value - 30) < 1e-9)).toBe(true);

    // ONE document undo step back to the sketch as it was
    s.undo();
    expect(JSON.stringify(sketch(s))).toBe(before);
  });

  it("an unrelated edit between the refusal and the click does not make the offer stale", async () => {
    const s = store(snapDoc());
    s.setSketchDimension("f1", 1, "width", 30);
    await settle();
    const button = shown()[0]!.buttons[0]!;
    // another feature is added, and the sketch comes back as an equal copy
    s.mutate((d: CadDocument) => {
      d.features[0] = JSON.parse(JSON.stringify(d.features[0]));
      d.features.push({ id: "f2", type: "sketch", plane: "XZ", name: "Sketch2", entities: [], constraints: [] } as unknown as Feature);
    });
    click(button);
    await settle();
    expect(ent(s, "e2").width).toBeCloseTo(30, 4);
    expect((sketch(s).constraints as any[]).some((c) => c.type === "midpoint")).toBe(false);
  });

  it("an offer clicked after the snap itself is gone changes nothing", async () => {
    const s = store(snapDoc());
    s.setSketchDimension("f1", 1, "width", 30);
    await settle();
    const button = shown()[0]!.buttons[0]!;
    // the user edits the sketch some other way first: the midpoint is gone
    s.mutate((d: CadDocument) => {
      const f = d.features[0] as Extract<Feature, { type: "sketch" }>;
      d.features[0] = { ...f, constraints: (f.constraints ?? []).filter((c) => c.type !== "midpoint") };
    });
    const now = JSON.stringify(sketch(s));
    click(button);
    await settle();
    expect(JSON.stringify(sketch(s))).toBe(now);
  });

  it("a red sketch's refusal names its shapes as the sketch does, not raw ids", async () => {
    const s = store(redDoc());
    s.setSketchDimension("f1", 1, "width", 60);
    await settle();
    const toasts = shown();
    const msg = toasts.map((w) => w.msg).join("\n");
    expect(msg).toMatch(/already/i);
    expect(msg).toContain("Rectangle 4 held at the middle of Rectangle 2");
    expect(msg).not.toMatch(/\be(0|17|73|75)\b/);
    // the sketch is the reason: no snap is singled out
    expect(toasts.every((w) => w.buttons.length === 0)).toBe(true);
  });
});

describe("a parameters-panel constraint row refused by a snap made while drawing", () => {
  const row = (s: DocumentStore) =>
    sketchDimRows(resolveRealEntities(sketch(s), {}), sketch(s).constraints ?? []).find((r) => r.ref.kind === "constraint" && r.ref.id === "c3")!;

  it("gets the same button as the badge field, and it applies the value", async () => {
    const s = store(pointDoc(true));
    const before = JSON.stringify(sketch(s));
    s.setSketchDimValue("f1", row(s), 10); // 10 from the origin cannot be on a line 20 above it
    await settle();
    expect(JSON.stringify(sketch(s))).toBe(before);
    const w = shown()[0]!;
    expect(w.msg).toContain("Point 1 joined to Rectangle 1");
    expect(w.buttons).toHaveLength(1);
    click(w.buttons[0]!);
    await settle();
    const p = ent(s, "e3"), a = ent(s, "e1");
    expect(corners(a)[0]!.distanceTo({ x: p.x, y: p.y } as never)).toBeCloseTo(10, 4);
    expect((sketch(s).constraints as any[]).some((c) => c.type === "pointOn")).toBe(false);
    expect((sketch(s).constraints as any[]).find((c) => c.id === "c3")).toMatchObject({ value: 10 });
    s.undo();
    expect(JSON.stringify(sketch(s))).toBe(before);
  });

  it("a join not made by the draw gets no button", async () => {
    const s = store(pointDoc(false));
    s.setSketchDimValue("f1", row(s), 10);
    await settle();
    const w = shown()[0]!;
    expect(w.msg).toMatch(/^I could not change this distance/);
    expect(w.msg).not.toMatch(/snap|\be[13]\b/);
    expect(w.buttons).toHaveLength(0);
    expect((sketch(s).constraints as any[]).find((c) => c.id === "c3")).toMatchObject({ value: 30 });
  });
});

// main.ts cannot run here (WebGL, a sidecar), so its one line of this is pinned
// as source: the store's warnings reach the toast that carries their buttons.
it("main.ts hands the store's warnings, buttons and all, to warningToast", () => {
  expect(mainSrc).toMatch(/store\.onWarning = warningToast;/);
});
