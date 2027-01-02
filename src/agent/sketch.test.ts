// AI-control W2: agents author sketches, entered where an agent enters
// (handleTool, the bridge's dispatch), against the REAL DocumentStore and the
// REAL sketch solver (planegcs, the editor's). The geometry backend is a
// stand-in: a body per primitive or extrude, references echoed back.
//
// The rule this file exists for: a wrong point index still SOLVES. A
// rectangle's corner 1 where corner 3 was meant is a perfectly good corner,
// so a test that a constraint was emitted, or that the sketch solved, proves
// nothing. Every named point here is pinned to a target and the test then
// computes where that point IS from the stored entity's own fields, with its
// own arithmetic (not the module's name table), and checks it landed there.
// Corner 0 (bl) is the same in both corner orders this repo has had (bl/br/
// tr/tl and bl/tl/br/tr), so every corner and side is checked, not only it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DocumentStore } from "../document/store";
import type { GeometryBackend } from "../geometry/client";
import type { CadDocument, Feature, RebuildReply, ResolveDiag } from "../types";
import { agentState, handleTool, type BridgeDeps, type ToolResult } from "./bridge";
import { solveSketchFeature } from "../sketch/headlessSolve";

// the real planegcs, from node_modules (the app loads it by URL)
declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));

const FP_TOP = { centroid: [0, 0, 20], normal: [0, 0, 1], area: 1200, surface: "plane" };
const FP_SIDE = { centroid: [0, 0, 10], normal: [0, 0, 1], area: 50, surface: "cylinder" };

interface Rig {
  store: DocumentStore;
  deps: BridgeDeps;
  rebuilds: CadDocument[];
  queries: unknown[][];
  call(tool: string, params?: Record<string, unknown>): Promise<ToolResult>;
}

function rig(doc: CadDocument, diagsFor: (d: CadDocument) => ResolveDiag[] = () => []): Rig {
  const r = {} as Rig;
  r.rebuilds = [];
  r.queries = [];
  const geometry = {
    async rebuild(d: CadDocument): Promise<RebuildReply> {
      r.rebuilds.push(d);
      const solids = d.features.filter((f) => ["box", "cylinder", "extrude", "revolve"].includes(f.type));
      return {
        ok: true,
        result: {
          mesh: { positions: new Float32Array(0), indices: new Uint32Array(0), faceIds: new Uint32Array(0) },
          edges: [],
          bbox: { min: [0, 0, 0], max: [1, 1, 1] },
          bodies: solids.map((_, i) => ({ id: `body${i + 1}`, name: `Body${i + 1}`, faceStart: 0, faceCount: 6 })),
          diagnostics: diagsFor(d),
        },
      } as RebuildReply;
    },
    async init() {},
    onStatus() { return () => {}; },
    connected: true,
    async queryForAgent(_d: CadDocument, items: { kind: string; body?: string; sel: { by: string; fp?: { centroid?: number[] } }; onFace?: boolean }[]) {
      r.queries.push(items);
      return {
        ok: true,
        result: {
          results: items.map((it, index) => ({
            index, ok: true, count: 1, diagnostics: [],
            // a point ON the face when asked: off the centroid, as a ring's is
            entities: [{ body: it.body ?? "body1", sel: it.sel, ...(it.onFace ? { onFace: [12, 3, it.sel.fp?.centroid?.[2] ?? 0] } : {}) }],
          })),
        },
      };
    },
  } as unknown as GeometryBackend;
  const store = new DocumentStore(geometry, doc);
  // as main.ts wires it: a parameter edit re-solves the closed sketches it drives
  store.headlessSolve = solveSketchFeature;
  void store.rebuildNow();
  r.store = store;
  r.deps = { store, geometry, toolBusy: () => false, writesAvailable: true };
  r.call = (tool, params = {}) => handleTool(tool, params, r.deps, { writes: true, client: "test" });
  return r;
}

const settle = (ms = 200) => new Promise<void>((res) => setTimeout(res, ms));
const empty = (): CadDocument => ({ parameters: {}, features: [] });
const code = (r: ToolResult) => (r.ok ? "ok" : r.error.code);
const snapshot = (s: DocumentStore) => ({ doc: s.toJSON(), undo: s.undoHistory(50).length, gen: s.generation });

type Sk = Extract<Feature, { type: "sketch" }>;
const sketchOf = (s: DocumentStore, id: string) => s.document.features.find((f) => f.id === id) as Sk;
/** A stored entity's numeric fields (every coordinate is a number once solved). */
type E = Record<"x" | "y" | "width" | "height" | "radius" | "x1" | "y1" | "x2" | "y2" | "mx" | "my" | "angle" | "sides", number>;
const entity = (sk: Sk, id: string) => sk.entities.find((e) => e.id === id)! as unknown as E;
type Ok = { result: { created: { id: string; alias?: string }[]; sketches: { id: string; dof: number; entityIds: Record<string, string>; dimensionIds: Record<string, string>; points: Record<string, [number, number]>; frame: Record<string, number[]> }[] } };

