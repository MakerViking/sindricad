// Measure reads the kernel's own numbers, not the triangles'. Chords make a
// round thing small: a 24-gon stands in for each circle here, so every
// tessellated value is visibly wrong and a test that got one would say so.
//
// Drives the real MeasureTool against a fake viewport, answering the sidecar
// query by hand, and reads the panel it draws.
import { beforeEach, describe, expect, it } from "vitest";
import * as THREE from "three";
import { FakeEl, installFakeDocument } from "../ui/fakeDom.testkit";
import type { EdgeFingerprint, FaceFingerprint, Selector } from "../types";
import type { QueryResult } from "../geometry/client";
import type { Viewport } from "../viewport/viewport";
import type { Hit } from "../viewport/picking";

class El extends FakeEl {
  removeEventListener() {}
  override remove() {}
}
installFakeDocument();
const doc = globalThis.document as unknown as { createElement(t: string): El; body: El };
doc.createElement = (tag: string) => new El(tag);
doc.body = new El("body");
(globalThis as unknown as { window: unknown }).window = { addEventListener() {}, removeEventListener() {} };

const { MeasureTool } = await import("./measureTool");

type V3 = [number, number, number];
const N = 24;
const ring = (cx: number, cy: number, r: number, z: number): V3[] =>
  Array.from({ length: N + 1 }, (_, i) => {
    const a = ((i % N) / N) * 2 * Math.PI;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a), z];
  });
const tri = (a: V3, b: V3, c: V3) =>
  new THREE.Triangle(new THREE.Vector3(...a), new THREE.Vector3(...b), new THREE.Vector3(...c));
const quad = (x0: number, y0: number, x1: number, y1: number, z: number) =>
  [tri([x0, y0, z], [x1, y0, z], [x1, y1, z]), tri([x0, y0, z], [x1, y1, z], [x0, y1, z])];
const sides = (x0: number, y0: number, x1: number, y1: number, z: number): V3[][] => {
  const p: V3[] = [[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]];
  return p.map((q, i) => [q, p[(i + 1) % 4]!]);
};
const disc = (r: number, z: number) => {
  const p = ring(0, 0, r, z);
  return p.slice(1).map((q, i) => tri([0, 0, z], p[i]!, q));
};
const flat = (centroid: V3, area: number): FaceFingerprint => ({ centroid, normal: [0, 0, 1], area, surface: "plane" });
const circle = (cx: number, r: number): EdgeFingerprint => ({
  mid: [cx - r, 0, 0], dir: [0, 1, 0], length: 2 * Math.PI * r, curve: "circle", radius: r, center: [cx, 0, 0],
});

