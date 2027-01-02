// Plane at Angle and Plane Normal to Edge. Doug: "Is there a way to create a
// datum plane perpendicular to another datum plane? I have a surface at an
// angle that I want to create a sketch perpendicular to." GH #64 asked for the
// angle plane and a plane normal to a path, as more plane types.
//
// Entered where the user enters: the ribbon's buttons run
// starters.createPlaneAtAngle / createPlaneNormal (main.ts handleAction
// "plane-angle" / "plane-normal", held by ribbonActions.test.ts), then clicks
// on the canvas and keys on the window. Real: the featureStarters entry
// points, both picks' canvas and key handlers, lineUnderCursor, a
// DocumentStore, the sketch entity resolution. Faked: the viewport's raycasts
// and the overlay's curve hit test (each test says what is under the cursor),
// and the sidecar: its reference query answers with a fingerprint the test
// writes, and its rebuild answers nothing, so every plane is read off the
// document.
//
// What is NOT covered here: where the sidecar puts the plane after an upstream
// edit. That is sidecar/test_plane_angle_normal.py, against the real builder.
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as THREE from "three";
import { installFakeDocument } from "../ui/fakeDom.testkit";
import type { CadDocument, Feature, RebuildReply, Selector } from "../types";
import type { GeometryBackend } from "../geometry/client";