async function make(r: Rig, entities: unknown[], constraints: unknown[] = [], on: unknown = "XY"): Promise<{ res: ToolResult; sk: Sk; ids: Record<string, string> }> {
  const res = await r.call("doc.apply", { label: "draw", ops: [{ op: "sketch.create", as: "s", on, entities, constraints }] });
  if (!res.ok) return { res, sk: undefined as unknown as Sk, ids: {} };
  const rep = (res as Ok).result.sketches[0]!;
  return { res, sk: sketchOf(r.store, rep.id), ids: rep.entityIds };
}

beforeEach(() => {
  vi.stubGlobal("window", { setTimeout, clearTimeout });
});
afterEach(() => void vi.unstubAllGlobals());

// --- where each named point IS, from the stored fields, by hand ------------------

const T: [number, number] = [37, -11];
const near = (got: [number, number], want: [number, number]) => {
  expect(got[0]).toBeCloseTo(want[0], 6);
  expect(got[1]).toBeCloseTo(want[1], 6);
};

function rectPoint(e: E, name: string): [number, number] {
  const l = e.x - e.width / 2, r = e.x + e.width / 2, b = e.y - e.height / 2, t = e.y + e.height / 2;
  return ({ bl: [l, b], br: [r, b], tr: [r, t], tl: [l, t], center: [e.x, e.y] } as Record<string, [number, number]>)[name]!;
}

function arcCentre(e: E): [number, number] {
  // the circumcentre of start, end and through, by the perpendicular bisectors
  const ax = e.x1, ay = e.y1, bx = e.x2, by = e.y2, cx = e.mx, cy = e.my;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  const ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d;
  const uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d;
  return [ux, uy];
}

describe("every named point lands where it is named: the solved coordinate is observed", () => {
  const pinned = (_for: string) => [{ type: "point", as: "t", at: T }];
  const pin = [{ type: "fix", point: "t" }];

  for (const name of ["bl", "br", "tr", "tl", "center"]) {
    it(`rectangle.${name}`, async () => {
      const r = rig(empty());
      await settle();
      const { res, sk, ids } = await make(r, [{ type: "rectangle", as: "r", corner: [0, 0], width: 30, height: 12 }, ...pinned(name)],
        [...pin, { type: "coincident", a: `r.${name}`, b: "t" }]);
      expect(code(res), JSON.stringify(res)).toBe("ok");
      const e = entity(sk, ids.r!);
      near(rectPoint(e, name), T);
      // its sizes held while it moved there
      expect(e.width).toBeCloseTo(30, 6);
      expect(e.height).toBeCloseTo(12, 6);
      // and the answer's solved point agrees with the stored one
      near((res as Ok).result.sketches[0]!.points[`r.${name}`]!, T);
    });
  }

  for (const [side, axis, sign] of [["bottom", "y", -1], ["top", "y", 1], ["left", "x", -1], ["right", "x", 1]] as const) {
    it(`rectangle side ${side}`, async () => {
      const r = rig(empty());
      await settle();
      const { res, sk, ids } = await make(r, [{ type: "rectangle", as: "r", center: [0, 0], width: 30, height: 12 }, ...pinned(side)],
        [...pin, { type: "on", point: "t", curve: `r.${side}` }]);
      expect(code(res), JSON.stringify(res)).toBe("ok");
      const e = entity(sk, ids.r!);
      const at = axis === "x" ? e.x + sign * e.width / 2 : e.y + sign * e.height / 2;
      expect(at).toBeCloseTo(axis === "x" ? T[0] : T[1], 6);
    });
  }

  for (const name of ["start", "end"]) {
    it(`line.${name}`, async () => {
      const r = rig(empty());
      await settle();
      const { res, sk, ids } = await make(r, [{ type: "line", as: "l", from: [0, 0], to: [10, 5] }, ...pinned(name)],
        [...pin, { type: "coincident", a: `l.${name}`, b: "t" }]);
      expect(code(res), JSON.stringify(res)).toBe("ok");
      const e = entity(sk, ids.l!);
      near(name === "start" ? [e.x1, e.y1] : [e.x2, e.y2], T);
    });
  }

  for (const name of ["start", "end", "center"]) {
    it(`arc.${name}`, async () => {
      const r = rig(empty());
      await settle();
      const { res, sk, ids } = await make(r, [{ type: "arc", as: "a", from: [10, 0], to: [0, 10], through: [7.0710678, 7.0710678] }, ...pinned(name)],
        [...pin, { type: "coincident", a: `a.${name}`, b: "t" }]);
      expect(code(res), JSON.stringify(res)).toBe("ok");
      const e = entity(sk, ids.a!);
      near(name === "start" ? [e.x1, e.y1] : name === "end" ? [e.x2, e.y2] : arcCentre(e), T);
    });
  }

  it("circle.center, its diameter held", async () => {
    const r = rig(empty());
    await settle();
    const { res, sk, ids } = await make(r, [{ type: "circle", as: "c", center: [0, 0], diameter: 8 }, ...pinned("c")],
      [...pin, { type: "coincident", a: "c.center", b: "t" }]);
    expect(code(res), JSON.stringify(res)).toBe("ok");
    const e = entity(sk, ids.c!);
    near([e.x, e.y], T);
    expect(e.radius).toBeCloseTo(4, 6);
  });

  for (const name of ["center", "v0", "v2"]) {
    it(`polygon.${name}`, async () => {
      const r = rig(empty());
      await settle();
      const { res, sk, ids } = await make(r, [{ type: "polygon", as: "p", center: [0, 0], radius: 10, sides: 6 }, ...pinned(name)],
        [...pin, { type: "coincident", a: `p.${name}`, b: "t" }]);
      expect(code(res), JSON.stringify(res)).toBe("ok");
      const e = entity(sk, ids.p!);
      const k = name === "center" ? -1 : Number(name.slice(1));
      const a = (e.angle * Math.PI) / 180 + (k * 2 * Math.PI) / e.sides;
      near(k < 0 ? [e.x, e.y] : [e.x + e.radius * Math.cos(a), e.y + e.radius * Math.sin(a)], T);
      expect(e.radius).toBeCloseTo(10, 6);
    });
  }

  for (const name of ["start", "end"]) {
    it(`slot.${name}`, async () => {
      const r = rig(empty());
      await settle();
      const { res, sk, ids } = await make(r, [{ type: "slot", as: "sl", from: [0, 0], to: [20, 0], width: 6 }, ...pinned(name)],
        [...pin, { type: "coincident", a: `sl.${name}`, b: "t" }]);
      expect(code(res), JSON.stringify(res)).toBe("ok");
      const e = entity(sk, ids.sl!);
      near(name === "start" ? [e.x1, e.y1] : [e.x2, e.y2], T);
    });
  }

  it("a point by its own name, and the origin", async () => {
    const r = rig(empty());
    await settle();
    const { res, sk, ids } = await make(r, [{ type: "point", as: "q", at: [5, 5] }, { type: "rectangle", as: "r", corner: [3, 3], width: 10, height: 4 }],
      [{ type: "coincident", a: "q", b: "origin" }, { type: "coincident", a: "r.tr", b: "q" }]);
    expect(code(res), JSON.stringify(res)).toBe("ok");
    const q = entity(sk, ids.q!);
    near([q.x, q.y], [0, 0]);
    near(rectPoint(entity(sk, ids.r!), "tr"), [0, 0]);
    expect((res as Ok).result.sketches[0]!.dof).toBe(0);
  });
});

