// "1/2 in" is half an inch wherever a length is typed.
//
// The Parameters dialog and the agent's ops handed typed text straight to the
// engine, whose grammar binds a unit to the number before it: "1/2 in" was
// 1/(2 in) and a wall came out 0.0197 mm thick, with no error. The grammar stays,
// because saved documents hold expressions that must keep their value; what is
// typed is spelled out before it is stored.
import { afterEach, describe, expect, it } from "vitest";
import { FakeEl, installFakeDocument } from "../ui/fakeDom.testkit";
import { evalExpr } from "./eval";
import { spellUnitFractions } from "./parse";
import { fieldExpr, parseFieldExpr, setUnit } from "../ui/units";
import type { CadDocument, Feature, RebuildReply } from "../types";
import type { GeometryBackend } from "../geometry/client";
import type { ParamOp } from "../agent/params";

installFakeDocument();
(globalThis as unknown as { window: unknown }).window ??= { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} };

const { DocumentStore } = await import("../document/store");
const { addRow, paramRow } = await import("../ui/paramsDialog");
const { applyParamOp } = await import("../agent/params");

afterEach(() => setUnit("mm"));

const VALUES = { wall: 10 };
const typed = (s: string) => evalExpr(spellUnitFractions(s), VALUES);

describe("spellUnitFractions", () => {
  it.each([
    ["1/2 in", 12.7],
    ["3/8in", 9.525],
    ["-1/2 in", -12.7],
    ["3*1/2 in", 38.1],
    ["1/2^2 in", 6.35],
    ["(1+1)/2 in", 25.4],
    ["(1+1) in", 50.8],
    ["sqrt(4)/2 in", 25.4],
    ["wall + 1/2 in", 22.7],
    ["wall-1/2 in", -2.7],
    ["1/2 in + 3/4 in", 31.75],
    ["2*(1/2 in + 1 mm)", 27.4],
    ["max(1/2 in; 3/8 in)", 12.7],
    ["1/2 in * 3", 38.1],
  ])("%s", (src, mm) => {
    expect(typed(src)).toBeCloseTo(mm, 9);
    const once = spellUnitFractions(src);
    expect(spellUnitFractions(once), "spelling it twice changed it").toBe(once);
  });

  it.each(["5 in", "0.5 in", "wall/2", "1/2", "1 in / 2 in", "wall/2 in", "1/2*3 in", "5 + 3 in", "2*in", "1/2 $", ""])(
    "leaves %j exactly as it is", (src) => expect(spellUnitFractions(src)).toBe(src));

  it("keeps a name= prefix", () => {
    expect(spellUnitFractions("w = 1/2 in")).toBe("w = (1/2)*1 in");
  });
});

it("a value box reads the fraction inside a longer expression too", () => {
  setUnit("in");
  expect(parseFieldExpr("wall + 1/2 in", "length", VALUES)).toBeCloseTo(22.7, 9);
  expect(fieldExpr("1/2 in + 3/4 in")).toBe("(1/2)*1 in + (3/4)*1 in");
});

function store(doc: Partial<CadDocument> = {}) {
  const backend = {
    async rebuild(): Promise<RebuildReply> { return { ok: false, error: { message: "stub" } }; },
    async init() {},
    onStatus() { return () => {}; },
    connected: true,
  } as unknown as GeometryBackend;
  return new DocumentStore(backend, { parameters: {}, features: [], ...doc } as CadDocument);
}
const landed = () => new Promise<void>((r) => setTimeout(r, 0)); // a param commit is queued

/** A document saved before this, with the old reading in it. */
const saved = (): Partial<CadDocument> => ({
  version: 5,
  parameters: { wall: 1 / 50.8, d1: 1 / 50.8 },
  paramDefs: {
    wall: { expr: "1/2 in", value: 1 / 50.8, unit: "mm" },
    d1: { expr: "wall", value: 1 / 50.8, unit: "mm", target: { kind: "feature", feature: "f1", field: "height" } },
  },
  features: [{ id: "f1", type: "box", length: 10, width: 10, height: 1 / 50.8 } as Feature],
});

describe("the Parameters dialog", () => {
  it("adds 1/2 in as 12.7 mm", async () => {
    const s = store();
    const [name, expr, , add] = (addRow(s) as unknown as FakeEl).children as FakeEl[];
    name!.value = "wall";
    expr!.value = "1/2 in";
    add!.dispatch("click");
    await landed();
    expect(s.document.paramDefs!.wall).toMatchObject({ expr: "(1/2)*1 in", value: 12.7 });
  });

  it("a saved 1/2 in keeps its old value, until it is typed again", async () => {
    const s = store(saved());
    const box = () => (paramRow(s, s.document, "wall", s.document.paramDefs!.wall!) as unknown as FakeEl).children[1]!;
    s.setParamExpr("other", "3"); // any change: the whole table is evaluated again
    await landed();
    expect(s.document.paramDefs!.wall).toMatchObject({ expr: "1/2 in", value: 1 / 50.8 });
    expect((s.document.features[0] as { height: number }).height).toBe(1 / 50.8);
    const same = box();
    same.dispatch("change"); // the same text, committed
    await landed();
    expect(s.document.paramDefs!.wall!.expr).toBe("1/2 in");
    const edited = box();
    edited.value = "3/4 in";
    edited.dispatch("change");
    await landed();
    expect(s.document.paramDefs!.wall!.value).toBeCloseTo(19.05, 9);
  });
});

describe("an agent's param.set", () => {
  const ctx = () => ({ noops: [], asks: [], notes: [], paramsCreated: [], paramsRenamed: [], touched: new Set(), ownsParam: () => true }) as never;
  it("reads a new 1/2 in as 12.7 mm", () => {
    const d = { parameters: {}, features: [], paramDefs: {} } as unknown as CadDocument;
    applyParamOp(d, { op: "param.set", name: "wall", expr: "1/2 in" } as ParamOp, 0, ctx());
    expect(d.paramDefs!.wall!.value).toBeCloseTo(12.7, 9);
  });
  it("sending back the saved text changes nothing", () => {
    const d = saved() as CadDocument;
    const c = ctx();
    applyParamOp(d, { op: "param.set", name: "wall", expr: "1/2 in" } as ParamOp, 0, c);
    expect((c as { noops: number[] }).noops).toEqual([0]);
    expect(d.paramDefs!.wall).toMatchObject({ expr: "1/2 in", value: 1 / 50.8 });
  });
});
