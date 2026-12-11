// Copy and Paste between SindriCAD windows: Ctrl+C in a sketch also puts the
// copy on the SYSTEM clipboard as text (sketchClip.ts), and Ctrl+V hands
// SketchMode.pasteClipboard whatever text the system clipboard holds.
//   - A sketch copied in ANOTHER window wins, and lands without parameter
//     bindings: a parameter belongs to the part it came from.
//   - This window's own copy, or anyone else's text, pastes this window's
//     clipboard, bindings and all, as before.
//   - Once another document is open, this window's clipboard leaves its
//     bindings behind too, and says so.
//   - A payload that says it is a sketch and cannot be read pastes nothing,
//     with a toast, and never throws.
//
// Driven through the real SketchMode (liveSketch.testkit): real solve, real
// undo history; only the system clipboard is a stub that keeps the text.
import { describe, it, expect, vi, beforeEach } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));
const { toasts } = vi.hoisted(() => ({ toasts: [] as string[] }));
vi.mock("../ui/toast", () => ({ toast: (m: string) => { toasts.push(m); return () => {}; } }));
vi.mock("../ui/prompt", () => ({ setPrompt: () => {} }));
const g = globalThis as unknown as Record<string, unknown>;
for (const k of ["HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLElement"]) g[k] ??= class {};

import { liveSketch } from "./liveSketch.testkit";
import { SketchPlane } from "./plane";
import { noteConstraintId } from "./id";
import { decodeSketchClip, noteDocumentReplaced, sketchClipOfFeature } from "./sketchClip";
import { SketchMode } from "./sketchMode";
import { t } from "../i18n";
import type { ResolvedEntity } from "./snap";
import type { CadDocument, SketchConstraint } from "../types";

type Line = Extract<ResolvedEntity, { type: "line" }>;
interface Clip {
  copySelection(): boolean;
  pasteClipboard(osText?: string | null): boolean;
  pendingBindings: Map<string, { expr: string; kind: string; name?: string }>;
}

/** the system clipboard: what writeText was last given */
let system: string | null = null;
let refuse = false;
vi.stubGlobal("navigator", {
  clipboard: {
    writeText: (text: string) => {
      if (refuse) return Promise.reject(new Error("NotAllowedError"));
      system = text;
      return Promise.resolve();
    },
  },
});

const ENTS = (): ResolvedEntity[] => [
  { type: "line", id: "a", x1: 0, y1: 0, x2: 20, y2: 0 },
  { type: "line", id: "b", x1: 20, y1: 0, x2: 20, y2: 10 },
  { type: "line", id: "far", x1: 0, y1: 50, x2: 10, y2: 50 },
];
const CONS = (): SketchConstraint[] => [
  { type: "horizontal", line: "a" },
  { type: "coincident", e1: "a", p1: 1, e2: "b", p2: 0 },
  { type: "perpendicular", l1: "a", l2: "b" },
  { type: "distance", id: "c1", line: "a", value: 20 },
  { type: "distance", id: "c2", line: "b", value: 10 },
  { type: "parallel", l1: "a", l2: "far" },
];

async function open(ents = ENTS(), cons = CONS(), plane?: SketchPlane) {
  for (const c of cons) if ("id" in c && c.id) noteConstraintId(c.id);
  const live = liveSketch(ents, cons);
  if (plane) Object.assign(live.s, { plane });
  live.s.requestSolve();
  await live.settle();
  return { live, s: live.s as unknown as Clip & typeof live.s };
}
const userLines = (live: Awaited<ReturnType<typeof open>>["live"]) =>
  live.s.entities.filter((e): e is Line => e.type === "line" && !e.id.startsWith("__"));
/** the text as another window would have written it: its own nonce */
const fromAnotherWindow = (text: string) => text.replace(/"nonce":"[^"]+"/, '"nonce":"otherwin-1"');

/** Copy the L (a, b) with `width` driving a's length; the system clipboard's text. */
async function copyTheL() {
  const first = await open();
  first.live.s.selected.add("a");
  first.live.s.selected.add("b");
  first.s.pendingBindings.set("c:c1", { expr: "40", kind: "length", name: "width" });
  system = null;
  expect(first.s.copySelection()).toBe(true);
  await Promise.resolve();
  expect(system, "Ctrl+C put nothing on the system clipboard").not.toBeNull();
  return system!;
}