describe("sizes, dimensions and expressions", () => {
  it("a rectangle's sizes are held dimensions, and an expression binds one to a parameter", async () => {
    const r = rig(empty());
    await settle();
    // the agent's own parameter, so changing it later needs no approval
    const res = await r.call("doc.apply", { label: "draw", ops: [
      { op: "param.set", name: "W", expr: 40 },
      { op: "sketch.create", as: "s", on: "XY", entities: [{ type: "rectangle", as: "base", corner: [0, 0], width: "W", height: "W / 2" }],
        constraints: [{ type: "coincident", a: "base.bl", b: "origin" }] },
    ] });
    expect(code(res), JSON.stringify(res)).toBe("ok");
    const rep = (res as Ok).result.sketches[0]!;
    const sk = sketchOf(r.store, rep.id);
    const ids = rep.entityIds;
    expect(rep.dof).toBe(0);
    const wid = rep.dimensionIds["base.width"]!;
    expect(sk.constraints!.find((c) => (c as { id?: string }).id === wid)).toMatchObject({ type: "distance", line: `${ids.base}~0`, value: 40 });
    const bound = Object.values(r.store.document.paramDefs!).find((d) => d.target?.kind === "constraint" && d.target.constraint === wid);
    expect(bound?.expr).toBe("W");
    // the parameter moves the rectangle, through the store's own cascade, its corner staying on the origin
    await settle();
    const res2 = await r.call("doc.apply", { label: "wider", ops: [{ op: "param.set", name: "W", expr: 60 }] });
    expect(code(res2), JSON.stringify(res2)).toBe("ok");
    const e = entity(sketchOf(r.store, sk.id), ids.base!);
    expect(e.width).toBeCloseTo(60, 6);
    expect(e.height).toBeCloseTo(30, 6);
    near(rectPoint(e, "bl"), [0, 0]);
  });

  it("name=expr makes a new parameter, as typing it into a dimension does", async () => {
    const r = rig(empty());
    await settle();
    const { res } = await make(r, [{ type: "circle", as: "c", center: [0, 0], diameter: "bore = 6.5" }]);
    expect(code(res), JSON.stringify(res)).toBe("ok");
    expect(r.store.document.paramDefs?.bore).toMatchObject({ expr: "6.5", value: 6.5 });
  });

  it("constraints that cannot all hold refuse the batch, naming each by the name this call gave it", async () => {
    const r = rig(empty());
    await settle();
    const before = snapshot(r.store);
    const { res } = await make(r, [{ type: "rectangle", as: "r", corner: [0, 0], width: 40, height: 10 }],
      [{ type: "distance", a: "r.bottom", value: 50, as: "toowide" }]);
    expect(code(res)).toBe("sketchConflict");
    if (!res.ok) {
      expect(res.error.message).toContain("r.width");
      expect(res.error.message).toContain("toowide");
    }
    expect(snapshot(r.store)).toEqual(before);
  });

  it("an under-defined sketch lands and says how far: a free rectangle has 2 degrees of freedom", async () => {
    const r = rig(empty());
    await settle();
    const { res } = await make(r, [{ type: "rectangle", as: "r", corner: [0, 0], width: 40, height: 10 }]);
    expect(code(res)).toBe("ok");
    expect((res as Ok).result.sketches[0]!.dof).toBe(2);
  });

  it("distance picks the constraint from what its operands are", async () => {
    const r = rig(empty());
    await settle();
    const { res, sk } = await make(r, [
      { type: "line", as: "l", from: [0, 0], to: [10, 0] },
      { type: "circle", as: "c", center: [5, 8], radius: 2 },
      { type: "point", as: "q", at: [20, 3] },
    ], [
      { type: "distance", a: "l", value: 12 },
      { type: "distance", a: "q", b: "l", value: 3 },
      { type: "distance", a: "q", b: "l.start", axis: "x", value: -20 },
      { type: "distance", a: "c", b: "l", value: 4 },
    ]);
    expect(code(res), JSON.stringify(res)).toBe("ok");
    expect(sk.constraints!.map((c) => c.type)).toEqual(["radius", "distance", "p2lDistance", "p2pDistanceX", "c2lDistance"]);
  });

  it("one call adds at most 2,000 entities to a sketch, counted across its ops", async () => {
    const r = rig(empty());
    await settle();
    const before = snapshot(r.store);
    const pts = (n: number, y: number) => Array.from({ length: n }, (_, k) => ({ type: "point", at: [k, y] }));
    const res = await r.call("doc.apply", { label: "x", ops: [
      { op: "sketch.create", as: "s", on: "XY", entities: pts(1500, 0) },
      { op: "sketch.edit", id: "s", entities: pts(600, 1) },
    ] });
    expect(code(res)).toBe("limitExceeded");
    if (!res.ok) expect(res.error.at?.path).toBe("ops[1]");
    expect(snapshot(r.store)).toEqual(before);
  });

  it("a name that is not a point says which points there are; an index is not a name", async () => {
    const r = rig(empty());
    await settle();
    for (const [bad, want] of [["r.top", "bl, br, tr, tl, center"], ["r.3", "bl, br, tr, tl, center"], ["r", "r.bl"], ["nosuch.start", "no entity"]]) {
      const { res } = await make(r, [{ type: "rectangle", as: "r", corner: [0, 0], width: 4, height: 4 }], [{ type: "fix", point: bad }]);
      expect(code(res)).not.toBe("ok");
      if (!res.ok) {
        expect(res.error.at?.path).toBe("ops[0].constraints[0].point");
        expect(res.error.message).toContain(want);
      }
    }
  });
});

