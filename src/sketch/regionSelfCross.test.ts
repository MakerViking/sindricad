// A curve that crosses ITSELF (src/sketch/region.ts selfCuts). The tracer only
// ever compared different entities, so a spline pulled into a loop came back as
// one outline that crosses itself: one filled area, whose size was the
// difference of its lobes, and the sidecar built something else (field round
// 0101: a tangent handle dragged past its point showed and selected 607 mm2 and
// the solid was a 0.7 mm2 sliver). Both sides now cut the curve at its own
// crossings; sidecar/test_sketch_loops.py pins the other half.
import { describe, it, expect } from "vitest";
import type * as THREE from "three";
import { detectRegions, entityPolyline, pointInRegion, REGION_MODEL, segCross } from "./region";
import { checkSketch } from "./check";
import type { ResolvedEntity } from "./snap";

type Tan = null | { x: number; y: number };
const spline = (id: string, pts: [number, number][], closed: boolean, tangents?: Tan[]): ResolvedEntity => ({
  type: "spline", id, asDrawn: true, points: pts.map(([x, y]) => ({ x, y })),
  ...(closed ? { closed: true as const } : {}),
  ...(tangents ? { tangents } : {}),
});
const rect = (id: string, x: number, y: number, width: number, height: number): ResolvedEntity =>
  ({ type: "rectangle", id, x, y, width, height });

const area = (pts: readonly THREE.Vector2[]): number => {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!, q = pts[(i + 1) % pts.length]!;
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) / 2;
};

/** does this closed outline cross itself anywhere? */
const crossesItself = (loop: readonly THREE.Vector2[]): boolean => {
  const segs = loop.map((p, i) => {
    const q = loop[(i + 1) % loop.length]!;
    return { x1: p.x, y1: p.y, x2: q.x, y2: q.y };
  });
  for (let i = 0; i < segs.length; i++)
    for (let j = i + 1; j < segs.length; j++)
      if (segCross(segs[i]!, segs[j]!)) return true;
  return false;
};

// The reported sketch: a closed spline through three points, the handle at
// the first one turned round to the far side of its point.
const LOOPED = spline("s", [[-10, 10], [-40, 28], [-40, -8]], true, [{ x: 30, y: -26 }, null, null]);

describe("a spline that crosses itself", () => {
  it("the reported spline really does cross itself, once", () => {
    // the premise of every test below, checked on the curve the app draws
    const issues = checkSketch([LOOPED]).filter((i) => i.kind === "selfCross");
    expect(issues).toHaveLength(1);
  });

  it("is two areas, the lobe and the small loop, not one outline that crosses itself", () => {
    const regions = detectRegions("sk", [LOOPED]);
    expect(regions).toHaveLength(2);
    const [small, big] = [...regions].sort((a, b) => area(a.loop) - area(b.loop));
    // sidecar/test_sketch_loops.py builds the same two on the true curve,
    // 609.09 and 0.59 mm2. These are its 16-chord polygons, which cut the
    // corners of a loop this tight: 607.4 and 0.44.
    expect(area(big!.loop)).toBeGreaterThan(600);
    expect(area(big!.loop)).toBeLessThan(610);
    expect(area(small!.loop)).toBeGreaterThan(0.2);
    expect(area(small!.loop)).toBeLessThan(2);
    for (const r of regions) {
      expect(crossesItself(r.loop)).toBe(false);
      expect(r.entityIds).toEqual(["s"]);
      expect(r.holes).toHaveLength(0);
      expect(pointInRegion(r.interior, r)).toBe(true);
    }
    // the point a click on the big area stores is in the big area only
    expect(pointInRegion(big!.interior, small!)).toBe(false);
  });

  it("a figure 8 is its two lobes", () => {
    const eight = spline("s", [[0, 0], [10, 10], [20, 0], [10, -10], [-10, 10], [-20, 0], [-10, -10]], true);
    const regions = detectRegions("sk", [eight]);
    expect(regions).toHaveLength(2);
    for (const r of regions) {
      expect(crossesItself(r.loop)).toBe(false);
      expect(r.entityIds).toEqual(["s"]);
      expect(area(r.loop)).toBeGreaterThan(100);
    }
  });

  it("an OPEN spline with a loop in it encloses that loop", () => {
    // before, an open spline on its own was never an area at all
    const open = spline("s", [[0, 0], [20, 0], [30, 10], [20, 20], [10, 10], [22, -2], [40, 0]], false);
    const regions = detectRegions("sk", [open]);
    expect(regions).toHaveLength(1);
    expect(crossesItself(regions[0]!.loop)).toBe(false);
    expect(regions[0]!.entityIds).toEqual(["s"]);
  });

  it("a projected poly that crosses itself is cut the same way", () => {
    const poly: ResolvedEntity = {
      type: "projected", id: "p", source: { kind: "edge", selector: {} } as never,
      curve: { kind: "poly", pts: [[0, 0], [10, 10], [10, 0], [0, 10], [0, 0]] },
    } as ResolvedEntity;
    const regions = detectRegions("sk", [poly]);
    expect(regions).toHaveLength(2);
    for (const r of regions) expect(area(r.loop)).toBeCloseTo(25, 6);
  });

  it("still splits against the other shapes of the sketch", () => {
    // the looped spline inside a rectangle: the rectangle minus both lobes,
    // and the two lobes
    const regions = detectRegions("sk", [rect("r", -25, 10, 60, 60), LOOPED]);
    expect(regions).toHaveLength(3);
    const outer = regions.find((r) => r.entityIds.includes("r"))!;
    expect(outer.holes).toHaveLength(2);
  });
});