beforeEach(() => {
  toasts.length = 0;
  system = null;
  refuse = false;
});

describe("Copy and Paste between SindriCAD windows", () => {
  it("Ctrl+C writes the copy to the system clipboard: the geometry and its constraints, never the parameters", async () => {
    const text = await copyTheL();
    const r = decodeSketchClip(text);
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.clip.entities.map((e) => e.id)).toEqual(["a", "b"]);
    expect(r.clip.constraints.map((c) => c.type)).toEqual(["horizontal", "coincident", "perpendicular", "distance", "distance"]);
    expect(text).not.toContain("width");
    expect(text).not.toContain("far");
  });

  it("another window's copy wins over this window's clipboard and lands without its bindings", async () => {
    const text = fromAnotherWindow(await copyTheL());
    // this window's own clipboard holds something else: the far line
    const second = await open(ENTS(), CONS(), new SketchPlane("XZ"));
    second.live.s.selected.add("far");
    second.s.copySelection();
    second.live.s.selected.clear();
    second.s.pendingBindings.set("c:c99", { expr: "40", kind: "length", name: "width" }); // `width` exists here too
    const bindingsBefore = new Map(second.s.pendingBindings);
    const n = second.live.s.entities.length, k = second.live.s.constraints.length;
    second.live.move(100, 40);
    expect(second.s.pasteClipboard(text)).toBe(true);
    await second.live.settle();
    const pasted = second.live.s.entities.slice(n) as Line[];
    // the L, its middle (10, 5) under the pointer, not the far line
    expect(pasted.map((l) => [l.x1, l.y1, l.x2, l.y2])).toEqual([[90, 35, 110, 35], [110, 35, 110, 45]]);
    expect(second.live.s.constraints.slice(k).map((c) => c.type)).toEqual(["horizontal", "coincident", "perpendicular", "distance", "distance"]);
    // the pasted length is a plain 20, not tied to this part's `width`
    expect(second.s.pendingBindings).toEqual(bindingsBefore);
    const dist = second.live.s.constraints.slice(k).find((c) => c.type === "distance" && c.line === pasted[0]!.id) as { value: number };
    expect(dist.value).toBe(20);
    expect(Math.hypot(pasted[0]!.x2 - pasted[0]!.x1, pasted[0]!.y2 - pasted[0]!.y1)).toBeCloseTo(20, 6);
  });

  it("this window's own copy on the system clipboard pastes this window's clipboard, bindings and all", async () => {
    const text = await copyTheL();
    const second = await open([], [], new SketchPlane("XZ"));
    second.s.pendingBindings.set("c:c99", { expr: "40", kind: "length", name: "width" });
    second.live.move(30, 30);
    expect(second.s.pasteClipboard(text)).toBe(true);
    await second.live.settle();
    const [a2] = userLines(second.live);
    const dist = second.live.s.constraints.find((c) => c.type === "distance" && c.line === a2!.id) as { id: string };
    expect(second.s.pendingBindings.get(`c:${dist.id}`)?.expr, "the pasted length follows `width`").toBe("width");
  });

  it("anyone else's text on the system clipboard leaves the paste to this window's clipboard", async () => {
    await copyTheL();
    const second = await open([], []);
    second.live.move(10, 5);
    expect(second.s.pasteClipboard("just some text from a browser")).toBe(true);
    await second.live.settle();
    expect(userLines(second.live).map((l) => [l.x1, l.y1, l.x2, l.y2])).toEqual([[0, 0, 20, 0], [20, 0, 20, 10]]);
  });

  it("in another document, this window's clipboard leaves its bindings behind and says so", async () => {
    await copyTheL();
    noteDocumentReplaced(); // File > Open
    const second = await open([], []);
    second.s.pendingBindings.set("c:c99", { expr: "40", kind: "length", name: "width" });
    const before = new Map(second.s.pendingBindings);
    toasts.length = 0;
    expect(second.s.pasteClipboard(null)).toBe(true);
    await second.live.settle();
    expect(userLines(second.live)).toHaveLength(2);
    expect(second.s.pendingBindings).toEqual(before);
    expect(toasts).toContain(t("sketch.clipboard.pastedWithoutParams"));
  });

  it("a sketch payload it cannot read pastes nothing, says so, and does not throw", async () => {
    await copyTheL();
    const second = await open();
    const before = structuredClone(second.live.s.entities);
    toasts.length = 0;
    const broken = '{"sindricad":"sketch-clip","v":1,"nonce":"otherwin-1","entities":[{"type":"line","id":"q","x1":"boom","y1":0,"x2":1,"y2":1}]}';
    let ok = true;
    expect(() => { ok = second.s.pasteClipboard(broken); }).not.toThrow();
    expect(ok).toBe(false);
    expect(second.live.s.entities).toEqual(before);
    expect(toasts).toEqual([t("sketch.clipboard.unreadable")]);
    toasts.length = 0;
    second.s.pasteClipboard(broken.replace('"v":1', '"v":7'));
    expect(toasts).toEqual([t("sketch.clipboard.newer")]);
  });

  it("when the system clipboard refuses, Copy still works in this window", async () => {
    refuse = true;
    const first = await open();
    first.live.s.selected.add("a");
    expect(first.s.copySelection()).toBe(true);
    await Promise.resolve();
    const second = await open([], []);
    expect(second.s.pasteClipboard(null)).toBe(true);
    await second.live.settle();
    expect(userLines(second.live)).toHaveLength(1);
  });

  it("when the system clipboard refuses a copy, an older sketch still on it does not win here, and the copy says so", async () => {
    const older = fromAnotherWindow(await copyTheL()); // the L, from another window, on the system clipboard
    refuse = true;
    const first = await open();
    first.live.s.selected.add("far");
    toasts.length = 0;
    expect(first.s.copySelection()).toBe(true);
    await new Promise((r) => setTimeout(r, 0)); // the refusal settles
    expect(toasts).toContain(t("sketch.clipboard.copiedHere"));
    const second = await open([], []);
    second.live.move(5, 50);
    expect(second.s.pasteClipboard(older)).toBe(true);
    await second.live.settle();
    // the far line just copied here, not the older L
    expect(userLines(second.live).map((l) => [l.x1, l.y1, l.x2, l.y2])).toEqual([[0, 50, 10, 50]]);
    // a copy the system clipboard does take puts the other window's copy back in charge
    refuse = false;
    second.live.s.selected.clear();
    second.live.s.selected.add(userLines(second.live)[0]!.id);
    expect(second.s.copySelection()).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    const third = await open([], []);
    third.live.move(10, 5);
    expect(third.s.pasteClipboard(older)).toBe(true);
    await third.live.settle();
    expect(userLines(third.live)).toHaveLength(2);
  });
});