describe("profiles and the extrude they feed", () => {
  const plate = [
    { type: "rectangle", as: "base", corner: [0, 0], width: 40, height: 20 },
    { type: "circle", as: "hole", center: [10, 10], diameter: 6 },
    { type: "line", as: "split", from: [30, 0], to: [30, 20] },
  ];

  async function extrude(r: Rig, profiles: unknown) {
    return r.call("doc.apply", {
      label: "plate",
      ops: [
        { op: "sketch.create", as: "s", on: "XY", entities: plate, constraints: [{ type: "coincident", a: "base.bl", b: "origin" }] },
        { op: "feature.add", as: "x", feature: { type: "extrude", sketch: "s", profiles, distance: 5 } },
      ],
    });
  }

  it("bounded names the area by its outer boundary, and its holes ride along, in one projection", async () => {
    const r = rig(empty());
    await settle();
    // the line splits the rectangle into a holed 30x20 cell and a 10x20 cell
    const res = await extrude(r, [{ bounded: ["base", "split"] }, { bounded: ["hole"] }]);
    // two cells are bounded by base+split, so that alone is ambiguous: named by a point instead below
    expect(code(res)).toBe("profileAmbiguous");
    const res2 = await extrude(r, [{ at: [5, 5] }, { bounded: ["hole"] }]);
    expect(code(res2), JSON.stringify(res2)).toBe("ok");
    const sk = r.store.document.features.find((f) => f.type === "sketch") as Sk;
    const ex = r.store.document.features.find((f) => f.type === "extrude") as Extract<Feature, { type: "extrude" }>;
    const id = (n: string) => (res2 as Ok).result.sketches[0]!.entityIds[n]!;
    expect(ex.regionEntities!.map((g) => [...g].sort())).toEqual([[id("base"), id("split")].sort(), [id("hole")]]);
    expect(ex.regionHoleEntities).toEqual([[[id("hole")]], []]);
    // each stored point lies in its area: the first in the plate's material, outside the hole
    const [p0, p1] = ex.regions!;
    expect(Math.hypot(p0![0] - 10, p0![1] - 10)).toBeGreaterThan(3);
    expect(p0![0]).toBeLessThan(30);
    expect(Math.hypot(p1![0] - 10, p1![1] - 10)).toBeLessThan(3);
    expect(ex).toMatchObject({ sketch: sk.id, distance: 5, operation: "new", separateBodies: true, joinTouchingOnly: true, hiddenBodies: [] });
    // no curve here crosses itself, so the feature does not grow a key (types.ts regionModel)
    expect("regionModel" in ex).toBe(false);
  });

  it("an extrude of areas a self-crossing curve bounds says which area model it was picked against", async () => {
    // Round 0101 cut such a curve at its own crossings: each loop is an area.
    // A reference saved before that names a different area with the same ids,
    // and `regionModel` is the only thing that tells the sidecar which it has
    // (REGION_MODEL in region.ts, `_note_region_recut` in builder.py).
    const looped: CadDocument = { parameters: {}, features: [{
      id: "f1", type: "sketch", plane: "XY",
      entities: [{ type: "spline", id: "s", asDrawn: true, closed: true, points: [{ x: -10, y: 10 }, { x: -40, y: 28 }, { x: -40, y: -8 }], tangents: [{ x: 30, y: -26 }, null, null] }],
    } as Feature] };
    const r = rig(looped);
    await settle();
    const res = await r.call("doc.apply", { label: "lobes", ops: [{ op: "feature.add", feature: { type: "extrude", sketch: "f1", profiles: "all", distance: 5 } }] });
    expect(code(res), JSON.stringify(res)).toBe("ok");
    const ex = r.store.document.features.find((f) => f.type === "extrude") as Extract<Feature, { type: "extrude" }>;
    expect(ex.regions).toHaveLength(2); // the lobe and the small loop
    expect(ex.regionModel).toBe(2);
  });

  it("an area that is not there refuses, listing the areas there are", async () => {
    const r = rig(empty());
    await settle();
    const before = snapshot(r.store);
    const res = await extrude(r, [{ at: [100, 100] }]);
    expect(code(res)).toBe("profileNotFound");
    if (!res.ok) {
      expect(res.error.at?.path).toBe("ops[1].feature.profiles[0]");
      expect((res.error.details as { regions: unknown[] }).regions.length).toBe(3);
    }
    expect(snapshot(r.store)).toEqual(before);
  });

  it("revolve takes the sketch's closed areas, leaving hidden bodies alone", async () => {
    const r = rig(empty());
    await settle();
    const res = await r.call("doc.apply", {
      label: "ring",
      ops: [
        { op: "sketch.create", as: "s", on: "XZ", entities: [{ type: "rectangle", as: "p", corner: [10, 0], width: 4, height: 6 }] },
        { op: "feature.add", feature: { type: "revolve", sketch: "s", axis: "Z" } },
      ],
    });
    expect(code(res), JSON.stringify(res)).toBe("ok");
    expect(r.store.document.features.at(-1)).toMatchObject({ type: "revolve", axis: "Z", angle: 360, operation: "new", joinTouchingOnly: true, hiddenBodies: [] });
    // no `profiles`: nothing is stored, and the sidecar takes the whole sketch as it always did
    expect(Object.keys(r.store.document.features.at(-1)!).filter((k) => k.startsWith("region"))).toEqual([]);
  });

  it("revolve of named profiles stores them as an extrude does, holes and all", async () => {
    const r = rig(empty());
    await settle();
    const ring = async (profiles: unknown) => r.call("doc.apply", {
      label: "ring",
      ops: [
        { op: "sketch.create", as: "s", on: "XZ", entities: [
          { type: "rectangle", as: "p", corner: [10, 0], width: 10, height: 10 },
          { type: "circle", as: "hole", center: [15, 5], diameter: 4 },
        ] },
        { op: "feature.add", feature: { type: "revolve", sketch: "s", axis: "Z", profiles } },
      ],
    });
    const res = await ring([{ bounded: ["p"] }]);
    expect(code(res), JSON.stringify(res)).toBe("ok");
    const id = (n: string) => (res as Ok).result.sketches[0]!.entityIds[n]!;
    const rev = r.store.document.features.at(-1) as Extract<Feature, { type: "revolve" }>;
    expect(rev.regionEntities).toEqual([[id("p")]]);
    expect(rev.regionHoleEntities).toEqual([[[id("hole")]]]);
    expect(rev.regions).toHaveLength(1);
    // an area that is not there refuses by path, as on an extrude
    const none = await ring([{ at: [100, 100] }]);
    expect(code(none)).toBe("profileNotFound");
    if (!none.ok) expect(none.error.at?.path).toBe("ops[1].feature.profiles[0]");
  });

  it("will not remove an entity a revolve's profile is bounded by", async () => {
    const r = rig(empty());
    await settle();
    const res = await r.call("doc.apply", { label: "p", ops: [
      { op: "sketch.create", as: "s", on: "XZ", entities: [{ type: "rectangle", as: "b", corner: [10, 0], width: 4, height: 4 }] },
      { op: "feature.add", feature: { type: "revolve", sketch: "s", axis: "Z", profiles: [{ bounded: ["b"] }] } },
    ] });
    expect(code(res), JSON.stringify(res)).toBe("ok");
    const rep = (res as Ok).result.sketches[0]!;
    const gone = await r.call("doc.apply", { label: "x", ops: [{ op: "sketch.edit", id: rep.id, remove: { entities: [rep.entityIds.b!] } }] });
    expect(code(gone)).toBe("entityInUse");
  });
});