describe("an area a self-crossing curve bounds is marked (Region.selfCut)", () => {
  // A feature made from such an area writes `regionModel` (REGION_MODEL), so
  // the sidecar can tell it from a reference saved before the curve was cut,
  // which names a different area with the same ids. Any other feature keeps
  // the bytes it always had, so the mark must not spread.
  it("both lobes, and the area around them that has them as holes", () => {
    const regions = detectRegions("sk", [rect("r", -25, 10, 60, 60), LOOPED]);
    expect(regions).toHaveLength(3);
    for (const r of regions) expect(r.selfCut).toBe(true);
  });

  it("but not an area of the same sketch that the curve does not bound", () => {
    const regions = detectRegions("sk", [LOOPED, rect("far", 100, 0, 10, 10)]);
    const far = regions.find((r) => r.entityIds.includes("far"))!;
    expect("selfCut" in far).toBe(false);
    expect(regions.filter((r) => r.selfCut)).toHaveLength(2);
  });

  it("and nothing in a sketch whose curves are simple", () => {
    const simple = spline("s", [[0, 0], [20, 0], [20, 20], [0, 20]], true);
    for (const r of detectRegions("sk", [simple, rect("r", 10, 10, 60, 60)])) expect("selfCut" in r).toBe(false);
  });

  it("REGION_MODEL is what builder.py reads as the cut model", () => {
    expect(REGION_MODEL).toBe(2); // REGION_MODEL_SELF_CUT in sidecar/builder.py
  });
});

describe("a spline that does NOT cross itself is traced exactly as before", () => {
  it("a closed spline is one area with its polyline as the outline", () => {
    const s = spline("s", [[0, 0], [20, 0], [20, 20], [0, 20]], true);
    const regions = detectRegions("sk", [s]);
    expect(regions).toHaveLength(1);
    const poly = entityPolyline(s);
    // every vertex of the polyline, none added: nothing was cut
    expect(regions[0]!.loop).toHaveLength(poly.length - 1);
    expect(area(regions[0]!.loop)).toBeCloseTo(area(poly.slice(0, -1)), 9);
  });

  it("an open spline alone is no area", () => {
    expect(detectRegions("sk", [spline("s", [[0, 0], [10, 8], [20, 0]], false)])).toHaveLength(0);
  });
});