describe("right-click a sketch > Copy sketch", () => {
  const doc = {
    parameters: {},
    features: [{
      id: "s1", type: "sketch", plane: "XY",
      entities: [
        { type: "line", id: "a", x1: 0, y1: 0, x2: 20, y2: 0 },
        { type: "line", id: "b", x1: 20, y1: 0, x2: 20, y2: 10 },
      ],
      constraints: [{ type: "coincident", e1: "a", p1: 1, e2: "b", p2: 0 }, { type: "perpendicular", l1: "a", l2: "b" }],
    }],
  } as unknown as CadDocument;

  it("puts the whole sketch on both clipboards: this window pastes it, and so does another", async () => {
    const content = sketchClipOfFeature(doc, "s1")!;
    expect(await SketchMode.copyToClipboard(content)).toBe(true);
    const text = system!;
    // this window, with nothing selected in it
    const here = await open([], []);
    here.live.move(10, 5);
    expect(here.s.pasteClipboard(text)).toBe(true);
    await here.live.settle();
    expect(userLines(here.live).map((l) => [l.x1, l.y1, l.x2, l.y2])).toEqual([[0, 0, 20, 0], [20, 0, 20, 10]]);
    // another window, through the text alone
    const there = await open([], []);
    there.live.move(10, 5);
    expect(there.s.pasteClipboard(fromAnotherWindow(text))).toBe(true);
    await there.live.settle();
    expect(userLines(there.live)).toHaveLength(2);
    expect(there.live.s.constraints.map((c) => c.type)).toEqual(expect.arrayContaining(["coincident", "perpendicular"]));
  });

  it("says when only this window got it", async () => {
    refuse = true;
    expect(await SketchMode.copyToClipboard(sketchClipOfFeature(doc, "s1")!)).toBe(false);
    const here = await open([], []);
    expect(here.s.pasteClipboard(null)).toBe(true);
  });
});