describe("a sketch on a face", () => {
  const boxDoc = (): CadDocument => ({ parameters: {}, features: [{ id: "f1", type: "box", length: 40, width: 30, height: 20, x: 0, y: 0, z: 10 } as Feature] });

  async function issueTop(r: Rig, fp: unknown = FP_TOP) {
    const q = await r.call("geom.query", { items: [{ kind: "face", body: "body1", sel: { kind: "face", by: "match", fp } }] });
    expect(q.ok).toBe(true);
  }

  it("follows its face: the anchor is a point the sidecar found ON it, the frame is the click's", async () => {
    const r = rig(boxDoc());
    await settle();
    await issueTop(r);
    const ref = { body: "body1", sel: { kind: "face", by: "match", fp: FP_TOP } };
    const { res, sk } = await make(r, [{ type: "circle", as: "c", center: [0, 0], diameter: 5 }], [], { face: ref });
    expect(code(res), JSON.stringify(res)).toBe("ok");
    expect(sk.face).toEqual({ kind: "face", by: "nearest", point: [12, 3, 20], body: "body1" });
    expect(sk.plane).toEqual({ origin: [0, 0, 20], normal: [0, 0, 1], xdir: [1, 0, 0] });
    const frame = (res as Ok).result.sketches[0]!.frame;
    expect(frame).toEqual({ origin: [0, 0, 20], xdir: [1, 0, 0], ydir: [0, 1, 0], normal: [0, 0, 1] });
    // the sidecar was asked for that point, for that one face
    expect((r.queries.at(-1)![0] as { onFace?: boolean }).onFace).toBe(true);
  });

  it("refuses a face this app never handed out, and a curved one", async () => {
    const r = rig(boxDoc());
    await settle();
    const made = { body: "body1", sel: { kind: "face", by: "match", fp: { ...FP_TOP, area: 999 } } };
    const { res } = await make(r, [{ type: "point", at: [0, 0] }], [], { face: made });
    expect(code(res)).toBe("unknownReference");
    await issueTop(r, FP_SIDE);
    const { res: curved } = await make(r, [{ type: "point", at: [0, 0] }], [], { face: { body: "body1", sel: { kind: "face", by: "match", fp: FP_SIDE } } });
    expect(code(curved)).toBe("notPlanar");
  });
});

