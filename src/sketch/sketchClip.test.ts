// The sketch clipboard's text on the SYSTEM clipboard (sketchClip.ts): what
// Ctrl+C in a sketch and right-click > Copy sketch write there for another
// SindriCAD window to paste. The text is untrusted on the way back in, so
// most of this file is what decodeSketchClip refuses, and that a refusal is an
// answer (never a throw) and never a half-read payload.
import { describe, it, expect, vi } from "vitest";

// the paste listener asks isEditableTarget, which narrows with instanceof
const g = globalThis as unknown as Record<string, unknown>;
for (const k of ["HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLElement"]) g[k] ??= class {};
import {
  CLIP_LIMITS,
  clipAnchor,
  decodeSketchClip,
  encodeSketchClip,
  installSketchPaste,
  isOwnNonce,
  newClipNonce,
  sketchClipOfFeature,
  type ClipContent,
} from "./sketchClip";
import type { ResolvedEntity } from "./snap";
import type { CadDocument, SketchConstraint } from "../types";

// one of every entity a copy can hold, with its optional fields set
const ENTS = (): ResolvedEntity[] => [
  { type: "line", id: "e1", x1: 0, y1: 0, x2: 20, y2: 0, dimPlace: { length: { ox: 1, oy: 2 } } },
  { type: "line", id: "e2", x1: 20, y1: 0, x2: 20, y2: 10, construction: true },
  { type: "rectangle", id: "e3", width: 10, height: 6, x: 50, y: 50 },
  { type: "circle", id: "e4", radius: 3, x: -10, y: 5 },
  { type: "arc", id: "e5", x1: 0, y1: 10, x2: 10, y2: 20, mx: 3, my: 17 },
  { type: "spline", id: "e6", points: [{ x: 0, y: 0 }, { x: 5, y: 8 }, { x: 9, y: 1 }], asDrawn: true, tangents: [{ x: 4, y: 9 }, null, null] },
  { type: "point", id: "e7", x: 1, y: 1 },
  { type: "polygon", id: "e8", x: 30, y: 30, radius: 5, sides: 6, angle: 15 },
  { type: "slot", id: "e9", x1: 0, y1: -20, x2: 10, y2: -20, width: 4 },
  { type: "text", id: "e10", text: "Hi", x: 0, y: 40, height: 5, angle: 0, font: "Sans", style: "bold", align: "center", pathRef: "e1", positionOnPath: 0.5 },
];
const CONS = (): SketchConstraint[] => [
  { type: "horizontal", line: "e1" },
  { type: "coincident", e1: "e1", p1: 1, e2: "e2", p2: 0 },
  { type: "perpendicular", l1: "e1", l2: "e2" },
  { type: "distance", id: "c1", line: "e1", value: 20 },
  { type: "p2pDistanceX", id: "c2", e1: "e3", p1: 0, e2: "e3", p2: 1, value: 10, place: { ox: 0, oy: -3 }, alignment: true },
  { type: "diameter", id: "c3", circle: "e4", value: 6 },
  { type: "splineTangent", spline: "e6", end: 0, other: "e1", otherEnd: 1 },
  { type: "offset", id: "c4", pairs: [{ src: "e1", cpy: "e2" }], value: 2, driven: true },
  { type: "distance", id: "c5", line: "e3~0", value: 10 },
];
const content = (): ClipContent => ({ entities: ENTS(), constraints: CONS() });

/** a payload as text, with `patch` applied to the parsed envelope */
function payload(patch: (o: Record<string, unknown>) => void = () => {}): string {
  const o = JSON.parse(encodeSketchClip(content(), "otherwin-7")) as Record<string, unknown>;
  patch(o);
  return JSON.stringify(o);
}
const ents = (o: Record<string, unknown>) => o.entities as Record<string, unknown>[];
const cons = (o: Record<string, unknown>) => o.constraints as Record<string, unknown>[];

