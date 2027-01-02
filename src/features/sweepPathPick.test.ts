// Sweep along picked body edges, picked IN the tool (Doug: "select existing
// non-planar geometry edges for a sweep the same way you can for a bevel or
// fillet ... the stiffening rib around the edge of the sanding disc dust
// extractor has compound curves").
//
// Before this the only way to an edge path was to Ctrl-click the edges BEFORE
// pressing Sweep, and nothing said so. Now Sweep offers "Edges of a body", and
// the Fillet edge picker takes the path: one click follows the edge's whole
// smooth run round a rim (tangentPath), Shift-click takes one edge, a click on
// a picked edge drops its run, Enter sweeps.
//
// The rim here is the kind Doug described: a rounded rectangle whose height
// rises and falls as it goes round (a saddle), cut into tangent edges at the
// corners, with the walls' vertical edges meeting it at every joint. The
// blend chain (tangentChain) stops at the first edge that leaves its plane,
// which is why a sweep needs its own walk; both walks are driven here.
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as THREE from "three";
import { FakeEl, installFakeDocument } from "../ui/fakeDom.testkit";
import { edgeSelectorFrom, type Vec3 } from "../viewport/edgeMatch";
import type { EdgeRef } from "../viewport/edgeLines";
import type { EdgeHit } from "../viewport/picking";
import type { BodyEdges } from "../viewport/edgeLines";
import type { DocumentStore } from "../document/store";
import type { Viewport } from "../viewport/viewport";
import type { Feature, Selector } from "../types";

