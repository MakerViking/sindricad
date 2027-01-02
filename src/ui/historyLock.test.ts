// While a tool or a sketch is open, the history it will write back into must
// not change under it: deleting the sketch being edited from its Timeline chip
// or Browser row made Finish drop the whole edit without a word.
// The real Timeline and BrowserTree, clicked the way a user clicks them.
import { describe, expect, it, vi } from "vitest";
import mainSrc from "../main.ts?raw";
import { FakeEl, byClass, installFakeDocument } from "./fakeDom.testkit";
import type { CtxItem } from "./menu";

const opened: CtxItem[][] = [];
vi.mock("./menu", () => ({ contextMenu: (_x: number, _y: number, items: CtxItem[]) => void opened.push(items) }));

installFakeDocument();
const winFns: Record<string, (e: unknown) => void> = {};
(globalThis as unknown as { window: unknown }).window = {
  addEventListener: (type: string, fn: (e: unknown) => void) => { winFns[type] = fn; },
  removeEventListener: (type: string) => { delete winFns[type]; },
};

const { Timeline } = await import("./timeline");
const { BrowserTree } = await import("./browserTree");
const { t } = await import("../i18n");
import type { DocumentStore } from "../document/store";

const FEATURES = [
  { id: "s1", type: "sketch", plane: "XY", entities: [] },
  { id: "p1", type: "datumPlane", plane: "XY", offset: 5 },
  { id: "x1", type: "extrude", sketch: "s1", distance: 5, operation: "new" },
];

function setup(locked: boolean) {
  const did: string[] = [];
  const said: string[] = [];
  const store = {
    document: { features: FEATURES, parameters: {}, paramDefs: {} },
    buildState: { building: false, result: { diagnostics: [], featureErrors: [], bodies: [{ id: "b1", name: "Box" }], mesh: { positions: [0] } } },
    busyState: { active: false, label: "", pct: null },
    rollbackIndex: 1,
    isSuppressed: () => false,
    featureProvenance: () => undefined,
    colorPalette: [],
    bodyName: () => undefined,
    bodyColorSlot: () => undefined,
    onDocChange: () => () => {},
    onBuild: () => () => {},
    onBusy: () => () => {},
    setRollback: (i: number) => did.push(`roll ${i}`),
    toggleSuppress: (id: string) => did.push(`suppress ${id}`),
    removeFeature: (id: string) => did.push(`remove ${id}`),
    moveFeature: (id: string, i: number) => did.push(`move ${id} ${i}`),
  } as unknown as DocumentStore;
  const wire = (x: { lockReason: () => string | null; onLocked: ((why: string) => void) | null }) => {
    x.lockReason = () => (locked ? "busy" : null);
    x.onLocked = (why) => said.push(why);
  };
  return { store, wire, did, said };
}

const menuOf = (el: FakeEl): CtxItem[] => {
  el.dispatch("contextmenu", { preventDefault() {}, clientX: 0, clientY: 0 });
  return opened.at(-1)!;
};
const run = (items: CtxItem[], label: string) => {
  const it = items.find((i) => i.label === label);
  expect(it, `no "${label}" in the menu`).toBeTruthy();
  it!.onClick!();
};

function useTimeline(locked: boolean) {
  const h = setup(locked);
  const root = new FakeEl("div");
  const tl = new Timeline(root as unknown as HTMLElement, h.store);
  h.wire(tl);
  tl.select(null);
  const chips = byClass(root, "timeline-node");
  expect(chips).toHaveLength(3);
  for (const b of byClass(root, "tl-btn")) b.dispatch("click");
  const menu = menuOf(chips[0]!);
  for (const k of ["timeline.suppress", "timeline.rollToHere", "timeline.rollPastHere", "common.delete"]) run(menu, t(k));
  let dragPrevented = false;
  chips[2]!.dispatch("dragstart", { dataTransfer: {}, preventDefault() { dragPrevented = true; } });
  chips[0]!.dispatch("drop", { preventDefault() {} });
  (chips[0] as unknown as { getBoundingClientRect: unknown }).getBoundingClientRect = () => ({ left: 0, width: 10 });
  (byClass(root, "timeline-track")[0] as unknown as { querySelectorAll: unknown }).querySelectorAll = () => [chips[0]];
  const marker = byClass(root, "timeline-marker")[0]!;
  (marker.style as unknown as { setProperty: unknown }).setProperty = () => {};
  marker.dispatch("pointerdown", { preventDefault() {}, stopPropagation() {} });
  winFns.pointerup?.({ clientX: 50 });
  return { ...h, dragPrevented };
}

describe("the Timeline", () => {
  it("changes nothing while locked, and says why each time", () => {
    const { did, said, dragPrevented } = useTimeline(true);
    expect(did).toEqual([]);
    expect(dragPrevented).toBe(true);
    // 4 transport buttons, 4 menu items, the chip drag and the marker drag
    expect(said).toEqual(Array(10).fill("busy"));
  });

  it("does all of it otherwise", () => {
    const { did, said } = useTimeline(false);
    expect(did).toEqual([
      "roll 0", "roll 0", "roll 2", "roll 3",
      "suppress s1", "roll 0", "roll 1", "remove s1", "move x1 0", "roll 1",
    ]);
    expect(said).toEqual([]);
  });
});

describe("the Browser", () => {
  for (const locked of [true, false]) {
    it(`${locked ? "refuses" : "allows"} Delete on a plane, a body and a sketch${locked ? " while locked" : ""}`, () => {
      const { store, wire, did, said } = setup(locked);
      const root = new FakeEl("div");
      const tree = new BrowserTree(root as unknown as HTMLElement, store);
      wire(tree);
      (tree as unknown as { renderPalette: () => void }).renderPalette = () => {}; // palette rows are not under test
      tree.onDeletePlane = tree.onDeleteBody = tree.onDeleteSketch = (id) => did.push(id);
      tree.select(null);
      const rows = byClass(root, "feature-row tree-child");
      expect(rows, "three Origin planes, a plane, a body, a sketch").toHaveLength(6);
      for (const r of rows.slice(3)) run(menuOf(r), t("common.delete"));
      expect(did).toEqual(locked ? [] : ["p1", "b1", "s1"]);
      expect(said).toEqual(locked ? ["busy", "busy", "busy"] : []);
    });
  }
});

describe("main.ts turns the lock on", () => {
  it("for the Timeline, the Browser and the Edit menu, in a tool and in a sketch", () => {
    expect(mainSrc).toContain("timeline.lockReason = tree.lockReason = historyLock;");
    expect(mainSrc).toContain("timeline.onLocked = tree.onLocked =");
    const at = mainSrc.indexOf("function historyLock()");
    const body = mainSrc.slice(at, mainSrc.indexOf("\n}\n", at));
    expect(body).toContain("sketch.active");
    expect(body).toContain("featureToolActive()");
    const menu = mainSrc.slice(mainSrc.indexOf('label: t("menu.edit.title")'), mainSrc.indexOf('label: t("menu.view.title")'));
    expect(menu.match(/refuseHistoryChange\(\)/g)).toHaveLength(2);
  });

  it("starts no sketch from an origin row while any tool runs, and says so", () => {
    const at = mainSrc.indexOf("tree.onSketchOnPlane = ");
    const body = mainSrc.slice(at, mainSrc.indexOf("\n};", at));
    expect(body).toContain('if (toolBusy()) { setStatus(TOOL_BUSY_MESSAGE, ""); return; }');
    expect(body.indexOf("cancelPlanePick()")).toBeLessThan(body.indexOf("if (toolBusy())"));
  });
});
