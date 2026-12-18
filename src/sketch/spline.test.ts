import { describe, it, expect } from "vitest";
import { splineHandles, splineInsertion, splinePolyline, splineTangentAt, splineTangents, spliceTangents } from "./spline";
import fixture from "./fixtures/splineHandles.json";
import { entityPolyline } from "./region";
import { rotated, scaled, translated } from "./pattern";
import type { ResolvedEntity } from "./snap";

describe("splinePolyline", () => {
  it("returns the points unchanged for <2 points", () => {
    expect(splinePolyline([])).toHaveLength(0);
    const one = splinePolyline([{ x: 1, y: 2 }]);
    expect(one).toHaveLength(1);
    expect(one[0]!.x).toBe(1);
  });
  it("is a straight segment for exactly two points", () => {
    const p = splinePolyline([{ x: 0, y: 0 }, { x: 10, y: 5 }]);
    expect(p).toHaveLength(2);
    expect(p[1]!.x).toBe(10);
    expect(p[1]!.y).toBe(5);
  });
  it("interpolates through every fit point", () => {
    const fit = [{ x: 0, y: 0 }, { x: 5, y: 8 }, { x: 12, y: 2 }, { x: 18, y: 9 }];
    const poly = splinePolyline(fit, 10);
    // endpoints are exact fit points
    expect(poly[0]!.x).toBeCloseTo(0);
    expect(poly[0]!.y).toBeCloseTo(0);
    expect(poly.at(-1)!.x).toBeCloseTo(18);
    expect(poly.at(-1)!.y).toBeCloseTo(9);
    // Catmull-Rom passes through the interior fit points too
    const hitsMid = poly.some((p) => Math.abs(p.x - 5) < 1e-6 && Math.abs(p.y - 8) < 1e-6);
    expect(hitsMid).toBe(true);
  });
  it("emits segsPerSpan samples per leg plus the closing point", () => {
    const fit = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }];
    expect(splinePolyline(fit, 4)).toHaveLength((fit.length - 1) * 4 + 1);
  });
});

// ---- tangent handles (types.ts `tangents`) ----------------------------------

type Spline = Extract<ResolvedEntity, { type: "spline" }>;
const cases = fixture.cases as unknown as { name: string; spline: Spline; polyline: [number, number][] }[];
const worstGap = (got: { x: number; y: number }[], want: { x: number; y: number }[]) => {
  expect(got.length).toBe(want.length);
  return Math.max(...got.map((p, i) => Math.hypot(p.x - want[i]!.x, p.y - want[i]!.y)));
};
const xy = (ps: [number, number][]) => ps.map(([x, y]) => ({ x, y }));

describe("spline tangent handles: the drawn curve", () => {
  for (const c of cases) {
    it(`${c.name}: the sketch's one sampler draws the fixture's Bezier spans to 1e-9`, () => {
      // entityPolyline is what the display, regions, Check and the sweep path read
      const got = entityPolyline(c.spline);
      expect(worstGap(got, xy(c.polyline))).toBeLessThan(1e-9);
    });
  }

  it("passes through every fit point, and leaves a handled point along its handle", () => {
    const sp = cases.find((c) => c.name === "open")!.spline;
    const poly = entityPolyline(sp);
    sp.points.forEach((p, k) => expect(Math.hypot(poly[k * 16]!.x - p.x, poly[k * 16]!.y - p.y)).toBeLessThan(1e-12));
    // the first step out of point 0 runs along its handle (20, -10)
    const d = { x: poly[1]!.x - poly[0]!.x, y: poly[1]!.y - poly[0]!.y };
    const T = sp.tangents![0]!;
    const cos = (d.x * T.x + d.y * T.y) / (Math.hypot(d.x, d.y) * Math.hypot(T.x, T.y));
    expect(cos).toBeGreaterThan(0.99);
  });

  it("a spline with no handles draws exactly what it drew, to the bit", () => {
    for (const c of cases) {
      const { tangents: _t, ...plain } = c.spline;
      const before = splinePolyline(plain.points, 16, plain.closed === true);
      const allNull = { ...plain, tangents: plain.points.map(() => null) } as Spline;
      expect(entityPolyline(plain)).toEqual(before);
      expect(entityPolyline(allNull)).toEqual(before);
    }
  });

  it("an older spline (no asDrawn, not closed) ignores its handles: the field changes nothing", () => {
    const c = cases.find((x) => x.name === "open")!;
    const { asDrawn: _a, ...legacy } = c.spline;
    expect(splineHandles(legacy)).toBeNull();
    expect(entityPolyline(legacy)).toEqual(splinePolyline(legacy.points, 16, false));
  });

  it("a malformed list (wrong length) is ignored by the drawing", () => {
    const c = cases.find((x) => x.name === "open")!;
    const bad = { ...c.spline, tangents: c.spline.tangents!.slice(1) };
    expect(entityPolyline(bad)).toEqual(splinePolyline(bad.points, 16, false));
  });

  it("a handle bends only the two spans either side of its point", () => {
    const pts = xy([[0, 0], [10, 8], [25, 6], [40, -4], [55, 3], [70, 0]]);
    const plain: Spline = { type: "spline", id: "s", points: pts, asDrawn: true };
    const one: Spline = { ...plain, tangents: [null, null, { x: 5, y: 20 }, null, null, null] };
    const a = entityPolyline(plain), b = entityPolyline(one);
    // spans 0 and 3, 4 are untouched (samples 0..16 and 48..80); 1 and 2 move
    expect(b.slice(0, 17)).toEqual(a.slice(0, 17));
    expect(b.slice(48)).toEqual(a.slice(48));
    expect(worstGap(b.slice(17, 48), a.slice(17, 48))).toBeGreaterThan(0.5);
  });

  it("splineTangentAt reads the handle, or the automatic tangent (the end's is (P1 - P0) / 2)", () => {
    const sp: Spline = { type: "spline", id: "s", points: xy([[0, 0], [10, 8], [25, 6]]), asDrawn: true, tangents: [null, { x: 1, y: 2 }, null] };
    expect(splineTangentAt(sp, 0)).toEqual({ x: 5, y: 4 });
    expect(splineTangentAt(sp, 1)).toEqual({ x: 1, y: 2 });
    expect(splineTangentAt(sp, 2)).toEqual({ x: 7.5, y: -1 });
  });

  it("a fit point inserted on a handled span lands on the curve as drawn", () => {
    const sp = cases.find((x) => x.name === "open")!.spline;
    const poly = entityPolyline(sp);
    const aim = poly[8]!; // half way along span 0, which has a handle at point 0
    const ins = splineInsertion(sp, { x: aim.x + 0.01, y: aim.y + 0.01 })!;
    expect(ins.index).toBe(1);
    expect(Math.hypot(ins.point.x - aim.x, ins.point.y - aim.y)).toBeLessThan(0.05);
  });
});