function harness(faces: Record<number, THREE.Triangle[]>, edges: V3[][] = []) {
  const asked: { kind: string; body: string; sel: Selector }[] = [];
  const replies: ((r: QueryResult[]) => void)[] = [];
  const store = {
    screenIsCurrent: true,
    buildEpoch: 1,
    queryReferences: (items: typeof asked) => {
      asked.push(...items);
      return new Promise<QueryResult[]>((res) => replies.push(res));
    },
  };
  const lines = edges.map((points, i) => ({ id: `e${i}`, body: "body1", points }));
  const viewport = {
    domElement: new El("canvas"),
    suspendPicking: false,
    clearSelection() {}, setMeasureMarker() {}, hoverEntity() {}, measureHighlight() {},
    faceIdToBodyId: () => "body1",
    visibleEdgeLines: () => lines,
    faceTriangles: (id: number) => faces[id]!,
    measureFace: (id: number) => ({
      area: faces[id]!.reduce((s, t) => s + t.getArea(), 0),
      centroid: faces[id]![0]!.getMidpoint(new THREE.Vector3()),
      normal: new THREE.Vector3(0, 0, 1),
    }),
    pickEntity: () => next,
    scanPointAt: () => null,
  };
  let next: Hit | null = null;
  const tool = new MeasureTool(viewport as unknown as Viewport, store);
  tool.start();
  const pick = (h: unknown) => {
    next = h as Hit;
    (tool as unknown as { onDown(e: unknown): void }).onDown({
      button: 0, preventDefault() {}, stopImmediatePropagation() {},
    });
  };
  return {
    asked, store,
    face: (faceId: number) => pick({ kind: "face", faceId, selector: null, point: [0, 0, 0] }),
    edge: (i: number) => pick({ kind: "edge", edge: lines[i], selector: null }),
    answer: async (i: number, fp: FaceFingerprint | EdgeFingerprint | null) => {
      const kind = fp && "centroid" in fp ? "face" : "edge";
      replies[i]!([fp
        ? { index: 0, ok: true, count: 1, entities: [{ body: "body1", sel: { kind, by: "match", fp } as Selector }] }
        : { index: 0, ok: false, count: 0, entities: [], error: "ambiguous" }]);
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

/** The value beside `label`, or null when the readout has no such row. */
const row = (label: string) =>
  new RegExp(`measure-k">${label}</span><span class="measure-v">([^<]*)<`).exec(doc.body.children.at(-1)!.markup)?.[1] ?? null;

beforeEach(() => doc.body.children.splice(0));

describe("one pick", () => {
  it("a hole's rim reads its true length, diameter and radius once the kernel answers", async () => {
    const h = harness({}, [ring(0, 0, 5, 0)]);
    h.edge(0);
    expect(row("Length")).toBe("≈ 31.326 mm");
    expect(row("Diameter")).toBeNull();
    expect(h.asked[0]).toMatchObject({ kind: "edge", body: "body1", sel: { by: "nearest", body: "body1" } });
    await h.answer(0, circle(0, 5));
    expect(row("Length")).toBe("31.416 mm");
    expect(row("Diameter")).toBe("10 mm");
    expect(row("Radius")).toBe("5 mm");
  });

  it("a round face reads its true area, and a flat one its true centroid", async () => {
    const h = harness({ 1: disc(5, 0) });
    h.face(1);
    expect(row("Area")).toBe("≈ 77.646 mm²");
    await h.answer(0, flat([0, 0, 0], 25 * Math.PI));
    expect(row("Area")).toBe("78.54 mm²");
    expect(row("At")).toBe("0, 0, 0");
  });

  it("a straight edge is exact as drawn: nothing to ask", () => {
    const h = harness({}, [[[0, 0, 0], [12.5, 0, 0]]]);
    h.edge(0);
    expect(row("Length")).toBe("12.5 mm");
    expect(h.asked).toHaveLength(0);
  });

  it("keeps the approximate value when the lookup is refused or lands on something else", async () => {
    const h = harness({}, [ring(0, 0, 5, 0)]);
    h.edge(0);
    await h.answer(0, null);
    expect(row("Length")).toBe("≈ 31.326 mm");
    h.edge(0);
    await h.answer(1, circle(0, 8));
    expect(row("Distance")).not.toBeNull();
    expect(row("Centers")).toMatch(/^≈ /);
  });

  it("drops an answer about a model that has since been rebuilt, and does not ask while the screen shows another model", async () => {
    const h = harness({}, [ring(0, 0, 5, 0)]);
    h.edge(0);
    h.store.buildEpoch = 2;
    await h.answer(0, circle(0, 5));
    expect(row("Length")).toBe("≈ 31.326 mm");
    h.store.screenIsCurrent = false;
    h.edge(0);
    expect(h.asked).toHaveLength(1);
  });
});

describe("two picks", () => {
  it("two rims of different size: Centers is their spacing, and the gap stays approximate", async () => {
    const h = harness({}, [ring(0, 0, 5, 0), ring(30, 0, 2, 0)]);
    h.edge(0);
    h.edge(1);
    await h.answer(0, circle(0, 5));
    await h.answer(1, circle(30, 2));
    expect(row("Centers")).toBe("30 mm");
    expect(row("Distance")).toBe("≈ 23 mm");
  });

  it("the gap between two level flat faces is exact, whatever their outline", async () => {
    const h = harness({ 1: disc(5, 0), 2: disc(5, 10) }, [ring(0, 0, 5, 0), ring(0, 0, 5, 10)]);
    h.face(1);
    h.face(2);
    expect(row("Distance")).toBe("≈ 10 mm");
    await h.answer(0, flat([0, 0, 0], 25 * Math.PI));
    await h.answer(1, flat([0, 0, 10], 25 * Math.PI));
    expect(row("Distance")).toBe("10 mm");
  });

  it("sideways, a straight-sided face is exact and a round one is not", async () => {
    const faces = { 1: disc(5, 0), 2: quad(20, -5, 30, 5, 0), 3: quad(40, -5, 50, 5, 0) };
    const rim = [ring(0, 0, 5, 0), ...sides(20, -5, 30, 5, 0), ...sides(40, -5, 50, 5, 0)];
    const straight = harness(faces, rim);
    straight.face(2);
    straight.face(3);
    await straight.answer(0, flat([25, 0, 0], 100));
    await straight.answer(1, flat([45, 0, 0], 100));
    expect(row("Distance")).toBe("10 mm");
    expect(row("Centers")).toBe("20 mm");

    const round = harness(faces, rim);
    round.face(1);
    round.face(2);
    await round.answer(0, flat([0, 0, 0], 25 * Math.PI));
    await round.answer(1, flat([25, 0, 0], 100));
    expect(row("Distance")).toMatch(/^≈ /);
  });

  it("a curved side the viewer does not draw still keeps the distance approximate", async () => {
    // the disc's rim is a hidden coplanar seam: no edge line stands for it
    const h = harness({ 1: disc(5, 0), 2: quad(20, -5, 30, 5, 0) }, sides(20, -5, 30, 5, 0));
    h.face(1);
    h.face(2);
    await h.answer(0, flat([0, 0, 0], 25 * Math.PI));
    await h.answer(1, flat([25, 0, 0], 100));
    expect(row("Distance")).toBe("≈ 15 mm");
  });

  it("two faces that meet at a corner are 0 apart for certain, round edge or not", () => {
    const wall = [tri([5, 0, 0], [5, 0, 10], [5, 9, 0])];
    const h = harness({ 1: disc(5, 0), 2: wall });
    h.face(1);
    h.face(2);
    expect(row("Distance")).toBe("0 mm");
  });
});