describe("the system clipboard text of a sketch copy", () => {
  it("says what it is, and round-trips every entity and constraint", () => {
    const text = encodeSketchClip(content(), "otherwin-7");
    const env = JSON.parse(text);
    expect([env.sindricad, env.v, env.units, env.nonce]).toEqual(["sketch-clip", 1, "mm", "otherwin-7"]);
    const r = decodeSketchClip(text);
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.clip.nonce).toBe("otherwin-7");
    expect(r.clip.entities).toEqual(ENTS());
    expect(r.clip.constraints.map((c) => c.type)).toEqual(CONS().map((c) => c.type));
    // dimensions get ids of their own (a paste gives them fresh ones anyway);
    // every other field arrives as it left
    const strip = (cs: SketchConstraint[]) => cs.map((c) => ({ ...c, id: undefined }));
    expect(strip(r.clip.constraints)).toEqual(strip(CONS()));
  });

  it("leaves projected geometry out: it is linked to a model the other part does not have", () => {
    const withProjected = content();
    withProjected.entities.push({ type: "projected", id: "pr", source: {}, curve: { kind: "line", x1: 0, y1: 0, x2: 1, y2: 0 } } as unknown as ResolvedEntity);
    const env = JSON.parse(encodeSketchClip(withProjected, "w-1"));
    expect(env.entities.map((e: { id: string }) => e.id)).not.toContain("pr");
  });

  it("is not ours when it is anyone else's text, and the paste falls back", () => {
    for (const text of [null, undefined, "", "hello", "{}", "[1,2]", '{"sindricad":"something-else","v":1}', "{not json at all", '{"a":"sketch-clip"']) {
      expect(decodeSketchClip(text as string), String(text)).toEqual({ kind: "none" });
    }
  });

  it("says a newer SindriCAD copied it when the version is ahead", () => {
    expect(decodeSketchClip(payload((o) => { o.v = 2; }))).toEqual({ kind: "bad", why: "newer" });
  });

  it("refuses a damaged or hostile payload as a whole, without throwing", () => {
    const hostile: [string, string][] = [
      ["truncated", payload().slice(0, 200)],
      ["v missing", payload((o) => { delete o.v; })],
      ["v as text", payload((o) => { o.v = "1"; })],
      ["inches", payload((o) => { o.units = "in"; })],
      ["no nonce", payload((o) => { delete o.nonce; })],
      ["nonce with markup", payload((o) => { o.nonce = "<img src=x>"; })],
      ["entities not a list", payload((o) => { o.entities = { 0: ents(o)[0] }; })],
      ["no entities", payload((o) => { o.entities = []; })],
      ["constraints not a list", payload((o) => { o.constraints = "all"; })],
      ["a number as text", payload((o) => { ents(o)[0]!.x1 = "0"; })],
      ["a missing number", payload((o) => { delete ents(o)[0]!.y2; })],
      ["an infinite number", payload((o) => { ents(o)[0]!.x1 = 1e400; }).replace("null", "1e400")],
      ["a coordinate out of range", payload((o) => { ents(o)[0]!.x1 = CLIP_LIMITS.coord * 10; })],
      ["a zero radius", payload((o) => { ents(o)[3]!.radius = 0; })],
      ["a polygon with 2.5 sides", payload((o) => { ents(o)[7]!.sides = 2.5; })],
      ["a polygon with a million sides", payload((o) => { ents(o)[7]!.sides = 1e6; })],
      ["a one-point spline", payload((o) => { ents(o)[5]!.points = [{ x: 0, y: 0 }]; })],
      ["a spline point that is not one", payload((o) => { ents(o)[5]!.points = [{ x: 0, y: 0 }, 7]; })],
      ["tangent handles one short", payload((o) => { ents(o)[5]!.tangents = [{ x: 1, y: 1 }, null]; })],
      ["tangent handles not a list", payload((o) => { ents(o)[5]!.tangents = { 0: { x: 1, y: 1 } }; })],
      ["a tangent handle as text", payload((o) => { ents(o)[5]!.tangents = [{ x: "1", y: 1 }, null, null]; })],
      ["a tangent handle that is not one", payload((o) => { ents(o)[5]!.tangents = [5, null, null]; })],
      ["an unknown entity type", payload((o) => { ents(o)[0]!.type = "nurbsPatch"; })],
      ["a projected entity", payload((o) => { ents(o).push({ type: "projected", id: "pr", source: {}, curve: {} }); })],
      ["an id with spaces", payload((o) => { ents(o)[0]!.id = "e 1"; })],
      ["an id with a side suffix", payload((o) => { ents(o)[0]!.id = "e1~0"; })],
      ["an id far too long", payload((o) => { ents(o)[0]!.id = "e".repeat(65); })],
      ["two entities under one id", payload((o) => { ents(o)[1]!.id = "e1"; })],
      ["a text style nobody has", payload((o) => { ents(o)[9]!.style = "wingdings"; })],
      ["a text far too long", payload((o) => { ents(o)[9]!.text = "x".repeat(CLIP_LIMITS.textLength + 1); })],
      ["a construction flag as text", payload((o) => { ents(o)[1]!.construction = "yes"; })],
      ["a label placement off the list", payload((o) => { ents(o)[0]!.dimPlace = { evil: { ox: 0, oy: 0 } }; })],
      ["an unknown constraint type", payload((o) => { cons(o).push({ type: "weld", e: "e1" }); })],
      ["a constraint type from Object.prototype", payload((o) => { cons(o).push({ type: "toString", e: "e1" }); })],
      ["a point index out of range", payload((o) => { cons(o)[1]!.p1 = 99999; })],
      ["a dimension value as text", payload((o) => { cons(o)[3]!.value = "20mm"; })],
      ["an operand that is not an id", payload((o) => { cons(o)[0]!.line = { $ref: "e1" }; })],
      ["an offset with no pairs", payload((o) => { cons(o)[7]!.pairs = []; })],
      ["too many entities", payload((o) => { o.entities = Array.from({ length: CLIP_LIMITS.entities + 1 }, (_, i) => ({ type: "point", id: `q${i}`, x: 0, y: 0 })); })],
    ];
    for (const [why, text] of hostile) {
      let r: ReturnType<typeof decodeSketchClip> | undefined;
      expect(() => { r = decodeSketchClip(text); }, why).not.toThrow();
      expect(r, why).toEqual({ kind: "bad", why: "malformed" });
    }
  });

  it("keeps nothing it does not know: extra fields and __proto__ stay out", () => {
    const text = payload((o) => {
      ents(o)[0]!.evil = "x";
      ents(o)[0]!.onclick = "alert(1)";
      cons(o)[0]!.extra = 1;
    }).replace('"type":"line","id":"e1"', '"__proto__":{"polluted":true},"type":"line","id":"e1"');
    const r = decodeSketchClip(text);
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    const e1 = r.clip.entities[0] as unknown as Record<string, unknown>;
    expect(Object.keys(e1).sort()).toEqual(["dimPlace", "id", "type", "x1", "x2", "y1", "y2"]);
    expect(Object.getPrototypeOf(e1)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(r.clip.constraints[0]!).sort()).toEqual(["line", "type"]);
  });

  it("drops a constraint that names anything outside the payload, never the payload", () => {
    const r = decodeSketchClip(payload((o) => {
      cons(o).push({ type: "parallel", l1: "e1", l2: "elsewhere" });
      cons(o).push({ type: "coincident", e1: "__originX__", p1: 0, e2: "e7", p2: 0 });
    }));
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.clip.constraints).toHaveLength(CONS().length);
    expect(JSON.stringify(r.clip.constraints)).not.toMatch(/elsewhere|__originX__/);
  });

  it("tells this window's own copy from another window's by its nonce", () => {
    const mine = newClipNonce();
    expect(isOwnNonce(mine)).toBe(true);
    expect(newClipNonce()).not.toBe(mine);
    expect(isOwnNonce("otherwin-7")).toBe(false);
    expect(decodeSketchClip(encodeSketchClip(content(), mine))).toMatchObject({ kind: "ok", clip: { nonce: mine } });
  });

  it("anchors a paste on the middle of what was copied", () => {
    expect(clipAnchor([{ type: "line", id: "a", x1: 0, y1: 0, x2: 20, y2: 10 }])).toEqual({ x: 10, y: 5 });
  });

  it("takes the largest payload it accepts without running out of stack", () => {
    // more points than a function call takes arguments
    const points = Array.from({ length: CLIP_LIMITS.splinePoints }, (_, i) => ({ x: i, y: -i }));
    const big = Array.from({ length: 25 }, (_, k): ResolvedEntity => ({ type: "spline", id: `s${k}`, points }));
    const r = decodeSketchClip(encodeSketchClip({ entities: big, constraints: [] }, "otherwin-2"));
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    const at = clipAnchor(r.clip.entities);
    expect(Number.isFinite(at.x) && Number.isFinite(at.y)).toBe(true);
  });
});