describe("sketch.edit and sketch_read", () => {
  it("edits what it made for free, changes a dimension by its id, and reads back in its own spelling", async () => {
    const r = rig(empty());
    await settle();
    const { res, sk } = await make(r, [{ type: "rectangle", as: "base", corner: [0, 0], width: 40, height: 20 }], [{ type: "coincident", a: "base.bl", b: "origin" }]);
    expect(code(res)).toBe("ok");
    const rep = (res as Ok).result.sketches[0]!;
    const base = rep.entityIds.base!;
    const res2 = await r.call("doc.apply", { label: "hole", ops: [{
      op: "sketch.edit", id: sk.id,
      values: { [rep.dimensionIds["base.width"]!]: 50 },
      entities: [{ type: "circle", as: "hole", center: [10, 10], diameter: 4 }],
      constraints: [{ type: "distance", a: "hole.center", b: `${base}.left`, value: 8 }, { type: "distance", a: "hole.center", b: `${base}.bottom`, value: 6 }],
    }] });
    expect(code(res2), JSON.stringify(res2)).toBe("ok");
    expect((res2 as Ok).result.sketches[0]!.dof).toBe(0);
    const now = sketchOf(r.store, sk.id);
    expect(entity(now, base).width).toBeCloseTo(50, 6);
    const holeId = (res2 as Ok).result.sketches[0]!.entityIds.hole!;
    const hole = entity(now, holeId);
    near([hole.x, hole.y], [8, 6]);

    const read = await r.call("sketch.read", { id: sk.id });
    expect(code(read)).toBe("ok");
    const out = (read as { result: { dof: number; entities: { id: string; points?: Record<string, number[]> }[]; constraints: Record<string, unknown>[]; regions: { entities: string[]; holes: string[][] }[] } }).result;
    expect(out.dof).toBe(0);
    expect(out.entities.find((e) => e.id === base)!.points!.tr).toEqual([50, 20]);
    expect(out.constraints).toContainEqual(expect.objectContaining({ type: "coincident", a: `${base}.bl`, b: "origin" }));
    expect(out.constraints).toContainEqual(expect.objectContaining({ type: "distance", a: `${holeId}.center`, b: `${base}.left`, value: 8 }));
    expect(out.regions.find((g) => g.entities.includes(base))!.holes).toEqual([[holeId]]);
  });

  it("asks before editing the user's sketch, and refuses one open in the editor", async () => {
    const human: CadDocument = { parameters: {}, features: [{ id: "f1", type: "sketch", plane: "XY", entities: [{ id: "e0", type: "circle", x: 0, y: 0, radius: 3 }] } as Feature] };
    const r = rig(human);
    await settle();
    const res = await r.call("doc.apply", { label: "x", ops: [{ op: "sketch.edit", id: "f1", entities: [{ type: "point", at: [1, 1] }] }] });
    expect(code(res)).toBe("approvalRequired");
    r.store.openSketchId = () => "f1";
    const before = snapshot(r.store);
    const busy = await r.call("doc.apply", { label: "x", ops: [{ op: "sketch.edit", id: "f1", entities: [{ type: "point", at: [1, 1] }] }] });
    expect(code(busy)).toBe("userBusy");
    expect(snapshot(r.store)).toEqual(before);
  });

  it("a dimension of its own sketch that the user's parameter drives asks, as param.set on it does; its own parameter is free", async () => {
    const r = rig(empty());
    await settle();
    const { res, sk } = await make(r, [{ type: "rectangle", as: "base", corner: [0, 0], width: 40, height: 20 }], [{ type: "coincident", a: "base.bl", b: "origin" }]);
    expect(code(res)).toBe("ok");
    const rep = (res as Ok).result.sketches[0]!;
    const width = rep.dimensionIds["base.width"]!;
    const height = rep.dimensionIds["base.height"]!;
    // the agent's own expression on the height: an auto parameter, its own
    expect(code(await r.call("doc.apply", { label: "h", ops: [{ op: "sketch.edit", id: sk.id, values: { [height]: "hh=20" } }] }))).toBe("ok");
    expect(code(await r.call("doc.apply", { label: "h", ops: [{ op: "param.set", name: "hh", expr: 22 }] }))).toBe("ok");
    expect(code(await r.call("doc.apply", { label: "h", ops: [{ op: "sketch.edit", id: sk.id, values: { [height]: 24 } }] }))).toBe("ok");
    // the user names the width in the editor: `w` is THEIR parameter
    expect(r.store.setTargetExpr({ kind: "constraint", sketch: sk.id, constraint: width }, "w=40", "length")).toBeNull();
    await settle();
    expect(r.store.document.paramDefs!.w!.expr).toBe("40");
    const before = snapshot(r.store);
    expect(code(await r.call("doc.apply", { label: "w", ops: [{ op: "param.set", name: "w", expr: 50 }] }))).toBe("approvalRequired");
    expect(code(await r.call("doc.apply", { label: "w", ops: [{ op: "sketch.edit", id: sk.id, values: { [width]: 50 } }] }))).toBe("approvalRequired");
    expect(snapshot(r.store)).toEqual(before);
  });

  it("a dimension whose parameter of its own also drives the user's box asks, naming the box", async () => {
    const human: CadDocument = { parameters: {}, features: [{ id: "f1", type: "box", length: 40, width: 30, height: 20, x: 0, y: 0, z: 10 } as Feature] };
    const r = rig(human);
    await settle();
    const { res, sk } = await make(r, [{ type: "rectangle", as: "base", corner: [0, 0], width: 40, height: 20 }], [{ type: "coincident", a: "base.bl", b: "origin" }]);
    expect(code(res)).toBe("ok");
    const height = (res as Ok).result.sketches[0]!.dimensionIds["base.height"]!;
    expect(code(await r.call("doc.apply", { label: "h", ops: [{ op: "sketch.edit", id: sk.id, values: { [height]: "hh=20" } }] }))).toBe("ok");
    // the user's box height follows the agent's hh
    expect(r.store.setTargetExpr({ kind: "feature", feature: "f1", field: "height" }, "hh", "length")).toBeNull();
    await settle();
    const before = snapshot(r.store);
    const edit = await r.call("doc.apply", { label: "h", ops: [{ op: "sketch.edit", id: sk.id, values: { [height]: 24 } }] });
    expect(code(edit)).toBe("approvalRequired");
    expect((edit as { error: { details: { asking: string[] } } }).error.details.asking.join(" ")).toContain("which moves Box #1");
    const set = await r.call("doc.apply", { label: "h", ops: [{ op: "param.set", name: "hh", expr: 24 }] });
    expect(code(set)).toBe("approvalRequired");
    expect(snapshot(r.store)).toEqual(before);
  });

  it("will not remove an entity an extrude's profile is bounded by", async () => {
    const r = rig(empty());
    await settle();
    const res = await r.call("doc.apply", { label: "p", ops: [
      { op: "sketch.create", as: "s", on: "XY", entities: [{ type: "rectangle", as: "b", corner: [0, 0], width: 4, height: 4 }] },
      { op: "feature.add", feature: { type: "extrude", sketch: "s", profiles: "all", distance: 2 } },
    ] });
    expect(code(res), JSON.stringify(res)).toBe("ok");
    const rep = (res as Ok).result.sketches[0]!;
    const gone = await r.call("doc.apply", { label: "x", ops: [{ op: "sketch.edit", id: rep.id, remove: { entities: [rep.entityIds.b!] } }] });
    expect(code(gone)).toBe("entityInUse");
  });
});

