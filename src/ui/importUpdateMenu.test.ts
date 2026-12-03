// An import's Timeline chip carries "Update Import from Source…", wired to
// THAT import (src/io/importUpdate.ts via main.ts's `updateImport`); no other
// feature's chip does. Same harness as sketchRowMenus.test.ts: the real
// Timeline and createContextMenus against the element stub, the menu engine
// stubbed to record what it was opened with.
import { describe, it, expect, vi } from "vitest";
import { FakeEl, installFakeDocument, byClass } from "./fakeDom.testkit";
import type { CtxItem } from "./menu";
import type { DocumentStore } from "../document/store";
import type { CadDocument, RebuildResult } from "../types";

installFakeDocument();
const opened: CtxItem[][] = [];
vi.mock("./menu", () => ({ contextMenu: (_x: number, _y: number, items: CtxItem[]) => { opened.push(items); } }));
const { Timeline } = await import("./timeline");
const { createContextMenus } = await import("./contextMenus");
const { t } = await import("../i18n");

const FEATURES = [
  { id: "f1", type: "import", format: "stl", name: "case", geom: "g" },
  { id: "s1", type: "sketch", plane: "XY", entities: [] },
];

function setup(withUpdate: boolean) {
  const chosen: string[] = [];
  const store = {
    document: { features: FEATURES, parameters: {}, paramDefs: {} } as unknown as CadDocument,
    buildState: { building: false, result: { diagnostics: [], featureErrors: [], mesh: { positions: [] } } as unknown as RebuildResult },
    busyState: { active: false, label: "", pct: null },
    rollbackIndex: FEATURES.length,
    isSuppressed: () => false,
    colorPalette: [],
    bodyColorSlot: () => undefined,
    featureProvenance: () => undefined,
    onDocChange: () => () => {},
    onBuild: () => () => {},
    onBusy: () => () => {},
  } as unknown as DocumentStore;
  const menus = createContextMenus({
    store,
    toolBusy: () => false,
    setStatus: () => {},
    copySketchToPlane: () => {},
    moveSketchPlane: () => {},
    ...(withUpdate ? { updateImport: (id: string) => chosen.push(id) } : {}),
  } as never);
  const root = new FakeEl("div");
  const timeline = new Timeline(root as unknown as HTMLElement, store);
  timeline.featureMenu = (id) => menus.featureActions(id);
  timeline.select(null);
  return { root, chosen };
}

const rightClick = (el: FakeEl): CtxItem[] => {
  el.dispatch("contextmenu", { preventDefault() {}, clientX: 0, clientY: 0 });
  return opened.at(-1)!;
};
const UPDATE = t("file.importUpdate.menu");

describe("an import's right-click menu", () => {
  it("offers Update Import from Source on the import's chip, for that import, and not on a sketch's", () => {
    const { root, chosen } = setup(true);
    const [importChip, sketchChip] = byClass(root, "timeline-node");
    const items = rightClick(importChip!);
    const item = items.find((i) => i.label === UPDATE);
    expect(item, "no Update item on the import's chip").toBeTruthy();
    item!.onClick!();
    expect(chosen).toEqual(["f1"]);
    expect(rightClick(sketchChip!).map((i) => i.label)).not.toContain(UPDATE);
  });

  it("shows no item where nothing can run it", () => {
    const { root } = setup(false);
    const [importChip] = byClass(root, "timeline-node");
    expect(rightClick(importChip!).map((i) => i.label)).not.toContain(UPDATE);
  });
});
