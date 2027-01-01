// Pattern on Path, driven the way the user drives it: select the circle with
// a real click, choose the tool through the real setTool (what the ribbon
// calls), click the path on the canvas, type in the real ToolPanel (on the
// element stub), press Enter. What is checked is what the user would see: the
// pattern in the sketch and where its copies are.
import { describe, it, expect, vi } from "vitest";
import { FakeEl, installFakeDocument } from "../ui/fakeDom.testkit";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));
const toasts: string[] = [];
vi.mock("../ui/toast", () => ({ toast: (m: string) => { toasts.push(m); return () => {}; } }));
vi.mock("../ui/prompt", () => ({ setPrompt: () => {} }));

installFakeDocument();
// isEditableTarget asks instanceof of these; no element here is one
const g = globalThis as unknown as Record<string, unknown>;
for (const k of ["HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLElement"]) g[k] ??= class {};
g["window"] ??= { addEventListener() {}, removeEventListener() {} }; // leaving a sketch unhooks its keys
const { liveSketch } = await import("./liveSketch.testkit");
const { PathPatternFlow } = await import("./pathPatternFlow");
import type { ResolvedEntity } from "./snap";
import type { SketchPattern } from "../types";
import type { SketchTool } from "./sketchMode";

type Circle = Extract<ResolvedEntity, { type: "circle" }>;

interface Live {
  selected: Set<string>;
  patterns: SketchPattern[];
  tool: SketchTool;
  setTool(t: SketchTool): void;
  onKey(e: KeyboardEvent): void;
  derivedEntities(): ResolvedEntity[];
  pathPatternHost(): ConstructorParameters<typeof PathPatternFlow>[0];
  pathFlow: InstanceType<typeof PathPatternFlow>;
  drawPathPreview(id: string | null): void;
  editPattern(id: string): void;
  entities: ResolvedEntity[];
}

function row(id: string): FakeEl {
  const body = (globalThis.document as unknown as { body: FakeEl }).body;
  const find = (el: FakeEl): FakeEl | null => {
    if (el.getAttribute("data-row") === id) return el;
    for (const c of el.children) { const hit = find(c); if (hit) return hit; }
    return null;
  };
  const hit = find(body);
  if (!hit) throw new Error(`no panel row ${id}`);
  return hit;
}
const typeInto = (id: string, text: string) => {
  const input = row(id).children[1]!;
  input.value = text;
  input.dispatch("input");
};
const chip = (id: string, value: string) => {
  const find = (el: FakeEl): FakeEl | null => {
    if (el.getAttribute("data-value") === value) return el;
    for (const c of el.children) { const hit = find(c); if (hit) return hit; }
    return null;
  };
  find(row(id))!.dispatch("click");
};
const key = (k: string) => ({ key: k, target: null, preventDefault() {}, stopPropagation() {} }) as unknown as KeyboardEvent;

function setup() {
  (globalThis.document as unknown as { body: FakeEl }).body.children.length = 0; // one panel at a time
  // an L of two lines, and a circle at its start to copy along it
  const live = liveSketch([
    { type: "line", id: "L", x1: 0, y1: 0, x2: 100, y2: 0 },
    { type: "line", id: "M", x1: 100, y1: 0, x2: 100, y2: 50 },
    { type: "circle", id: "C", x: 0, y: 0, radius: 2 },
  ]);
  const s = live.s as unknown as Live;
  s.drawPathPreview = () => {};
  s.pathFlow = new PathPatternFlow(s.pathPatternHost());
  return { live, s };
}
const copiesOf = (s: Live) => s.derivedEntities().filter((e) => e.id.includes("#")) as Circle[];