describe("Copy sketch: a whole sketch from the document", () => {
  const doc = (): CadDocument => ({
    parameters: { w: 30 },
    features: [
      {
        id: "s1", type: "sketch", plane: "XY",
        entities: [
          { type: "line", id: "a", x1: 0, y1: 0, x2: "w", y2: 0 },
          { type: "line", id: "b", x1: 30, y1: 0, x2: 30, y2: 10 },
          { type: "projected", id: "pj", source: { kind: "edge", body: "b0", sel: { kind: "edge", point: [0, 0, 0] } }, curve: { kind: "line", x1: 0, y1: 0, x2: 0, y2: 10 } },
          { type: "circle", id: "c", radius: 2, x: 5, y: 5 },
        ],
        constraints: [
          { type: "coincident", e1: "a", p1: 1, e2: "b", p2: 0 },
          { type: "coincident", e1: "a", p1: 0, e2: "pj", p2: 0 },
          { type: "coincident", e1: "a", p1: 0, e2: "__originX__", p2: 0 },
        ],
        patterns: [{ id: "p1", type: "patternRect", sources: ["c"], countX: 2, countY: 1, spacingX: 10, spacingY: 0 }],
      },
      { id: "x1", type: "extrude", sketch: "s1", distance: 5, operation: "new" },
    ],
  } as unknown as CadDocument);

  it("carries every curve as plain numbers, projected ones as plain curves, and the constraints among them", () => {
    const c = sketchClipOfFeature(doc(), "s1")!;
    expect(c).not.toBeNull();
    const byId = new Map(c.entities.map((e) => [e.id, e]));
    expect(byId.get("a")).toMatchObject({ type: "line", x2: 30 }); // the parameter, resolved
    expect(byId.get("pj")).toMatchObject({ type: "line", x1: 0, y1: 0, x2: 0, y2: 10 });
    expect(c.entities.some((e) => e.type === "projected")).toBe(false);
    // the pattern's copy comes along as plain geometry
    expect(c.entities.filter((e) => e.type === "circle")).toHaveLength(2);
    // the join to the (former) projection survives; the one to the origin
    // is not part of the sketch, and stays behind
    expect(c.constraints).toEqual([
      { type: "coincident", e1: "a", p1: 1, e2: "b", p2: 0 },
      { type: "coincident", e1: "a", p1: 0, e2: "pj", p2: 0 },
    ]);
    // and it survives the trip through the clipboard text
    const r = decodeSketchClip(encodeSketchClip(c, "otherwin-1"));
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.clip.entities).toEqual(c.entities);
  });

  it("is null for a sketch that is not there or draws nothing", () => {
    expect(sketchClipOfFeature(doc(), "x1")).toBeNull();
    expect(sketchClipOfFeature(doc(), "nope")).toBeNull();
    const empty = doc();
    (empty.features[0] as { entities: unknown[]; patterns?: unknown }).entities = [];
    delete (empty.features[0] as { patterns?: unknown }).patterns;
    expect(sketchClipOfFeature(empty, "s1")).toBeNull();
  });
});