describe("construction planes made with Midplane", () => {
  it("feature.set on its offset keeps `between`, and doc_read says what the offset means", async () => {
    const mid = { id: "f1", type: "datumPlane", plane: { origin: [0, 0, 5], normal: [0, 0, 1], xdir: [1, 0, 0] }, offset: 0,
      between: [{ plane: "XY" }, { plane: { origin: [0, 0, 10], normal: [0, 0, 1], xdir: [1, 0, 0] } }] } as unknown as Feature;
    const r = rig({ parameters: {}, features: [mid] });
    await settle();
    const res = await r.call("doc.apply", { label: "x", ops: [{ op: "feature.set", id: "f1", fields: { offset: 2 } }] });
    expect(code(res)).toBe("approvalRequired");
    // the user allows it (a saved "made by" overlay no longer makes it the agent's own: review M1)
    const id = (res as { error: { details: { approvalId: string } } }).error.details.approvalId;
    await agentState(r.deps).approvals.decide(id, "allow");
    const ok = await r.call("approval.wait", { id });
    expect(code(ok), JSON.stringify(ok)).toBe("ok");
    const r2 = r;
    const f = r2.store.document.features[0] as unknown as { between: unknown; offset: number };
    expect(f.offset).toBe(2);
    expect(f.between).toEqual((mid as unknown as { between: unknown }).between);
    const read = await r2.call("doc.read", { detail: "full" });
    expect(JSON.stringify(read)).toContain("off that halfway plane");
  });
});