installFakeDocument();
let frames: (() => void)[] = [];
const flushFrame = () => { const due = frames; frames = []; for (const f of due) f(); };
(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (cb: () => void) => { frames.push(cb); return frames.length; };
(globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = () => {};
const keyListeners: ((e: unknown) => void)[] = [];
(globalThis as { window?: unknown }).window = {
  addEventListener: (type: string, fn: (e: unknown) => void) => { if (type === "keydown") keyListeners.push(fn); },
  removeEventListener: (type: string, fn: (e: unknown) => void) => {
    const i = keyListeners.indexOf(fn);
    if (type === "keydown" && i >= 0) keyListeners.splice(i, 1);
  },
};

const toasts: string[] = [];
vi.mock("../ui/toast", () => ({ toast: (m: string) => { toasts.push(m); } }));
const prompts: string[] = [];
vi.mock("../ui/prompt", () => ({ setPrompt: (p: string | null) => { if (p) prompts.push(p); } }));

const { DocumentStore } = await import("../document/store");
const { createFeatureStarters } = await import("./featureStarters");
const { SketchPlane } = await import("../sketch/plane");
const { resolveEntities } = await import("../sketch/resolve");
const { planeOf } = await import("../document/planeOf");
const { FEATURE_NUM_FIELDS } = await import("../document/numFields");
const { isInspectorEditable } = await import("../ui/inspector");
const { t } = await import("../i18n");

type Datum = Extract<Feature, { type: "datumPlane" }>;
type V = [number, number, number];

function stubBackend(): GeometryBackend {
  return {
    async rebuild(): Promise<RebuildReply> { return { ok: false, error: { message: "stub" } }; },
    async init() {},
    onStatus() { return () => {}; },
    connected: true,
  } as unknown as GeometryBackend;
}

/** An oblique view, so no sketch plane projects edge-on: world to screen px. */
const project = (w: { x: number; y: number; z: number }) => ({ x: w.x + 0.3 * w.z, y: w.y + 0.7 * w.z });

/** A body edge as the viewport hands it over. */
function edgeRef(points: V[], body = "body1") {
  return { id: "edge-1", body, points, draw: {}, slot: 0 } as never;
}

/** What the cursor is over: a sketch point, a body corner (an end of an edge),
 *  a sketch curve, a body edge, a body face (its
 *  plane and anchor), a construction plane quad, a base plane. */
interface Under {
  point?: { sketch: string; entity: string; point: number; world: V };
  corner?: { at: V; edge: unknown };
  curve?: { sketch: string; entity: string };
  edge?: unknown;
  face?: { plane: unknown; anchor: unknown };
  datum?: string;
  base?: string;
  at?: { x: number; y: number };
}

function world(doc: CadDocument) {
  const store = new DocumentStore(stubBackend(), doc);
  const selected: (string | null)[] = [];
  const noted: (string | null)[] = [];
  let under: Under = {};
  let busy = false;
  const queries: unknown[] = [];
  let answer: ((sel: Selector) => Selector) | null = (sel) => sel;
  (store as unknown as { queryReferences: unknown }).queryReferences = (items: { body: string; sel: Selector }[]) => {
    queries.push(items);
    const sel = answer?.(items[0]!.sel);
    return Promise.resolve([sel ? { index: 0, ok: true, count: 1, entities: [{ body: items[0]!.body, sel }] } : { index: 0, ok: false, count: 0, entities: [], error: "no" }]);
  };
  const canvasDown: ((e: unknown) => void)[] = [];
  const viewport = {
    suspendPicking: false,
    showAllPlanes() {},
    hoverPlane() {},
    hoverDatum() {},
    hoverFaceAt() {},
    hoverEdge() {},
    clearHover() {},
    pickFacePlane: () => under.face?.plane ?? null,
    faceAnchor: () => under.face?.anchor ?? null,
    datumHitAt: () => (under.datum ? { id: under.datum, distance: 10 } : null),
    basePlaneHitAt: () => (under.base ? { plane: under.base, distance: 20 } : null),
    pickPlane: () => under.base ?? null,
    pickEntity: () => (under.edge ? { kind: "edge", edge: under.edge, selector: { kind: "edge", by: "nearest", point: [0, 0, 0] } } : null),
    behindSurfaceAt: () => () => false,
    projectToScreen: project,
    pickVertexAt: () => (under.corner ? { point: new THREE.Vector3(...under.corner.at), edges: [under.corner.edge] } : null),
    pixelWorldSize: () => 1,
    camera: {},
    rayFrom: () => ({ ray: {} }),
  };
  const overlay = {
    committedCurveAt: () => (under.curve ? { sketchId: under.curve.sketch, entityId: under.curve.entity } : null),
    committedRegionAtRay: () => null,
    sketchEntity: (d: CadDocument, sketchId: string, entityId: string) => {
      const f = d.features.find((x) => x.id === sketchId);
      if (f?.type !== "sketch") return null;
      const entity = resolveEntities(f, d.parameters).find((e) => e.id === entityId);
      return entity ? { entity, plane: new SketchPlane(planeOf(f, undefined, d.features)) } : null;
    },
    committedPointAt: () => (under.point
      ? { sketchId: under.point.sketch, entityId: under.point.entity, point: under.point.point, world: new THREE.Vector3(...under.point.world) } : null),
    setSnap() {},
    setSnapScale() {},
    linkSketchEntities() {},
    setLinkHighlight() {},
  };
  const starters = createFeatureStarters({
    store,
    viewport,
    overlay,
    sketch: { enter() {}, setTool() {} },
    planeOffset: { active: false },
    canvas: {
      addEventListener: (type: string, fn: (e: unknown) => void) => { if (type === "pointerdown") canvasDown.push(fn); },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        if (type === "pointerdown") canvasDown.splice(canvasDown.indexOf(fn), 1);
      },
    },
    toolBusy: () => busy,
    hasBody: () => true,
    setStatus: () => {},
    selectFeature: (id: string | null) => { selected.push(id); },
    refreshInspector: () => {},
    noteCommitted: (id: string | null) => { noted.push(id); },
    isSketchConsumed: () => false,
    getSelectedFeature: () => null,
    setPlanePick: (v: boolean) => { busy = v; },
  } as never);

  /** A click on the canvas, then the frame the pick runs its result on, then
   *  the sidecar's answer to any reference query, then its frame. */
  const click = async (u: Under) => {
    under = u;
    expect(canvasDown.length, "no pick is waiting for a click").toBe(1);
    const at = u.at ?? { x: 1, y: 1 };
    canvasDown[0]!({ button: 0, clientX: at.x, clientY: at.y, preventDefault() {}, stopImmediatePropagation() {} });
    flushFrame();
    await new Promise((r) => setTimeout(r, 0));
    flushFrame();
  };
  const key = async (k: string) => {
    expect(keyListeners.length, "no pick is listening for keys").toBe(1);
    keyListeners[0]!({ key: k, preventDefault() {}, stopImmediatePropagation() {} });
    flushFrame();
    await new Promise((r) => setTimeout(r, 0));
  };
  const datums = () => store.document.features.filter((f): f is Datum => f.type === "datumPlane");
  return {
    store, selected, noted, starters, click, key, datums, queries,
    waiting: () => canvasDown.length,
    busy: () => busy,
    answerWith: (fn: ((sel: Selector) => Selector) | null) => { answer = fn; },
  };
}

const dot = (a: readonly number[], b: readonly number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
const distToPlane = (p: V, pl: { origin: number[]; normal: number[] }) =>
  Math.abs(dot([p[0] - pl.origin[0]!, p[1] - pl.origin[1]!, p[2] - pl.origin[2]!], pl.normal));
const cache = (d: Datum) => d.plane as { origin: V; normal: V; xdir: V };
/** A plane's numbers to 1e-9, and -0 as 0. */
const round = (p: { origin: V; normal: V; xdir: V }) => {
  const r = (v: V) => v.map((x) => Math.round(x * 1e9) / 1e9 + 0);
  return { origin: r(p.origin), normal: r(p.normal), xdir: r(p.xdir) };
};

/** Doug's model reduced to what the picks see: the sloped face of a wedge
 *  (rising toward -X at 1 in 2, normal (1, 0, 2)/sqrt5), its lower edge along
 *  Y at x = 40, z = 10, and an offset plane 5 mm off the slope with a sketch
 *  holding one line on it. */
const SQ5 = Math.sqrt(5);
const SLOPE_N: V = [1 / SQ5, 0, 2 / SQ5];
const SLOPE = { origin: [SLOPE_N[0] * 60 / SQ5, 0, SLOPE_N[2] * 60 / SQ5] as V, normal: SLOPE_N, xdir: [0, 1, 0] as V };
const SLOPE_ANCHOR = { kind: "face", by: "nearest", point: [20, -10, 20], body: "body1" };
const LOWER_EDGE_FP = { curve: "line", mid: [40, -10, 10], dir: [0, 1, 0], length: 20 };

function dougDoc(): CadDocument {
  return {
    parameters: {},
    features: [
      { id: "d1", type: "datumPlane", plane: SLOPE, face: SLOPE_ANCHOR as Selector, offset: 5 },
      { id: "s1", type: "sketch", planeId: "d1", plane: { origin: [SLOPE.origin[0] + SLOPE_N[0] * 5, 0, SLOPE.origin[2] + SLOPE_N[2] * 5], normal: SLOPE_N, xdir: [0, 1, 0] },
        entities: [{ id: "ln", type: "line", x1: -10, y1: 2, x2: 10, y2: 2 }] },
    ],
  };
}

beforeEach(() => {
  frames = [];
  toasts.length = 0;
  prompts.length = 0;
  keyListeners.length = 0;
});

describe("Plane at Angle", () => {
  it("Doug's case: a straight edge of the slope, then the slope, makes a plane square to it through the edge", async () => {
    const w = world(dougDoc());
    w.answerWith(() => ({ kind: "edge", by: "match", fp: LOWER_EDGE_FP } as Selector));
    w.starters.createPlaneAtAngle();
    expect(prompts.at(-1)).toBe(t("feature.starters.planeAngle.pickLine"));
    await w.click({ edge: edgeRef([[40, 0, 10], [40, -20, 10]]) });
    expect(w.queries, "the edge was stored without asking the sidecar for its fingerprint").toHaveLength(1);
    expect(prompts.at(-1)).toBe(t("feature.starters.planeAngle.pickReference"));
    await w.click({ face: { plane: SLOPE, anchor: SLOPE_ANCHOR } });

    const made = w.datums().filter((d) => d.hinge);
    expect(made, "no plane at an angle was made").toHaveLength(1);
    const p = made[0]!;
    // stored by what was clicked: the edge by its by:"match" fingerprint and
    // body, the slope by its face anchor with its plane as the fallback
    expect(p.hinge).toEqual({ kind: "edge", edge: { kind: "edge", by: "match", fp: LOWER_EDGE_FP, body: "body1" } });
    expect(p.angleFrom).toEqual({ plane: SLOPE, face: SLOPE_ANCHOR });
    expect(p.angle).toBe(90);
    expect(p.flip).toBeUndefined();
    const c = cache(p);
    expect(Math.abs(dot(c.normal, SLOPE_N)), "the cached plane is not square to the slope").toBeLessThan(1e-9);
    expect(distToPlane([40, 0, 10], c)).toBeLessThan(1e-9);
    expect(distToPlane([40, -20, 10], c)).toBeLessThan(1e-9);
    expect(c.xdir).toEqual([0, 1, 0]);
    expect(w.selected.at(-1), "the new plane is not what got selected").toBe(p.id);
    expect(w.noted, "not noted as the user's own commit").toEqual([p.id]);
    expect(w.waiting(), "a pick is still armed after the plane was made").toBe(0);
    expect(w.busy(), "the tools are still locked after the plane was made").toBe(false);
  });

  it("a line on a sketch is one click: its sketch is the reference", async () => {
    const w = world(dougDoc());
    w.starters.createPlaneAtAngle();
    await w.click({ curve: { sketch: "s1", entity: "ln" } });
    const p = w.datums().find((d) => d.hinge)!;
    expect(p, "no plane was made from the sketch line").toBeDefined();
    expect(p.hinge).toEqual({ kind: "sketchLine", sketch: "s1", entity: "ln" });
    expect(p.angleFrom).toEqual({ sketch: "s1" });
    const c = cache(p);
    expect(Math.abs(dot(c.normal, SLOPE_N))).toBeLessThan(1e-9);
    // the line's ends, in the world, lie on the plane
    const d = dougDoc();
    const sp = new SketchPlane(planeOf(d.features[1] as never, undefined, d.features));
    for (const x of [-10, 10]) {
      const q = sp.to3D(x, 2);
      expect(distToPlane([q.x, q.y, q.z], c)).toBeLessThan(1e-9);
    }
    expect(w.queries, "a sketch line needs no sidecar query").toHaveLength(0);
  });

  it("a side of a rectangle is a line on its own", async () => {
    const w = world({ parameters: {}, features: [
      { id: "s1", type: "sketch", plane: "XY", entities: [{ id: "r", type: "rectangle", x: 0, y: 0, width: 20, height: 10 }] },
    ] });
    w.starters.createPlaneAtAngle();
    // the cursor over the bottom side (y = -5), well away from the others
    await w.click({ curve: { sketch: "s1", entity: "r" }, at: project({ x: 2, y: -5, z: 0 }) });
    const p = w.datums().find((d) => d.hinge)!;
    expect(p.hinge).toEqual({ kind: "sketchLine", sketch: "s1", entity: "r~0" });
    expect(cache(p).origin).toEqual([0, -5, 0]);
    expect(cache(p).normal.map((v) => Math.round(v * 1e9) / 1e9)).toEqual([0, -1, 0]);
  });

  it("an origin axis by key, then an origin plane: about X from XY stands up facing -Y", async () => {
    const w = world({ parameters: {}, features: [] });
    w.starters.createPlaneAtAngle();
    await w.key("x");
    expect(prompts.at(-1)).toBe(t("feature.starters.planeAngle.pickReference"));
    await w.click({ base: "XY" });
    const p = w.datums().find((d) => d.hinge)!;
    expect(p.hinge).toEqual({ kind: "axis", axis: "X" });
    expect(p.angleFrom).toEqual({ plane: "XY" });
    expect(round(cache(p))).toEqual({ origin: [0, 0, 0], normal: [0, -1, 0], xdir: [1, 0, 0] });
  });

  it("refuses a reference the line pierces, in words, and asks for the reference again", async () => {
    const w = world({ parameters: {}, features: [] });
    w.starters.createPlaneAtAngle();
    await w.key("Z");
    await w.click({ base: "XY" });
    expect(toasts).toEqual([t("feature.starters.planeAngle.pierces")]);
    expect(w.datums(), "a plane was made about a line that pierces its reference").toHaveLength(0);
    expect(w.waiting(), "the refusal ended the tool instead of asking again").toBe(1);
    await w.click({ base: "XZ" });
    expect(w.datums().find((d) => d.hinge)?.angleFrom).toEqual({ plane: "XZ" });
  });

  it("refuses a curved edge and a curved sketch curve, and keeps waiting for a straight one", async () => {
    const w = world({ parameters: {}, features: [
      { id: "s1", type: "sketch", plane: "XY", entities: [{ id: "a", type: "arc", x1: 10, y1: 0, x2: 0, y2: 10, mx: 7.0710678, my: 7.0710678 }] },
    ] });
    w.starters.createPlaneAtAngle();
    await w.click({ edge: edgeRef([[0, 0, 0], [1, 1, 0], [2, 0, 0]]) });
    await w.click({ curve: { sketch: "s1", entity: "a" } });
    expect(toasts).toEqual([t("feature.starters.planeAngle.edgeNotStraight"), t("feature.starters.planeAngle.notStraight")]);
    expect(w.queries).toHaveLength(0);
    expect(w.waiting()).toBe(1);
    expect(w.datums()).toHaveLength(0);
  });

  it("an edge the sidecar cannot read is refused out loud, never stored as a point", async () => {
    const w = world({ parameters: {}, features: [] });
    w.answerWith(null);
    w.starters.createPlaneAtAngle();
    await w.click({ edge: edgeRef([[0, 0, 0], [10, 0, 0]]) });
    expect(toasts).toEqual([t("feature.starters.planeAngle.cannotRead")]);
    expect(w.datums()).toHaveLength(0);
    expect(w.busy()).toBe(false);
  });

  it("Escape ends the pick and unlocks the tools", async () => {
    const w = world({ parameters: {}, features: [] });
    w.starters.createPlaneAtAngle();
    expect(w.busy()).toBe(true);
    await w.key("Escape");
    expect(w.waiting()).toBe(0);
    expect(w.busy()).toBe(false);
    expect(w.datums()).toHaveLength(0);
  });
});

describe("Plane Normal to Edge", () => {
  it("a sketch arc: square to it at its start, stored by sketch and entity id", async () => {
    const h = Math.SQRT1_2;
    const w = world({ parameters: {}, features: [
      { id: "p1", type: "sketch", plane: "XY", entities: [{ id: "a", type: "arc", x1: 10, y1: 0, x2: 0, y2: 10, mx: 10 * h, my: 10 * h }] },
    ] });
    w.starters.createPlaneNormal();
    expect(prompts.at(-1)).toBe(t("feature.starters.planeNormal.pickPath"));
    await w.click({ curve: { sketch: "p1", entity: "a" } });
    const p = w.datums().find((d) => d.normalTo)!;
    expect(p, "no plane normal to the arc was made").toBeDefined();
    expect(p.normalTo).toEqual({ kind: "sketchCurve", sketch: "p1", entity: "a" });
    expect(p.along).toBe(0);
    const c = cache(p);
    expect(c.origin[0]).toBeCloseTo(10, 9);
    expect(c.origin[1]).toBeCloseTo(0, 9);
    // the arc heads +Y at its start; the cache is a polyline chord, within 4 degrees
    expect(c.normal[1]).toBeGreaterThan(Math.cos((4 * Math.PI) / 180));
    // Y is the path sketch's normal (+Z): X = Y x normal
    expect(c.xdir[2]).toBeCloseTo(0, 9);
    expect(w.selected.at(-1)).toBe(p.id);
    expect(w.noted, "not noted as the user's own commit").toEqual([p.id]);
  });

  it("a body edge: stored by fingerprint, starting at the end the fingerprint puts first", async () => {
    const w = world({ parameters: {}, features: [] });
    const fp = { curve: "line", mid: [5, 5, 7.5], dir: [0, 0, 1], length: 15 };
    w.answerWith(() => ({ kind: "edge", by: "match", fp } as Selector));
    w.starters.createPlaneNormal();
    // the viewport hands the edge over top first; the stored start is the bottom
    await w.click({ edge: edgeRef([[5, 5, 15], [5, 5, 0]]) });
    const p = w.datums().find((d) => d.normalTo)!;
    expect(p.normalTo).toEqual({ kind: "edge", edge: { kind: "edge", by: "match", fp, body: "body1" } });
    expect(round(cache(p))).toEqual({ origin: [5, 5, 0], normal: [0, 0, 1], xdir: [1, 0, 0] });
  });

  it("refuses a slot's round end, which is no one curve, and keeps waiting", async () => {
    const w = world({ parameters: {}, features: [
      { id: "p1", type: "sketch", plane: "XY", entities: [{ id: "r", type: "slot", x1: 0, y1: 0, x2: 20, y2: 0, width: 30 }] },
    ] });
    w.starters.createPlaneNormal();
    // past the slot's right end, on its round cap: no straight side is near
    await w.click({ curve: { sketch: "p1", entity: "r" }, at: project({ x: 35, y: 0, z: 0 }) });
    expect(toasts).toEqual([t("feature.starters.planeNormal.pickASide")]);
    expect(w.waiting()).toBe(1);
  });
});

/** A straight body edge with the fingerprint the sidecar would author for it:
 *  `dir` sign-normalised, first non-zero component positive. */
function bodyEdge(a: V, b: V) {
  const d = b.map((v, i) => v - a[i]!) as V;
  const l = Math.hypot(...d);
  const s = (d.find((v) => Math.abs(v) > 1e-9) ?? 1) < 0 ? -1 : 1;
  const fp = { curve: "line", mid: a.map((v, i) => (v + b[i]!) / 2) as V, dir: d.map((v) => (s * v) / l + 0) as V, length: l };
  return { edge: edgeRef([a, b]), fp, sel: { kind: "edge", by: "match", fp, body: "body1" } };
}

/** One sketch on XY with three loose points and two lines. */
const flat = (): CadDocument => ({ parameters: {}, features: [
  { id: "s1", type: "sketch", plane: "XY", entities: [
    { id: "p1", type: "point", x: 0, y: 0 }, { id: "p2", type: "point", x: 10, y: 0 },
    { id: "p3", type: "point", x: 0, y: 10 }, { id: "p4", type: "point", x: 20, y: 0 },
    { id: "l1", type: "line", x1: 0, y1: 0, x2: 10, y2: 0 }, { id: "l2", type: "line", x1: 0, y1: 5, x2: 10, y2: 5 },
    { id: "l3", type: "line", x1: 30, y1: 0, x2: 40, y2: 0 },
  ] },
] });
const AT: Record<string, V> = { p1: [0, 0, 0], p2: [10, 0, 0], p3: [0, 10, 0], p4: [20, 0, 0] };
const over = (id: string): Under => ({ point: { sketch: "s1", entity: id, point: 0, world: AT[id]! } });
const ref = (id: string) => ({ kind: "sketchPoint", sketch: "s1", entity: id, pointIndex: 0 });

describe("Plane at Angle about two points", () => {
  it("two sketch points of one sketch measure from that sketch, like its lines do", async () => {
    const w = world(flat());
    w.starters.createPlaneAtAngle();
    await w.click(over("p1"));
    expect(prompts.at(-1)).toBe(t("feature.starters.planeAngle.pickSecondPoint"));
    await w.click(over("p2"));
    const p = w.datums()[0]!;
    expect(p.hinge).toEqual({ kind: "points", points: [ref("p1"), ref("p2")] });
    expect(p.angleFrom).toEqual({ sketch: "s1" });
    expect(round(cache(p))).toEqual({ origin: [5, 0, 0], normal: [0, -1, 0], xdir: [1, 0, 0] });
    expect(w.waiting()).toBe(0);
  });

  it("a corner and a sketch point then ask for the plane to measure from, and the same point twice is refused", async () => {
    const w = world(flat());
    const e = bodyEdge([10, 0, 0], [10, 0, -8]);
    w.answerWith(() => ({ kind: "edge", by: "match", fp: e.fp } as Selector));
    w.starters.createPlaneAtAngle();
    await w.click(over("p2"));
    await w.click({ corner: { at: [10, 0, 0], edge: e.edge } });
    expect(toasts).toEqual([t("feature.starters.planePoint.samePoint")]);
    await w.click({ corner: { at: [10, 0, -8], edge: e.edge } });
    expect(prompts.at(-1)).toBe(t("feature.starters.planeAngle.pickReference"));
    await w.click({ base: "YZ" });
    // the fingerprint runs +Z, so its end 0 is the corner at z -8
    expect(w.datums()[0]!.hinge).toEqual({ kind: "points", points: [ref("p2"), { kind: "vertex", edge: e.sel, end: 0 }] });
    expect(w.datums()[0]!.angleFrom).toEqual({ plane: "YZ" });
  });

  // Every pixel of a line under 16 px lies within a point's 8 px reach of an
  // end, so without this the tool could not take it as a line at all.
  it("the middle of a line short on screen is the line; its ends, and a spot seen end on, are still points", async () => {
    const doc = (x2: number): CadDocument => ({ parameters: {}, features: [
      { id: "s1", type: "sketch", plane: "XY", entities: [{ id: "ln", type: "line", x1: 0, y1: 0, x2, y2: 0 }] },
    ] });
    const end: V = [0, 0, 0];
    const on = (x: number) => ({ curve: { sketch: "s1", entity: "ln" }, point: { sketch: "s1", entity: "ln", point: 0, world: end }, at: { x, y: 1 } });
    for (const [length, x, line] of [[10, 5, true], [15, 6, true], [10, 2, false], [10, -3, false], [15, 4, false], [4, 2, false]] as const) {
      const w = world(doc(length));
      w.starters.createPlaneAtAngle();
      await w.click(on(x));
      const label = `${length} px line clicked at ${x}`;
      if (line) expect(w.datums()[0]?.hinge, label).toEqual({ kind: "sketchLine", sketch: "s1", entity: "ln" });
      else expect([w.datums().length, prompts.at(-1)], label).toEqual([0, t("feature.starters.planeAngle.pickSecondPoint")]);
    }
  });

  it("the middle of a short body edge is the edge, but a point that is not its end still wins there", async () => {
    const e = bodyEdge([0, 0, 0], [10, 0, 0]);
    const corner = { at: [0, 0, 0] as V, edge: e.edge };
    const at = { x: 5, y: 0 };
    const w = world(flat());
    w.answerWith(() => ({ kind: "edge", by: "match", fp: e.fp } as Selector));
    w.starters.createPlaneAtAngle();
    await w.click({ edge: e.edge, corner, at });
    expect(prompts.at(-1)).toBe(t("feature.starters.planeAngle.pickReference"));
    await w.click({ base: "XY" });
    expect(w.datums()[0]!.hinge?.kind).toBe("edge");
    const w2 = world(flat());
    w2.starters.createPlaneAtAngle();
    await w2.click({ edge: e.edge, point: { sketch: "s1", entity: "p1", point: 0, world: [5, 1, 0] }, at });
    expect(prompts.at(-1)).toBe(t("feature.starters.planeAngle.pickSecondPoint"));
  });
});

describe("Plane Through 3 Points", () => {
  it("three corners of a slope: stored as ends of their edges, never as points, and the cache is the slope", async () => {
    const w = world({ parameters: {}, features: [] });
    const A: V = [0, 0, 30], B: V = [40, 0, 10], C: V = [40, -20, 10];
    const ab = bodyEdge(A, B), bc = bodyEdge(B, C);
    w.starters.createPlaneThreePoints();
    for (const [i, [at, e]] of ([[A, ab], [B, ab], [C, bc]] as const).entries()) {
      expect(prompts.at(-1)).toBe(t((["feature.starters.planeThreePoints.pick1", "feature.starters.planeThreePoints.pick2", "feature.starters.planeThreePoints.pick3"] as const)[i]!));
      w.answerWith(() => ({ kind: "edge", by: "match", fp: e.fp } as Selector));
      await w.click({ corner: { at, edge: e.edge } });
    }
    const p = w.datums()[0]!;
    // A is where ab's +X direction starts (end 0), B where it ends; bc runs +Y, so C starts it
    expect(p.throughPoints).toEqual([
      { kind: "vertex", edge: ab.sel, end: 0 }, { kind: "vertex", edge: ab.sel, end: 1 }, { kind: "vertex", edge: bc.sel, end: 0 }]);
    const c = cache(p);
    for (const [i, v] of SLOPE_N.entries()) expect(c.normal[i]).toBeCloseTo(v, 9);
    expect(c.origin).toEqual(A);
    expect(w.selected.at(-1)).toBe(p.id);
    expect(w.waiting()).toBe(0);
    expect(w.busy()).toBe(false);
  });

  it("refuses the same point, a third point in line, and a curve; each keeps the points already picked", async () => {
    const w = world(flat());
    w.starters.createPlaneThreePoints();
    await w.click(over("p1"));
    await w.click(over("p1"));
    await w.click({ curve: { sketch: "s1", entity: "l1" } });
    await w.click(over("p2"));
    await w.click(over("p4"));
    expect(toasts).toEqual([
      t("feature.starters.planePoint.samePoint"), t("feature.starters.planePoint.notAPoint"), t("feature.starters.planeThreePoints.inLine")]);
    expect(w.datums()).toHaveLength(0);
    await w.click(over("p3"));
    expect(w.datums()[0]!.throughPoints).toEqual([ref("p1"), ref("p2"), ref("p3")]);
    expect(round(cache(w.datums()[0]!))).toEqual({ origin: [0, 0, 0], normal: [0, 0, 1], xdir: [1, 0, 0] });
  });

  it("a corner the sidecar cannot read is refused out loud and asked for again; Escape ends it", async () => {
    const w = world({ parameters: {}, features: [] });
    w.answerWith(null);
    w.starters.createPlaneThreePoints();
    await w.click({ corner: { at: [0, 0, 0], edge: bodyEdge([0, 0, 0], [5, 0, 0]).edge } });
    expect(toasts).toEqual([t("feature.starters.planeAngle.cannotRead")]);
    expect(w.waiting()).toBe(1);
    await w.key("Escape");
    expect(w.waiting()).toBe(0);
    expect(w.busy()).toBe(false);
    expect(w.datums()).toHaveLength(0);
  });
});

describe("Plane Through 2 Edges", () => {
  it("two parallel body edges: both stored by fingerprint, the cache through both", async () => {
    const w = world({ parameters: {}, features: [] });
    const a = bodyEdge([0, 0, 20], [40, 0, 20]), b = bodyEdge([0, 40, 0], [40, 40, 0]);
    w.starters.createPlaneTwoEdges();
    w.answerWith(() => ({ kind: "edge", by: "match", fp: a.fp } as Selector));
    await w.click({ edge: a.edge });
    expect(prompts.at(-1)).toBe(t("feature.starters.planeTwoEdges.pickSecond"));
    w.answerWith(() => ({ kind: "edge", by: "match", fp: b.fp } as Selector));
    await w.click({ edge: b.edge });
    const p = w.datums()[0]!;
    expect(p.throughLines).toEqual([{ kind: "edge", edge: a.sel }, { kind: "edge", edge: b.sel }]);
    for (const q of [[0, 0, 20], [40, 0, 20], [0, 40, 0], [40, 40, 0]] as V[]) expect(distToPlane(q, cache(p))).toBeLessThan(1e-9);
    expect(w.waiting()).toBe(0);
  });

  it("refuses skew, the same line and a curve, in words, and keeps the first pick", async () => {
    const w = world(flat());
    const skew = bodyEdge([5, 5, 0], [5, 5, 9]);
    w.starters.createPlaneTwoEdges();
    await w.click({ edge: edgeRef([[0, 0, 0], [1, 1, 0], [2, 0, 0]]) });
    await w.click({ curve: { sketch: "s1", entity: "l1" }, at: project({ x: 5, y: 0, z: 0 }) });
    w.answerWith(() => ({ kind: "edge", by: "match", fp: skew.fp } as Selector));
    await w.click({ edge: skew.edge });
    await w.click({ curve: { sketch: "s1", entity: "l3" }, at: project({ x: 35, y: 0, z: 0 }) });
    expect(toasts).toEqual([
      t("feature.starters.planeTwoEdges.notStraight"), t("feature.starters.planeTwoEdges.skew"), t("feature.starters.planeTwoEdges.sameLine")]);
    expect(w.datums()).toHaveLength(0);
    await w.click({ curve: { sketch: "s1", entity: "l2" }, at: project({ x: 5, y: 5, z: 0 }) });
    expect(w.datums()[0]!.throughLines).toEqual([
      { kind: "sketchLine", sketch: "s1", entity: "l1" }, { kind: "sketchLine", sketch: "s1", entity: "l2" }]);
    expect(round(cache(w.datums()[0]!))).toEqual({ origin: [5, 0, 0], normal: [0, 0, 1], xdir: [1, 0, 0] });
  });
});

describe("a plane's sketch points and lines follow what an edit renamed", () => {
  it("re-aims them when a shape is turned into lines or renumbered, and leaves the rest", async () => {
    const { applyPointCarry, polygonSidesCarry } = await import("../document/pointCarry");
    const corner = (k: number) => ({ kind: "sketchPoint" as const, sketch: "s1", entity: "hex", pointIndex: k });
    const body = { kind: "vertex" as const, edge: bodyEdge([0, 0, 0], [1, 0, 0]).sel as unknown as Selector, end: 1 as const };
    const side = { kind: "sketchLine" as const, sketch: "s1", entity: "hex~1" };
    const doc: CadDocument = { parameters: {}, features: [
      { id: "a", type: "datumPlane", plane: "XY", throughPoints: [corner(1), body, { ...corner(1), sketch: "s2" }] },
      { id: "b", type: "datumPlane", plane: "XY", throughLines: [side, { ...side, sketch: "s2" }] },
      { id: "c", type: "datumPlane", plane: "XY", hinge: { kind: "points", points: [corner(1), corner(2)] } },
      { id: "d", type: "datumPlane", plane: "XY", hinge: side },
      { id: "e", type: "datumPlane", plane: "XY", offset: 4 },
    ] };
    const plain = doc.features[4];
    // a hexagon becomes a dodecagon: its corner 1 (60 degrees) is corner 2 now
    applyPointCarry(doc, "s1", polygonSidesCarry("hex", 6, 12));
    const [a, b, c, d, e] = doc.features as Datum[];
    expect(a!.throughPoints).toEqual([corner(2), body, { ...corner(1), sketch: "s2" }]);
    expect(b!.throughLines![0]).not.toEqual(side);
    expect(b!.throughLines![1]).toEqual({ ...side, sketch: "s2" });
    expect(c!.hinge).toEqual({ kind: "points", points: [corner(2), corner(4)] });
    expect(d!.hinge).toEqual(b!.throughLines![0]);
    expect(e).toBe(plain);
  });
});

describe("the saved plane", () => {
  it("round-trips through JSON, and the inspector offers Angle only on an angle plane, Position along only on a normal plane", async () => {
    const w = world(dougDoc());
    w.starters.createPlaneAtAngle();
    await w.click({ curve: { sketch: "s1", entity: "ln" } });
    w.starters.createPlaneNormal();
    await w.click({ curve: { sketch: "s1", entity: "ln" } });
    const doc = JSON.parse(JSON.stringify(w.store.document)) as CadDocument;
    expect(doc.features).toEqual(w.store.document.features);
    const [ordinary, angle, normal] = doc.features.filter((f): f is Datum => f.type === "datumPlane");
    const rows = (f: Feature) => FEATURE_NUM_FIELDS.datumPlane!.filter(([, , , applies]) => !applies || applies(f)).map(([k]) => k);
    expect(rows(ordinary!)).toEqual(["offset"]);
    expect(rows(angle!)).toEqual(["offset", "angle"]);
    expect(rows(normal!)).toEqual(["offset", "along"]);
    expect(isInspectorEditable("datumPlane", angle)).toBe(true);
    // an older datum carries none of the new fields
    expect(Object.keys(ordinary!).sort()).toEqual(["face", "id", "offset", "plane", "type"]);
  });

  it("refuses a Position along outside 0 to 1, typed or as a formula, and keeps the old value", async () => {
    const { fieldRangeError } = await import("../document/numFields");
    const w = world(dougDoc());
    w.starters.createPlaneNormal();
    await w.click({ curve: { sketch: "s1", entity: "ln" } });
    const p = w.datums().find((d) => d.normalTo)!;
    const target = { kind: "feature" as const, feature: p.id, field: "along" };
    const why = t("inspector.field.alongRange");
    // the Inspector's typed-number path asks this before it writes
    expect(fieldRangeError(w.store.document, target, 1.5)).toBe(why);
    expect(fieldRangeError(w.store.document, target, -0.1)).toBe(why);
    expect(fieldRangeError(w.store.document, target, 1)).toBeNull();
    // a formula is refused by the store, on its value
    expect(w.store.setTargetExpr(target, "3/2", "count")).toBe(why);
    expect(w.datums().find((d) => d.id === p.id)!.along).toBe(0);
    // the same field name on another feature is not this field
    expect(fieldRangeError(w.store.document, { kind: "feature", feature: "d1", field: "along" }, 5)).toBeNull();
  });

  it("a plane at an angle measured from a construction plane counts as that plane's user", async () => {
    const { ownDatumOf } = await import("../document/sketchPlaneEdits");
    const feats: Feature[] = [
      { id: "d1", type: "datumPlane", plane: "XY", offset: 5 },
      { id: "s1", type: "sketch", planeId: "d1", plane: "XY", entities: [] },
      { id: "a1", type: "datumPlane", plane: "XY", hinge: { kind: "axis", axis: "X" }, angleFrom: { planeId: "d1" }, angle: 90 },
    ];
    // Move sketch plane must not move d1 in place: a1 is measured from it
    expect(ownDatumOf(feats, "s1")).toBeNull();
    expect(ownDatumOf(feats.slice(0, 2), "s1")?.id).toBe("d1");
  });
});