describe("Ctrl+V through the engine's paste event", () => {
  function rig(active = true) {
    let listener: ((e: unknown) => void) | null = null;
    const target = { addEventListener: (_t: string, fn: (e: unknown) => void) => { listener = fn; } };
    const pasted: (string | null)[] = [];
    const queued: (() => void)[] = [];
    const paste = installSketchPaste(target as never, () => active, (t) => pasted.push(t), (fn) => queued.push(fn));
    const fire = (text: string, tgt: unknown = null) => {
      const ev = { target: tgt, clipboardData: { getData: (k: string) => (k === "text/plain" ? text : "") }, preventDefault: vi.fn() };
      listener!(ev);
      return ev;
    };
    const tick = () => queued.splice(0).forEach((fn) => fn());
    return { paste, pasted, fire, tick };
  }

  it("hands the system clipboard's text to the paste, and the armed fallback stands down", () => {
    const { paste, pasted, fire, tick } = rig();
    paste.armKeyPaste();
    const ev = fire('{"sindricad":"sketch-clip"}');
    tick();
    expect(pasted).toEqual(['{"sindricad":"sketch-clip"}']);
    expect(ev.preventDefault).toHaveBeenCalled();
  });

  it("with no paste event from the engine, pastes this window's own clipboard on the next tick", () => {
    const { paste, pasted, tick } = rig();
    paste.armKeyPaste();
    expect(pasted).toEqual([]);
    tick();
    expect(pasted).toEqual([null]);
  });

  it("ignores a paste event no Ctrl+V armed: a middle click (the pan button) on Linux pastes the primary selection", () => {
    const { pasted, fire, tick } = rig();
    const ev = fire('{"sindricad":"sketch-clip"}');
    fire("whatever is selected");
    tick();
    expect(pasted).toEqual([]);
    expect(ev.preventDefault).not.toHaveBeenCalled();
  });

  it("pastes once per Ctrl+V: a paste event after the fallback ran, or a second one, is ignored", () => {
    const late = rig();
    late.paste.armKeyPaste();
    late.tick(); // the engine was slow: the fallback pasted this window's clipboard
    late.fire("late text");
    expect(late.pasted).toEqual([null]);
    const twice = rig();
    twice.paste.armKeyPaste();
    twice.fire("first");
    twice.fire("second");
    twice.tick();
    expect(twice.pasted).toEqual(["first"]);
  });

  it("leaves a paste into a text field, or outside a sketch, alone", () => {
    const had = g.HTMLInputElement;
    class FakeInput {}
    g.HTMLInputElement = FakeInput;
    try {
      const { paste, pasted, fire } = rig();
      paste.armKeyPaste();
      const ev = fire("12.5", new FakeInput());
      expect(pasted).toEqual([]);
      expect(ev.preventDefault).not.toHaveBeenCalled();
      const outside = rig(false);
      outside.paste.armKeyPaste();
      outside.fire("text");
      expect(outside.pasted).toEqual([]);
    } finally {
      g.HTMLInputElement = had;
    }
  });
});