// --- a redrawn sketch is a new feature, under a new id ---------------------------

describe("a sketch deleted and redrawn in one call", () => {
  // Every sketch goes amber, as a sketch on an ambiguous face does. The redrawn
  // sketch's amber is NEW (the user has a new feature with a problem), but when
  // it took the deleted sketch's id its diagnostic matched the deleted one's
  // exactly, and the answer told the agent nothing.
  const amber = (d: CadDocument): ResolveDiag[] => d.features.filter((f) => f.type === "sketch").map((f) => ({
    feature_id: f.id, kind: "face", resolved: 0, confidence: 0, lossy: false, code: "ambiguousReference",
    reason: "Sketch: this sketch's face reference no longer identifies one face. The sketch stayed at its saved position. Re-pick the face.",
  }));
  const circle = [{ type: "circle", as: "c", center: [0, 0], radius: 3 }];

  it("deleting a plane leaves the sketch on it where it was, no longer linked", async () => {
    const r = rig(empty());
    await settle();
    const made = await r.call("doc.apply", { label: "x", ops: [
      { op: "feature.add", as: "d", feature: { type: "datumPlane", from: "XY", offset: 12 } },
      { op: "sketch.create", as: "s", on: { datum: "d" }, entities: circle },
    ] });
    expect(code(made), JSON.stringify(made)).toBe("ok");
    const [d, s] = r.store.document.features as [Feature, Extract<Feature, { type: "sketch" }>];
    expect(s.planeId).toBe(d.id);
    expect(code(await r.call("doc.apply", { label: "y", ops: [{ op: "feature.delete", id: d.id }] }))).toBe("ok");
    const [after, ...rest] = r.store.document.features as Extract<Feature, { type: "sketch" }>[];
    expect(rest).toEqual([]);
    expect(after!.id).toBe(s.id);
    expect("planeId" in after!).toBe(false);
    expect(after!.plane).toMatchObject({ origin: [0, 0, 12] });
  });

  it("reports the redrawn sketch's diagnostic, and gives it an id of its own", async () => {
    const r = rig(empty(), amber);
    await settle();
    const first = await make(r, circle);
    expect(code(first.res)).toBe("ok");
    const oldId = first.sk.id;
    await settle();
    const res = await r.call("doc.apply", {
      label: "redraw",
      ops: [{ op: "feature.delete", id: oldId }, { op: "sketch.create", as: "s2", on: "XY", entities: circle }],
    });
    expect(code(res)).toBe("ok");
    const out = (res as { result: { created: { id: string }[]; build: { newDiagnostics: { feature_id: string | null; code: string | null }[] } } }).result;
    const newId = out.created[0]!.id;
    expect(newId).not.toBe(oldId);
    expect(out.build.newDiagnostics).toContainEqual(expect.objectContaining({ feature_id: newId, code: "ambiguousReference" }));
  });
});