describe("spline tangent handles: copies and edits", () => {
  it("splineTangents copies plain numbers, maps each vector, and is empty with none set", () => {
    expect(splineTangents({})).toEqual({});
    expect(splineTangents({ tangents: [null, null] })).toEqual({});
    const src = { tangents: [{ x: 1, y: 2 }, null] };
    const out = splineTangents(src, (v) => ({ x: -v.y, y: v.x }));
    expect(out).toEqual({ tangents: [{ x: -2, y: 1 }, null] });
    expect(out.tangents![0]).not.toBe(src.tangents[0]);
  });

  it("spliceTangents keeps each handle on its point as points go in and out", () => {
    const e = { tangents: [{ x: 1, y: 0 }, null, { x: 0, y: 3 }] };
    expect(spliceTangents(e, 1, 0, 1)).toEqual({ tangents: [{ x: 1, y: 0 }, null, null, { x: 0, y: 3 }] });
    expect(spliceTangents(e, 1, 1, 0)).toEqual({ tangents: [{ x: 1, y: 0 }, { x: 0, y: 3 }] });
    expect(spliceTangents({ tangents: [null, { x: 1, y: 1 }, null] }, 1, 1, 0)).toEqual({});
    expect(spliceTangents({}, 1, 0, 1)).toEqual({});
  });

  // the effect, not the call: the copy's DRAWN curve is the source's drawn
  // curve moved the same way
  const src = cases.find((x) => x.name === "open")!.spline;
  const srcPoly = entityPolyline(src);
  it("a translated copy draws the source's curve moved", () => {
    const got = entityPolyline(translated(src, 7, -3, "c") as Spline);
    expect(worstGap(got, srcPoly.map((p) => ({ x: p.x + 7, y: p.y - 3 })))).toBeLessThan(1e-9);
  });
  it("a rotated copy draws the source's curve turned", () => {
    const a = 0.7, co = Math.cos(a), si = Math.sin(a), cx = 4, cy = 9;
    const R = (p: { x: number; y: number }) => ({ x: cx + (p.x - cx) * co - (p.y - cy) * si, y: cy + (p.x - cx) * si + (p.y - cy) * co });
    const got = entityPolyline(rotated(src, cx, cy, a, "c")[0] as Spline);
    expect(worstGap(got, srcPoly.map(R))).toBeLessThan(1e-9);
  });
  it("a scaled copy (negative too) draws the source's curve scaled", () => {
    for (const f of [2.5, -0.5]) {
      const got = entityPolyline(scaled(src, 3, 1, f, "c") as Spline);
      expect(worstGap(got, srcPoly.map((p) => ({ x: 3 + (p.x - 3) * f, y: 1 + (p.y - 1) * f })))).toBeLessThan(1e-9);
    }
  });
});