describe("Pattern on Path, through the sketch", () => {
  it("select the circle, choose the tool, click the path, Enter: copies spread over the whole chain", () => {
    const { live, s } = setup();
    live.click(0, 2); // on the circle, 2 mm above the line
    expect([...s.selected]).toEqual(["C"]);
    s.setTool("patternPath");
    expect([...s.selected]).toEqual(["C"]); // the selection is what gets copied
    live.click(50, 0); // on the line: takes it and the line joined to it
    const pending = s.pathFlow.pending!;
    expect(pending.sources).toEqual(["C"]);
    expect(pending.path).toEqual(["L", "M"]);
    s.onKey(key("Enter"));
    expect(s.pathFlow.active).toBe(false);
    expect(s.tool).toBe("select");
    expect(s.patterns).toHaveLength(1);
    const pat = s.patterns[0]!;
    expect(pat).toMatchObject({ type: "patternPath", sources: ["C"], path: ["L", "M"], count: 6 });
    // 150 mm of path, 6 counting the source: every 30 mm, round the corner
    const want = [[30, 0], [60, 0], [90, 0], [100, 20], [100, 50]];
    const got = s.derivedEntities().filter((e) => e.id.startsWith(`${pat.id}#`)) as Circle[];
    expect(got).toHaveLength(5);
    got.forEach((c, i) => {
      expect(c.x).toBeCloseTo(want[i]![0]!, 9);
      expect(c.y).toBeCloseTo(want[i]![1]!, 9);
    });
  });

  it("the panel's count re-spreads the live preview; spacing mode and Esc", () => {
    const { live, s } = setup();
    live.click(0, 2);
    s.setTool("patternPath");
    live.click(50, 0);
    typeInto("count", "4"); // every 50 mm
    expect(copiesOf(s).map((c) => [c.x, c.y])).toEqual([[50, 0], [100, 0], [100, 50]]);
    chip("mode", "spacing");
    typeInto("spacing", "40");
    typeInto("count", "10");
    // 40, 80, 120 (20 up the side); 160 is past the end
    const pts = copiesOf(s).map((c) => [Math.round(c.x * 1e6) / 1e6, Math.round(c.y * 1e6) / 1e6]);
    expect(pts).toEqual([[40, 0], [80, 0], [100, 20]]);
    s.onKey(key("Escape")); // a NEW pattern is dropped
    expect(s.patterns).toEqual([]);
    expect(copiesOf(s)).toEqual([]);
  });

  it("Shift-click takes a curve out of the path, and a source cannot be the path", () => {
    const { live, s } = setup();
    live.click(0, 2);
    s.setTool("patternPath");
    live.click(50, 0);
    live.click(100, 25, true); // shift: M out
    expect(s.pathFlow.pending!.path).toEqual(["L"]);
    live.click(0, 2); // the circle
    expect(toasts.at(-1)).toMatch(/one of the objects/);
    expect(s.pathFlow.pending!.path).toEqual(["L"]);
  });

  it("double-click a copy re-opens it; the count changed there re-spreads the copies, Esc puts it back", () => {
    const { live, s } = setup();
    live.click(0, 2);
    s.setTool("patternPath");
    live.click(50, 0);
    s.onKey(key("Enter"));
    const id = s.patterns[0]!.id;
    // a real double-click on the copy at (30, 0), on its rim off the line
    const down = (s as unknown as { onPointerDown(e: PointerEvent): void }).onPointerDown.bind(s);
    const ev = { button: 0, clientX: 300, clientY: 20, pointerId: 1, shiftKey: false, ctrlKey: false, metaKey: false,
      timeStamp: 1000, preventDefault() {}, stopPropagation() {} } as unknown as PointerEvent;
    down(ev);
    live.release();
    down({ ...ev, timeStamp: 1100 } as unknown as PointerEvent);
    live.release();
    expect(s.tool).toBe("patternPath");
    expect(s.pathFlow.pending?.id).toBe(id);
    expect(copiesOf(s)).toHaveLength(5); // the one being edited is drawn once, not beside itself
    typeInto("count", "3");
    s.onKey(key("Enter"));
    const xs = () => s.derivedEntities().filter((e) => e.id.startsWith(`${id}#`)).map((e) => [(e as Circle).x, (e as Circle).y]);
    expect(xs()).toEqual([[75, 0], [100, 50]]); // 150 mm of path, 3 counting the source
    s.editPattern(id);
    typeInto("count", "11");
    s.onKey(key("Escape"));
    expect(s.patterns).toHaveLength(1);
    expect(xs()).toEqual([[75, 0], [100, 50]]); // as it was
  });

  it("placing one, editing one and deleting one are each one undo step; undo closes an open panel first", () => {
    const { live, s } = setup();
    const u = s as unknown as { undoEdit(): boolean; redoEdit(): boolean };
    const counts = () => s.patterns.map((p) => (p as { count: number }).count);
    live.click(0, 2);
    s.setTool("patternPath");
    live.click(50, 0);
    s.onKey(key("Enter"));
    const id = s.patterns[0]!.id;
    s.editPattern(id);
    typeInto("count", "3");
    s.onKey(key("Enter"));
    expect(counts()).toEqual([3]);
    s.editPattern(id);
    s.onKey(key("Delete"));
    expect(counts()).toEqual([]);
    u.undoEdit();
    expect(counts()).toEqual([3]);
    u.undoEdit();
    expect(counts()).toEqual([6]);
    s.editPattern(id);
    typeInto("count", "9");
    u.undoEdit(); // with the panel open: back to the pattern as it was, once
    expect(s.pathFlow.active).toBe(false);
    expect(counts()).toEqual([6]);
    u.undoEdit();
    expect(counts()).toEqual([]);
    expect(copiesOf(s)).toEqual([]);
    u.redoEdit();
    expect(counts()).toEqual([6]);
  });

  it("OK waits for a count or a spacing it cannot use, instead of taking the last good one", () => {
    const { live, s } = setup();
    live.click(0, 2);
    s.setTool("patternPath");
    live.click(50, 0);
    for (const bad of ["abc", "0", ""]) {
      typeInto("count", bad);
      s.onKey(key("Enter"));
      expect(s.pathFlow.active, bad).toBe(true);
      expect(s.patterns).toEqual([]);
    }
    typeInto("count", "4");
    chip("mode", "spacing");
    typeInto("spacing", "-5");
    s.onKey(key("Enter"));
    expect(s.pathFlow.active).toBe(true);
    chip("mode", "fit"); // the spacing no longer counts
    s.onKey(key("Enter"));
    expect(s.patterns).toHaveLength(1);
  });

  it("another tool chosen with the panel open keeps the pattern, as an undo step", () => {
    const { live, s } = setup();
    live.click(0, 2);
    s.setTool("patternPath");
    live.click(50, 0);
    s.setTool("line");
    expect(s.patterns).toHaveLength(1);
    (s as unknown as { undoEdit(): boolean }).undoEdit();
    expect(s.patterns).toEqual([]);
  });

  it("leaving by Cancel Sketch takes the open panel with it, and keeps nothing", () => {
    const { live, s } = setup();
    live.click(0, 2);
    s.setTool("patternPath");
    live.click(50, 0);
    expect(() => row("count")).not.toThrow(); // on screen
    // the rest of what cleanup() puts away is drawn, and not under test
    const inert: unknown = new Proxy(() => inert, { get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : inert), set: () => true });
    Object.assign(s, { viewport: inert, overlay: inert, glyphs: inert, dims: inert, constraintTools: inert, store: null, removeGrid: () => {} });
    (s as unknown as { cancel(): void }).cancel();
    expect((s as unknown as { active: boolean }).active).toBe(false);
    expect(s.pathFlow.active).toBe(false);
    expect(() => row("count")).toThrow(/no panel row/);
    expect(s.patterns).toEqual([]);
  });

  it("deleting the path's curves drops the pattern; the copies follow a path that moves", () => {
    const { live, s } = setup();
    live.click(0, 2);
    s.setTool("patternPath");
    live.click(50, 0);
    s.onKey(key("Enter"));
    // the side of the L gets longer: the last copy goes with its end
    s.entities = s.entities.map((e) => (e.id === "M" ? { ...e, y2: 200 } as ResolvedEntity : e));
    const last = copiesOf(s).at(-1)!;
    expect([last.x, last.y]).toEqual([100, 200]);
    s.entities = s.entities.filter((e) => e.id !== "L" && e.id !== "M");
    (s as unknown as { prunePatterns(): void }).prunePatterns();
    expect(s.patterns).toEqual([]);
  });
});
