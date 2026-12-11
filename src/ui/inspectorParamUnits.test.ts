// A parameter's row in the inspector is typed and shown as the kind of
// parameter it is. Audit 2026-12-11 (P4): every row was a LENGTH, so with the
// display unit in inches a 30 typed into an angle parameter stored 762 and a 6
// typed into a count stored 152.4, and text it could not read was dropped
// without a word.
//
// Runs the REAL store, so what is asserted is the parameter the document ends
// up holding, after the store's own parameter commit has landed.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { FakeEl, installFakeDocument } from "./fakeDom.testkit";
import { Inspector } from "./inspector";
import { DocumentStore } from "../document/store";
import { setUnit, fmtFieldValue } from "./units";
import type { GeometryBackend } from "../geometry/client";
import type { CadDocument, Feature, RebuildReply } from "../types";

installFakeDocument();

function stubBackend(): GeometryBackend {
  return {
    async rebuild(): Promise<RebuildReply> {
      return { ok: false, error: { message: "stub" } };
    },
    async init() {},
    onStatus() {
      return () => {};
    },
    connected: true,
  } as unknown as GeometryBackend;
}

/** label -> input of every rendered parameter/feature row */
function rows(root: FakeEl): Map<string, FakeEl> {
  const out = new Map<string, FakeEl>();
  const walk = (el: FakeEl) => {
    if (el.className.split(" ").includes("param-row")) {
      const label = el.children.find((c) => c.tagName === "label");
      const input = el.children.find((c) => c.tagName === "input");
      if (label && input) out.set(label.textContent, input);
    }
    for (const c of el.children) walk(c);
  };
  walk(root);
  return out;
}

function rowEl(root: FakeEl, label: string): FakeEl | undefined {
  let hit: FakeEl | undefined;
  const walk = (el: FakeEl) => {
    if (el.className.split(" ").includes("param-row") && el.children.some((c) => c.tagName === "label" && c.textContent === label)) hit ??= el;
    for (const c of el.children) walk(c);
  };
  walk(root);
  return hit;
}

async function mount(features: Feature[] = []) {
  const store = new DocumentStore(stubBackend(), { parameters: {}, features } as unknown as CadDocument);
  expect(store.addParam("tilt", "30", "deg")).toBeNull();
  expect(store.addParam("holes", "4", "count")).toBeNull();
  expect(store.addParam("wall", "2", "mm")).toBeNull();
  await vi.runAllTimersAsync();
  const root = new FakeEl("div");
  const inspector = new Inspector(root as unknown as HTMLElement, store);
  inspector.select(null);
  return { root, inspector, store };
}

async function typeInto(input: FakeEl, text: string) {
  input.value = text;
  input.dispatch("input");
  input.dispatch("change");
  await vi.runAllTimersAsync();
}

beforeEach(() => {
  vi.useFakeTimers();
  setUnit("in");
});
afterEach(() => {
  setUnit("mm");
  vi.useRealTimers();
});

describe("inspector parameter rows in inches", () => {
  it("an angle parameter shows and stores degrees: 30 stays 30, not 762", async () => {
    const { root, store } = await mount();
    const tilt = rows(root).get("tilt°")!;
    expect(tilt, "the angle row is not labelled as degrees").toBeDefined();
    expect(tilt.value, "an angle shown as inches").toBe("30");
    await typeInto(rows(root).get("tilt°")!, "45");
    expect(store.document.parameters.tilt).toBe(45);
    await typeInto(rows(root).get("tilt°")!, "30");
    expect(store.document.parameters.tilt, "30 typed in inches stored as 30 x 25.4").toBe(30);
  });

  it("a count parameter shows and stores the count: 6 stays 6, not 152.4", async () => {
    const { root, store } = await mount();
    const holes = rows(root).get("holes")!;
    expect(holes.value).toBe("4");
    await typeInto(holes, "6");
    expect(store.document.parameters.holes).toBe(6);
  });

  it("a length parameter still reads in the display unit, a fraction too", async () => {
    const { root, store } = await mount();
    expect(rows(root).get("wall in")!.value).toBe("0.0787");
    await typeInto(rows(root).get("wall in")!, "0.5");
    expect(store.document.parameters.wall).toBeCloseTo(12.7, 9);
    await typeInto(rows(root).get("wall in")!, "1/16");
    expect(store.document.parameters.wall).toBeCloseTo(1.5875, 9);
  });

  it("each row says its own unit, and the section title claims none for all of them", async () => {
    // The title read "Parameters (in)" over a degree row and a count row.
    const { root } = await mount();
    expect([...rows(root).keys()].slice(0, 3)).toEqual(["tilt°", "holes", "wall in"]);
    const title = root.children.find((c) => c.className === "panel-title")!;
    expect(title.textContent).toBe("Parameters");
  });

  it("text the engine refuses turns the row red and says why, and stores nothing", async () => {
    const { root, store } = await mount();
    const holes = rows(root).get("holes")!;
    await typeInto(holes, "nosuch*2");
    expect(holes.classList.contains("input-error"), "the typo was dropped without a word").toBe(true);
    expect(holes.title).not.toBe("");
    expect(store.document.parameters.holes).toBe(4);
    // a unit on a count is refused here as it is over the agent's param.set
    const again = rows(root).get("holes")!;
    await typeInto(again, "5 mm");
    expect(again.classList.contains("input-error")).toBe(true);
    expect(store.document.parameters.holes).toBe(4);
  });

  it("a bound field's fx tooltip gives the value in the display unit", async () => {
    const box = { id: "b1", type: "box", length: 10, width: 10, height: 10 } as unknown as Feature;
    const { root, inspector, store } = await mount([box]);
    inspector.select("b1");
    await typeInto(rows(root).get("Length in")!, "wall*2");
    expect(store.document.features[0]).toMatchObject({ length: 4 });
    const el = rowEl(root, "Length in")!;
    const name = store.boundExpr({ kind: "feature", feature: "b1", field: "length" })!.name;
    expect(el.title, "the tooltip gave a bare millimetre figure under inches").toBe(`${name} = wall*2 = 0.1575 in`);
  });
});

describe("fmtFieldValue: one formatter for a parameter's value", () => {
  it("writes each kind in its own unit", () => {
    expect(fmtFieldValue(25.4, "length")).toBe("1 in");
    expect(fmtFieldValue(30, "angle")).toBe("30°");
    expect(fmtFieldValue(6, "count")).toBe("6");
    setUnit("mm");
    expect(fmtFieldValue(12.5, "length")).toBe("12.5 mm");
  });
});