installFakeDocument();
(globalThis as { window?: unknown }).window = { addEventListener() {}, removeEventListener() {} };
(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 1;
(globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = () => {};

const asked: { title: string; options: { value: string; label: string }[] }[] = [];
let answer: (title: string, options: { value: string; label: string }[]) => string | null = (_t, o) => o[0]?.value ?? null;
vi.mock("../ui/choice", () => ({
  choose: async (title: string, options: { value: string; label: string }[]) => {
    asked.push({ title, options });
    return answer(title, options);
  },
  chooseMulti: async () => null,
  isChoiceOpen: () => false,
}));
const prompts: (string | null)[] = [];
vi.mock("../ui/prompt", () => ({ setPrompt: (s: string | null) => prompts.push(s) }));

const { tangentChain, tangentPath } = await import("./tangentChain");
const { BlendInputEdges } = await import("./blendInputEdges");
const { EdgeFeatureTool } = await import("./edgeFeatureTool");
const { createFeatureStarters } = await import("./featureStarters");
const { t } = await import("../i18n");

type RawEdge = { id: string; points: Vec3[]; body: string };

/** The saddle rim: a 120 x 80 rounded rectangle (r15 corners) at height
 *  z = 40 + 6 (x/60)^2 - 4 (y/40)^2, so it is nowhere flat. 8 edges, each
 *  tangent to the next: 4 sides and 4 corner arcs, finely sampled. */
function saddleRim(): RawEdge[] {
  const z = (x: number, y: number) => 40 + 6 * (x / 60) ** 2 - 4 * (y / 40) ** 2;
  const at = (x: number, y: number): Vec3 => [x, y, z(x, y)];
  const side = (ax: number, ay: number, bx: number, by: number): Vec3[] =>
    Array.from({ length: 21 }, (_, i) => at(ax + ((bx - ax) * i) / 20, ay + ((by - ay) * i) / 20));
  const corner = (cx: number, cy: number, a0: number): Vec3[] =>
    Array.from({ length: 13 }, (_, i) => {
      const a = ((a0 + (90 * i) / 12) * Math.PI) / 180;
      return at(cx + 15 * Math.cos(a), cy + 15 * Math.sin(a));
    });
  return [
    { id: "s0", points: side(-45, -40, 45, -40), body: "b1" },
    { id: "c0", points: corner(45, -25, -90), body: "b1" },
    { id: "s1", points: side(60, -25, 60, 25), body: "b1" },
    { id: "c1", points: corner(45, 25, 0), body: "b1" },
    { id: "s2", points: side(45, 40, -45, 40), body: "b1" },
    { id: "c2", points: corner(-45, 25, 90), body: "b1" },
    { id: "s3", points: side(-60, 25, -60, -25), body: "b1" },
    { id: "c3", points: corner(-45, -25, 180), body: "b1" },
  ];
}

/** The walls: a vertical edge down from every joint of the rim. They meet the
 *  rim end to end, square to it, so they must never join the path. */
function walls(rim: RawEdge[]): RawEdge[] {
  return rim.map((e, i) => {
    const p = e.points[0]!;
    return { id: `w${i}`, points: [[p[0], p[1], 0], [p[0], p[1], p[2]]], body: "b1" };
  });
}

function refs(edges: RawEdge[]) {
  return new BlendInputEdges(edges);
}

describe("tangentPath: one click follows a rim that leaves every plane", () => {
  it("walks the whole closed saddle rim and none of the walls", () => {
    const rim = saddleRim();
    const input = refs([...walls(rim), ...rim]);
    const start = input.refs.find((r) => r.id === "s1")!;
    const path = tangentPath(start, input.refs, input.diag).map((r) => r.id);
    expect(path.sort()).toEqual(rim.map((e) => e.id).sort());
    // and in PATH order: each edge meets the next end to end
    const ordered = tangentPath(start, input.refs, input.diag);
    for (let i = 0; i + 1 < ordered.length; i++) {
      const a = ordered[i]!.points;
      const b = ordered[i + 1]!.points;
      const ends = (p: readonly Vec3[]) => [p[0]!, p[p.length - 1]!];
      const gap = Math.min(...ends(a).flatMap((x) => ends(b).map((y) => Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]))));
      expect(gap, `${ordered[i]!.id} -> ${ordered[i + 1]!.id}`).toBeLessThan(1e-6);
    }
  });

  it("is what a blend chain cannot do: the fillet walk stops where the rim leaves its plane", () => {
    const rim = saddleRim();
    const input = refs([...walls(rim), ...rim]);
    const start = input.refs.find((r) => r.id === "c0")!;
    const blend = tangentChain(start, input.refs, input.diag);
    expect(blend.length, "the plane guard is right for a blend, and wrong for a 3D path").toBeLessThan(rim.length);
    expect(tangentPath(start, input.refs, input.diag).length).toBe(rim.length);
  });

  it("an open run stops at a sharp corner, and goes both ways from the clicked edge", () => {
    // three tangent edges in a gentle 3D curve, then a square turn
    const a: RawEdge = { id: "a", points: [[0, 0, 0], [5, 0, 0.2], [10, 0, 0.8]], body: "b1" };
    const b: RawEdge = { id: "b", points: [[10, 0, 0.8], [15, 0.1, 1.8], [20, 0.4, 3.2]], body: "b1" };
    const c: RawEdge = { id: "c", points: [[20, 0.4, 3.2], [25, 0.9, 5.0], [30, 1.6, 7.2]], body: "b1" };
    const square: RawEdge = { id: "sq", points: [[30, 1.6, 7.2], [30, 20, 7.2]], body: "b1" };
    const input = refs([a, b, c, square]);
    const mid = input.refs.find((r) => r.id === "b")!;
    expect(tangentPath(mid, input.refs, input.diag).map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("does not branch: at a joint with two smooth ways on it takes the straighter one", () => {
    const a: RawEdge = { id: "a", points: [[0, 0, 0], [10, 0, 0]], body: "b1" };
    const straight: RawEdge = { id: "on", points: [[10, 0, 0], [20, 0, 0.1]], body: "b1" };
    const bent: RawEdge = { id: "off", points: [[10, 0, 0], [20, 1.5, 0]], body: "b1" }; // 8.5 degrees
    const input = refs([a, bent, straight]);
    const start = input.refs.find((r) => r.id === "a")!;
    expect(tangentPath(start, input.refs, input.diag).map((r) => r.id)).toEqual(["a", "on"]);
  });

  it("stays on the clicked body where a lid sits on the rim, and never turns back", () => {
    // Two bodies, one rim: each has its own copy of every rim edge. An
    // unsigned tangent test scored the lid's copy of the edge just walked as
    // a perfect way on, and the run doubled back onto the lid.
    const box = saddleRim();
    const lid = box.map((e) => ({ ...e, id: `lid-${e.id}`, body: "b2" }));
    const input = refs([...box, ...lid]);
    const start = input.refs.find((r) => r.id === "s1")!;
    const path = tangentPath(start, input.refs, input.diag).map((r) => r.id);
    expect(path).toHaveLength(8);
    expect(new Set(path)).toEqual(new Set(box.map((e) => e.id)));
  });

  it("does not care which way each edge was drawn", () => {
    // OCCT orients a body's edges by its faces, not by the rim: half of them
    // run against the walk. Every edge still has to join, in order.
    const rim = saddleRim().map((e, i) => (i % 2 ? { ...e, points: [...e.points].reverse() } : e));
    const input = refs(rim);
    const start = input.refs.find((r) => r.id === "s0")!;
    const path = tangentPath(start, input.refs, input.diag).map((r) => r.id);
    expect(path).toHaveLength(8);
    const at = path.indexOf("s0");
    expect([...path.slice(at), ...path.slice(0, at)]).toEqual(
      ["s0", "c0", "s1", "c1", "s2", "c2", "s3", "c3"]);
  });

  it("a circle in two halves is two edges, not one edge and its twin", () => {
    // Same two ends, opposite middles: the second half is the rest of the
    // rim, and must not be taken for a copy of the first.
    const half = (a0: number): Vec3[] =>
      Array.from({ length: 49 }, (_, i) => {
        const a = ((a0 + (180 * i) / 48) * Math.PI) / 180;
        return [20 * Math.cos(a), 20 * Math.sin(a), 5 + 3 * Math.cos(2 * a)];
      });
    const input = refs([
      { id: "top", points: half(0), body: "b1" },
      { id: "bottom", points: half(180), body: "b1" },
    ]);
    const start = input.refs.find((r) => r.id === "top")!;
    expect(tangentPath(start, input.refs, input.diag).map((r) => r.id).sort()).toEqual(["bottom", "top"]);
  });
});

// --- the tool -----------------------------------------------------------------

type Resolve = (items: { kind: string; body: string; sel: Selector }[]) => unknown[];
function toolHarness(opts: { features?: Partial<Feature>[]; query?: boolean; resolve?: Resolve } = {}) {
  const rim = saddleRim();
  const all = [...walls(rim), ...rim];
  const handlers: Record<string, (e: unknown) => void> = {};
  const keys: Record<string, (e: unknown) => void> = {};
  (globalThis as { window?: unknown }).window = {
    addEventListener: (type: string, cb: (e: unknown) => void) => (keys[type] = cb),
    removeEventListener() {},
  };
  const previews: (Feature | null)[] = [];
  const added: Feature[] = [];
  const replaced: { id: string; f: Feature }[] = [];
  let buildCb: ((s: unknown) => void) | null = null;
  const state = { epoch: 0 };
  const store = {
    document: { features: opts.features ?? [], parameters: [] },
    buildState: { result: null },
    get buildEpoch() { return state.epoch; },
    nextId: () => "sw1",
    isParamBound: () => false,
    setPreview: (f: Feature | null) => previews.push(f),
    setEditPreview: (f: Feature | null) => previews.push(f),
    beginEditPreview() {},
    endEditPreview() {},
    addFeature: (f: Feature) => added.push(f),
    replaceFeature: (id: string, f: Feature) => replaced.push({ id, f }),
    onBuild: (fn: (s: unknown) => void) => {
      buildCb = fn;
      fn({ building: false, result: null });
      return () => {};
    },
    // the sidecar's `query` op, standing in: every click comes back as a
    // by:"match" reference carrying the clicked point as its midpoint
    ...(opts.query
      ? {
          queryReferences: (items: { body: string; sel: Selector }[]) =>
            Promise.resolve(items.map((it) => ({
              ok: true,
              entities: [{ body: it.body, sel: { kind: "edge", by: "match", fp: { mid: (it.sel as { point: Vec3 }).point } } }],
            }))),
        }
      : {}),
    // or the `query` op resolving SAVED references on the rolled-back model
    ...(opts.resolve
      ? { queryReferences: (items: { kind: string; body: string; sel: Selector }[]) => Promise.resolve(opts.resolve!(items)) }
      : {}),
  } as unknown as DocumentStore;
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 0, 200);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  let target = "s1"; // the edge the next click lands on
  const viewport = {
    camera,
    domElement: {
      style: { cursor: "" },
      clientWidth: 800,
      clientHeight: 600,
      addEventListener: (type: string, cb: (e: unknown) => void) => (handlers[type] = cb),
      removeEventListener() {},
    },
    suspendPicking: false,
    clearHover() {}, requestRender() {}, addToScene() {}, removeFromScene() {}, addEdgeOverlay() {},
    selectedEdgeSelectors: () => [],
    visibleEdgeLines: () => all,
    // ghosts are hit-tested on screen: put every point far from the click
    projectToScreen: () => ({ x: 5000, y: 5000 }),
    pixelWorldSize: () => 1,
    rayFrom: () => new THREE.Ray(new THREE.Vector3(0, 0, 200), new THREE.Vector3(0, 0, -1)),
    pickEdgeOn: (_x: number, _y: number, input: BodyEdges[]): EdgeHit | null => {
      const edge = input.flatMap((d) => d.refs).find((r: EdgeRef) => r.id === target);
      return edge ? { kind: "edge", edge, selector: edgeSelectorFrom(edge as unknown as RawEdge)! } : null;
    },
  } as unknown as Viewport;
  const tool = new EdgeFeatureTool(viewport, store);
  const press = (on: string | null, shiftKey = false) => {
    target = on ?? "";
    const ev = { button: 0, clientX: 10, clientY: 10, shiftKey, preventDefault() {}, stopImmediatePropagation() {} };
    handlers["pointerdown"]?.(ev);
    handlers["pointerup"]?.(ev);
  };
  const key = (k: string) => keys["keydown"]?.({ key: k, preventDefault() {} });
  const ghosts = () => (tool as unknown as { ghosts: { mid: Vec3; chain: number }[] }).ghosts;
  const settleRollback = () => {
    state.epoch++;
    buildCb?.({ building: false, result: { featureErrors: [] } });
  };
  return { tool, rim, press, key, ghosts, previews, added, replaced, settleRollback };
}

// what the Sweep button hands the picker for edges of a body (featureStarters)
const BASE = { type: "sweep" as const, profile: "prof", operation: "join" as const, joinTouchingOnly: true as const };
const OP_ORDER = (o: { value: string }[]) => o.map((x) => x.value);
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("Sweep path picker (the Fillet edge picker, sweep kind)", () => {
  beforeEach(() => {
    prompts.length = 0;
    asked.length = 0;
    answer = (_t, o) => o[0]?.value ?? null;
  });

  it("one click on the rim previews a sweep along all 8 rim edges, and Enter commits it", async () => {
    const h = toolHarness({ query: true });
    h.tool.start("sweep", () => {}, BASE);
    expect(prompts.at(-1)).toBe(t("feature.edge.pick.sweep"));
    h.press("s1");
    expect(h.ghosts().length).toBe(8);
    const preview = h.previews.at(-1) as Extract<Feature, { type: "sweep" }>;
    expect(preview, "a rib on the body previews joined").toMatchObject({ id: "sw1", type: "sweep", profile: "prof", operation: "join" });
    expect(preview.pathEdges?.length).toBe(8);
    expect(preview.pathEdges!.every((s) => s.kind === "edge" && s.by === "nearest" && s.body === "b1")).toBe(true);
    expect(prompts.at(-1)).toBe(t("feature.edge.members.creating.sweep", { count: 8 }));
    h.key("Enter");
    await flush();
    expect(asked.map((a) => a.title)).toEqual([t("feature.edge.sweepOpTitle")]);
    expect(OP_ORDER(asked[0]!.options), "Join first, so Enter joins the rib to the part").toEqual(["join", "cut", "new"]);
    expect(h.added.length).toBe(1);
    const sw = h.added[0] as Extract<Feature, { type: "sweep" }>;
    expect(sw).toMatchObject({ ...BASE, id: "sw1", operation: "join", joinTouchingOnly: true });
    expect(sw.pathEdges!.length).toBe(8);
    expect(sw.pathEdges!.every((s) => s.by === "match"), "a click must be stored as an edge reference, never a point").toBe(true);
    expect("path" in sw, "an edge path names no sketch").toBe(false);
    expect(h.tool.active).toBe(false);
  });

  it("the operation answered is the one saved: Cut", async () => {
    const h = toolHarness();
    h.tool.start("sweep", () => {}, BASE);
    h.press("s1");
    answer = () => "cut";
    h.key("Enter");
    await flush();
    expect(h.added.length).toBe(1);
    expect(h.added[0]).toMatchObject({ type: "sweep", operation: "cut" });
  });

  it("closing the operation question goes back to picking, with the edges kept", async () => {
    const h = toolHarness();
    h.tool.start("sweep", () => {}, BASE);
    h.press("s1");
    answer = () => null;
    h.key("Enter");
    await flush();
    expect(h.added.length).toBe(0);
    expect(h.tool.active).toBe(true);
    expect(h.ghosts().length).toBe(8);
    answer = (_t, o) => o[0]?.value ?? null;
    h.key("Enter");
    await flush();
    expect(h.added[0]).toMatchObject({ type: "sweep", operation: "join" });
  });

  it("Shift-click takes just the clicked edge, not its run", () => {
    const h = toolHarness();
    h.tool.start("sweep", () => {}, BASE);
    h.press("c2", true);
    expect(h.ghosts().length).toBe(1);
    const sw = h.previews.at(-1) as Extract<Feature, { type: "sweep" }>;
    expect(sw.pathEdges?.length).toBe(1);
  });

  it("a click on a picked edge drops its whole run, and the preview goes with it", () => {
    const h = toolHarness();
    h.tool.start("sweep", () => {}, BASE);
    h.press("s1");
    expect(h.ghosts().length).toBe(8);
    // hit the ghost itself: the ghost hit test projects to the click point
    (h.tool as unknown as { ghostAt: () => unknown }).ghostAt = () => h.ghosts()[0];
    h.press(null);
    expect(h.ghosts().length).toBe(0);
    expect(h.previews.at(-1)).toBeNull();
    expect(prompts.at(-1)).toBe(t("feature.edge.noEdges"));
  });

  it("Enter with nothing picked keeps the tool open, Esc cancels and adds nothing", () => {
    const h = toolHarness();
    h.tool.start("sweep", () => {}, BASE);
    h.key("Enter");
    expect(h.tool.active).toBe(true);
    expect(h.added.length).toBe(0);
    h.key("Escape");
    expect(h.tool.active).toBe(false);
    expect(h.added.length).toBe(0);
  });

  it("re-opens a sweep along edges with its path picked, and replaces it in place", async () => {
    const rim = saddleRim();
    const pathEdges = rim.slice(0, 3).map((e) => edgeSelectorFrom(e)!) as Selector[];
    const saved = { id: "sw7", ...BASE, operation: "join" as const, pathEdges };
    const h = toolHarness({ features: [saved] });
    expect(h.tool.startEdit("sw7", () => {})).toBe(true);
    h.settleRollback();
    expect(h.ghosts().length).toBe(3);
    expect(prompts.at(-1)).toBe(t("feature.edge.editPrompt.sweep"));
    h.press("s2", true); // one more edge, on its own
    h.key("Enter");
    await flush();
    expect(h.replaced.length).toBe(1);
    expect(h.replaced[0]!.id).toBe("sw7");
    expect(h.replaced[0]!.f).toMatchObject({ id: "sw7", type: "sweep", profile: "prof", operation: "join" });
    expect((h.replaced[0]!.f as { pathEdges: Selector[] }).pathEdges.length).toBe(4);
  });

  it("re-opening an older New Body sweep offers New first, and switches it to Join in place", async () => {
    const rim = saddleRim();
    const pathEdges = rim.map((e) => edgeSelectorFrom(e)!) as Selector[];
    const saved = { id: "sw8", ...BASE, operation: "new" as const, pathEdges };
    const h = toolHarness({ features: [saved] });
    expect(h.tool.startEdit("sw8", () => {})).toBe(true);
    h.settleRollback();
    answer = (_t, o) => {
      expect(OP_ORDER(o), "the saved operation comes first, so Enter keeps it").toEqual(["new", "join", "cut"]);
      return "join";
    };
    h.key("Enter");
    await flush();
    expect(h.replaced.length).toBe(1);
    expect(h.replaced[0]!.f).toMatchObject({ id: "sw8", operation: "join", joinTouchingOnly: true });
    expect((h.replaced[0]!.f as { pathEdges: Selector[] }).pathEdges.length).toBe(8);
  });

  it("re-opened after an upstream edit moved the rim, shows the path the sweep follows", async () => {
    // Saved before the box grew 10 mm: every fingerprint's midpoint is 10 mm
    // above the rim now on screen, and the rim is curved, so the saved
    // midpoints alone find none of it. The sidecar resolves each reference on
    // the rolled-back model, as the build does, and says where it landed.
    const rim = saddleRim();
    const midOf = (e: RawEdge) => e.points[Math.floor(e.points.length / 2)]!;
    const stale = rim.map((e) => {
      const m = midOf(e);
      return { kind: "edge", by: "match", body: "b1", fp: { curve: "bspline", mid: [m[0], m[1], m[2] + 10], length: 1 } };
    }) as unknown as Selector[];
    const saved = { id: "sw7", ...BASE, pathEdges: stale };

    const blind = toolHarness({ features: [saved] });
    expect(blind.tool.startEdit("sw7", () => {})).toBe(true);
    blind.settleRollback();
    await flush();
    expect(blind.ghosts().length, "from the saved midpoints alone").toBe(0);
    blind.key("Escape");

    const asked: number[] = [];
    const h = toolHarness({
      features: [saved],
      resolve: (items) => items.map((it, index) => {
        asked.push(index);
        const m = (it.sel as unknown as { fp: { mid: Vec3 } }).fp.mid;
        return { index, ok: true, count: 1, entities: [{ body: it.body, sel: { kind: "edge", by: "match", fp: { mid: [m[0], m[1], m[2] - 10] } } }] };
      }),
    });
    expect(h.tool.startEdit("sw7", () => {})).toBe(true);
    h.settleRollback();
    await flush();
    expect(asked.length, "every unseen pick is asked about").toBe(8);
    expect(h.ghosts().length, "the whole rim is drawn as the path").toBe(8);
    const rimMids = rim.map(midOf);
    for (const g of h.ghosts())
      expect(rimMids.some((m) => Math.hypot(m[0] - g.mid[0], m[1] - g.mid[1], m[2] - g.mid[2]) < 0.5)).toBe(true);
    // the saved references are kept as they are: the build refreshes them
    h.key("Enter");
    await flush();
    const out = (h.replaced.at(-1)!.f as { pathEdges: Selector[] }).pathEdges;
    expect(out).toHaveLength(8);
    expect(new Set(out)).toEqual(new Set(stale));
  });

  it("Enter with nothing changed commits the path in the order it was saved", async () => {
    // Half the picks are placed at once (their midpoint is on screen), half
    // not (stale, nothing to ask): placing them must not reorder the saved
    // path, which would make a no-change Enter a different document.
    const rim = saddleRim();
    const saved = rim.map((e, i) => {
      if (i % 2 === 0) return edgeSelectorFrom(e)!;
      const m = e.points[Math.floor(e.points.length / 2)]!;
      return { kind: "edge", by: "match", body: "b1", fp: { curve: "bspline", mid: [m[0], m[1], m[2] + 10], length: 1 } };
    }) as unknown as Selector[];
    const h = toolHarness({ features: [{ id: "sw7", ...BASE, pathEdges: saved }] });
    expect(h.tool.startEdit("sw7", () => {})).toBe(true);
    h.settleRollback();
    await flush();
    expect(h.ghosts().length).toBe(4);
    h.key("Enter");
    await flush();
    expect((h.replaced.at(-1)!.f as { pathEdges: Selector[] }).pathEdges).toEqual(saved);
  });

  it("leaves a sketch-path or helix sweep to the inspector", () => {
    const h = toolHarness({ features: [
      { id: "a", ...BASE, path: "p" },
      { id: "b", ...BASE, path: "p", helixCircle: "c1", pitch: 1, turns: 3 },
    ] as Partial<Feature>[] });
    expect(h.tool.startEdit("a", () => {})).toBe(false);
    expect(h.tool.startEdit("b", () => {})).toBe(false);
    expect(h.tool.active).toBe(false);
  });
});

// --- the Sweep button -----------------------------------------------------------

// The one area selected before Sweep is pressed, and what every sweep made
// from it stores (the area's point and the curves around it, as an Extrude's).
const PICKED = { interior3D: { x: 1, y: 2, z: 0 }, region: { entityIds: ["c1"], holeEntityIds: [["c2"]] } };
const AREAS = { regions: [[1, 2, 0]], regionEntities: [["c1"]], regionHoleEntities: [[["c2"]]] };

function starter(opts: { sketches: string[]; edges: boolean; preselected?: Selector[] }) {
  const added: Feature[] = [];
  const started: unknown[][] = [];
  const status: string[] = [];
  const deps = {
    store: {
      nextId: () => "f9",
      addFeature: (f: Feature) => added.push(f),
      document: { features: opts.sketches.map((id) => ({ id, type: "sketch", plane: "XY", entities: [] })), parameters: {} },
      buildState: { result: { bodies: [{ id: "body1", name: "Body1" }] } },
    },
    viewport: {
      selectedEdgeSelectors: () => opts.preselected ?? [],
      visibleEdgeLines: () => (opts.edges ? [{ id: "e0", body: "body1", points: [[0, 0, 0], [1, 0, 0]] }] : []),
      clearSelection() {},
    },
    overlay: { selectedRegions: () => [{ sketchId: opts.sketches[0], ...PICKED }], regions: [] },
    edgeFeature: { start: (...a: unknown[]) => started.push(a) },
    toolBusy: () => false,
    hasBody: () => true,
    setStatus: (text: string) => status.push(text),
    selectFeature() {},
    refreshInspector() {},
    noteCommitted() {},
  };
  return { starters: createFeatureStarters(deps as never), added, started, status };
}

describe("the Sweep button offers body edges for the path", () => {
  beforeEach(() => {
    asked.length = 0;
    answer = (_t, o) => o[0]?.value ?? null;
  });

  it("asks what to sweep along, sketches first so Enter does what it did, edges after", async () => {
    const s = starter({ sketches: ["prof", "path"], edges: true });
    answer = (_t, o) => o[o.length - 1]?.value ?? null;
    await s.starters.startSweep();
    expect(asked.map((a) => a.title)).toEqual([t("feature.starters.sweep.pickPathOrEdges")]);
    expect(asked[0]!.options.map((o) => o.label)).toEqual([
      t("feature.starters.sweep.sketchLabel", { n: 2 }),
      t("feature.starters.sweep.bodyEdges"),
    ]);
    expect(s.added).toEqual([]);
    expect(s.started.length).toBe(1);
    expect(s.started[0]![0]).toBe("sweep");
    expect(s.started[0]![2], "edges of a body default to Join").toEqual({ type: "sweep", profile: "prof", ...AREAS, operation: "join", joinTouchingOnly: true });
  });

  it("Enter on the question (the first option) builds the same sketch-path sweep as before", async () => {
    const s = starter({ sketches: ["prof", "path"], edges: true });
    await s.starters.startSweep();
    expect(s.started).toEqual([]);
    expect(s.added).toEqual([{ id: "f9", type: "sweep", profile: "prof", ...AREAS, path: "path", operation: "new", joinTouchingOnly: true }]);
  });

  it("with no other sketch, goes straight to picking edges instead of refusing", async () => {
    const s = starter({ sketches: ["prof"], edges: true });
    await s.starters.startSweep();
    expect(asked).toEqual([]);
    expect(s.status).toEqual([]);
    expect(s.started.length).toBe(1);
  });

  it("edges selected before Sweep still sweep at once, with no question", async () => {
    const pre = [{ kind: "edge", by: "nearest", point: [0, 0, 5], body: "body1" }] as Selector[];
    const s = starter({ sketches: ["prof", "path"], edges: true, preselected: pre });
    await s.starters.startSweep();
    expect(asked).toEqual([]);
    expect(s.started).toEqual([]);
    expect(s.added, "no question asked, so the New Body it always made").toEqual([{ id: "f9", type: "sweep", profile: "prof", ...AREAS, pathEdges: pre, operation: "new", joinTouchingOnly: true }]);
  });

  it("with no body edges on screen nothing changes: one sketch is used, none refuses", async () => {
    const one = starter({ sketches: ["prof", "path"], edges: false });
    await one.starters.startSweep();
    expect(asked).toEqual([]);
    expect(one.added[0]).toMatchObject({ type: "sweep", path: "path" });
    const none = starter({ sketches: ["prof"], edges: false });
    await none.starters.startSweep();
    expect(none.status).toEqual([t("feature.starters.sweep.needsPath")]);
  });
});

void FakeEl;
