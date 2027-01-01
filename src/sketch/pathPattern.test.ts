// Pattern on Path: where the copies land, checked from first principles
// rather than against a recording (sketchPatternParity.test.ts is the
// recording, shared with the sidecar). Every test reads real copy positions
// off real paths.
import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { expandPattern } from "./pattern";
import { resolveEntities } from "./resolve";
import { splinePolyline } from "./spline";
import { pathChain } from "./pathPattern";
import type { ResolvedEntity } from "./snap";
import type { Feature, Params, SketchPattern } from "../types";

type Circle = Extract<ResolvedEntity, { type: "circle" }>;
type PathPat = Extract<SketchPattern, { type: "patternPath" }>;
type SketchFeature = Extract<Feature, { type: "sketch" }>;

const circle = (id: string, x: number, y: number, radius = 2): ResolvedEntity => ({ type: "circle", id, x, y, radius });
const line = (id: string, x1: number, y1: number, x2: number, y2: number): ResolvedEntity => ({ type: "line", id, x1, y1, x2, y2 });

function copies(pat: PathPat, ents: ResolvedEntity[], params: Params = {}) {
  return expandPattern(pat, new Map(ents.map((e) => [e.id, e])), params);
}
const centres = (out: ResolvedEntity[]) => (out as Circle[]).map((c) => [c.x, c.y]);

describe("Pattern on Path: fit mode spreads the count over the path", () => {
  it("6 circles on a 250 mm line land at 0, 50, 100, 150, 200, 250", () => {
    const out = copies({ id: "p", type: "patternPath", sources: ["C"], path: ["L"], count: 6 }, [line("L", 0, 0, 250, 0), circle("C", 0, 0)]);
    // the source is the one at 0; the five copies are the rest
    expect(out.map((e) => e.type)).toEqual(["circle", "circle", "circle", "circle", "circle"]);
    const xs = centres(out).map(([x, y]) => { expect(y).toBeCloseTo(0, 9); return x; });
    [50, 100, 150, 200, 250].forEach((want, i) => expect(xs[i]).toBeCloseTo(want, 9));
    // the copies keep the source's size
    expect((out as Circle[]).every((c) => c.radius === 2)).toBe(true);
  });

  it("8 copies round a closed circle are C/8 apart, with none doubled at the seam", () => {
    const R = 40;
    const out = copies(
      { id: "p", type: "patternPath", sources: ["C"], path: ["P"], count: 8 },
      [{ type: "circle", id: "P", x: 0, y: 0, radius: R }, circle("C", R, 0)],
    );
    const pts = [[R, 0], ...centres(out)];
    expect(pts).toHaveLength(8); // 7 copies + the source, not 8 copies
    const C = 2 * Math.PI * R;
    // every one on the path, and each the arc C/8 on from the last, round to the first
    for (let i = 0; i < 8; i++) {
      const [x, y] = pts[i]!, [nx, ny] = pts[(i + 1) % 8]!;
      expect(Math.hypot(x!, y!)).toBeCloseTo(R, 9);
      const arc = R * Math.acos((x! * nx! + y! * ny!) / (R * R));
      expect(arc).toBeCloseTo(C / 8, 9);
    }
    // no two in the same place (the seam is where a doubled copy would sit)
    for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) {
      expect(Math.hypot(pts[i]![0]! - pts[j]![0]!, pts[i]![1]! - pts[j]![1]!)).toBeGreaterThan(1);
    }
  });

  it("measures TRUE arc length round a chain of line, arc and line, not parameter or chord", () => {
    // a U: 100 mm, a half circle of radius 25 (78.54 mm), 100 mm, stored in a
    // muddled order and directions; the clicked curve (first id) leads
    const ents = [
      line("bottom", 0, 0, 100, 0),
      { type: "arc", id: "bend", x1: 100, y1: 50, x2: 100, y2: 0, mx: 125, my: 25 } as ResolvedEntity,
      line("top", 100, 50, 0, 50),
      circle("C", 0, 0),
    ];
    const chain = pathChain(["bottom", "top", "bend"], new Map(ents.map((e) => [e.id, e])), new Set(["C"]))!;
    const L = 200 + Math.PI * 25;
    expect(chain.len).toBeCloseTo(L, 9);
    expect(chain.closed).toBe(false);
    const out = copies({ id: "p", type: "patternPath", sources: ["C"], path: ["bottom", "top", "bend"], count: 5 }, ents);
    // stations at L/4 steps from (0,0): 69.63 along the bottom, then on the
    // bend, then on the top, then the top's far end (0,50)
    const step = L / 4;
    const at = (s: number): [number, number] => {
      if (s <= 100) return [s, 0];
      if (s <= 100 + Math.PI * 25) {
        const a = -Math.PI / 2 + (s - 100) / 25;
        return [100 + 25 * Math.cos(a), 25 + 25 * Math.sin(a)];
      }
      return [100 - (s - 100 - Math.PI * 25), 50];
    };
    centres(out).forEach(([x, y], i) => {
      const [ex, ey] = at(step * (i + 1));
      expect(x).toBeCloseTo(ex, 9);
      expect(y).toBeCloseTo(ey, 9);
    });
  });

  it("on a spline, copies are equal ARC LENGTHS apart and sit on the drawn curve", () => {
    const points = [{ x: 0, y: 0 }, { x: 30, y: 20 }, { x: 60, y: -10 }, { x: 100, y: 15 }, { x: 130, y: 0 }];
    const ents = [{ type: "spline", id: "S", points, asDrawn: true } as ResolvedEntity, circle("C", 0, 0)];
    const out = copies({ id: "p", type: "patternPath", sources: ["C"], path: ["S"], count: 7 }, ents);
    // an independent, much finer walk of the same drawn curve
    const fine = splinePolyline(points, 4000);
    const cum = [0];
    for (let i = 1; i < fine.length; i++) cum.push(cum[i - 1]! + fine[i]!.distanceTo(fine[i - 1]!));
    const L = cum[cum.length - 1]!;
    const along = (x: number, y: number) => {
      let best = Infinity, s = 0;
      fine.forEach((q, i) => { const d = q.distanceTo(new THREE.Vector2(x, y)); if (d < best) { best = d; s = cum[i]!; } });
      return { s, off: best };
    };
    const ss = [0, ...centres(out).map(([x, y]) => {
      const a = along(x!, y!);
      expect(a.off).toBeLessThan(0.01); // on the curve
      return a.s;
    })];
    for (let i = 1; i < ss.length; i++) expect(ss[i]! - ss[i - 1]!).toBeCloseTo(L / 6, 1);
    expect(ss[6]).toBeCloseTo(L, 1);
  });
});

describe("Pattern on Path: a path with tangent handles", () => {
  type Spline = Extract<ResolvedEntity, { type: "spline" }>;
  const sp = (pts: [number, number][], tans: ([number, number] | null)[], extra: Partial<Spline> = { asDrawn: true }): Spline =>
    ({ type: "spline", id: "S", points: pts.map(([x, y]) => ({ x, y })), tangents: tans.map((q) => (q ? { x: q[0], y: q[1] } : null)), ...extra });
  const PTS: [number, number][] = [[0, 0], [30, 20], [60, -10], [100, 15], [130, 0]];

  /** the drawn curve (splinePolyline is what the sketch draws), walked finely */
  const walk = (s: Spline, handles = true) => {
    const fine = splinePolyline(s.points, 4000, s.closed === true, handles ? s.tangents : null);
    const cum = [0];
    for (let i = 1; i < fine.length; i++) cum.push(cum[i - 1]! + fine[i]!.distanceTo(fine[i - 1]!));
    return {
      len: cum[cum.length - 1]!,
      at: (x: number, y: number) => {
        let best = Infinity, k = 0;
        fine.forEach((q, i) => { const d = Math.hypot(q.x - x, q.y - y); if (d < best) { best = d; k = i; } });
        const a = fine[Math.max(0, k - 1)]!, b = fine[Math.min(fine.length - 1, k + 1)]!;
        return { s: cum[k]!, off: best, ang: Math.atan2(b.y - a.y, b.x - a.x) };
      },
    };
  };

  const cases: [string, Spline, number][] = [
    ["open", sp(PTS, [[10, 90], null, [-20, -80], null, null]), 7],
    ["two points", sp([[0, 0], [80, 0]], [[60, 120], null]), 5],
    ["closed", sp([[0, 0], [40, -10], [70, 20], [40, 50], [-5, 35]], [[70, -60], null, null, [-90, 10], null], { asDrawn: true, closed: true }), 6],
  ];
  for (const [name, s, count] of cases) {
    it(`${name}: copies sit on the HANDLED curve, equal arc lengths apart`, () => {
      const out = copies({ id: "p", type: "patternPath", sources: ["C"], path: ["S"], count }, [s, circle("C", 0, 0)]);
      const drawn = walk(s), plain = walk(s, false);
      const step = drawn.len / (s.closed ? count : count - 1);
      let offPlain = 0;
      centres(out).forEach(([x, y], i) => {
        const a = drawn.at(x!, y!);
        expect(a.off).toBeLessThan(0.02);
        if (s.closed || i < count - 2) expect(Math.abs(a.s - step * (i + 1))).toBeLessThan(0.1);
        offPlain = Math.max(offPlain, plain.at(x!, y!).off);
      });
      expect(offPlain).toBeGreaterThan(2); // the automatic curve is somewhere else
    });
  }

  it("Follow path turns each copy with the handled curve's tangent", () => {
    const s = cases[0]![1];
    const seg = { type: "line", id: "T", x1: -1, y1: 0, x2: 1, y2: 0 } as ResolvedEntity; // centred on the path's start
    const out = copies({ id: "p", type: "patternPath", sources: ["T"], path: ["S"], count: 7, orient: true }, [s, seg]);
    const drawn = walk(s), a0 = Math.atan2(90, 10); // the start handle's direction
    (out as Extract<ResolvedEntity, { type: "line" }>[]).slice(0, -1).forEach((l) => {
      const want = drawn.at((l.x1 + l.x2) / 2, (l.y1 + l.y2) / 2).ang - a0;
      expect(Math.cos(Math.atan2(l.y2 - l.y1, l.x2 - l.x1) - want)).toBeGreaterThan(0.9999);
    });
  });

  it("a spline that does not build as drawn has no handles to follow", () => {
    const tans: ([number, number] | null)[] = [[10, 90], null, null, null, null];
    const run = (s: Spline) => centres(copies({ id: "p", type: "patternPath", sources: ["C"], path: ["S"], count: 5 }, [s, circle("C", 0, 0)]));
    expect(run(sp(PTS, tans, {}))).toEqual(run(sp(PTS, [null, null, null, null, null])));
  });
});

describe("Pattern on Path: spacing mode", () => {
  it("puts one every spacing from the source and stops at the end of an open path", () => {
    const out = copies(
      { id: "p", type: "patternPath", sources: ["C"], path: ["L"], count: 10, mode: "spacing", spacing: 40 },
      [line("L", 0, 0, 250, 0), circle("C", 0, 0)],
    );
    expect(centres(out).map(([x]) => x)).toEqual([40, 80, 120, 160, 200, 240]);
  });

  it("round a closed path, never comes back onto the source", () => {
    const out = copies(
      { id: "p", type: "patternPath", sources: ["C"], path: ["R"], count: 20, mode: "spacing", spacing: 50 },
      [{ type: "rectangle", id: "R", x: 0, y: 0, width: 100, height: 50 }, circle("C", -50, -25)],
    );
    // a 300 mm loop at 50 mm: 50..250, five copies; 300 would be the source again
    expect(out).toHaveLength(5);
  });
});

describe("Pattern on Path: follows the path, and re-spreads", () => {
  const feature = (params: Partial<PathPat> = {}): SketchFeature => ({
    id: "sk", type: "sketch", plane: "XY",
    entities: [
      { type: "line", id: "L", x1: 0, y1: 0, x2: "len", y2: 0 },
      { type: "circle", id: "C", x: 0, y: 0, radius: 2 },
    ],
    patterns: [{ id: "p", type: "patternPath", sources: ["C"], path: ["L"], count: 6, ...params }],
  });
  const copiesOf = (f: SketchFeature, params: Params) =>
    resolveEntities(f, params).filter((e) => e.id.startsWith("p#")) as Circle[];

  it("editing the path moves the copies", () => {
    expect(copiesOf(feature(), { len: 250 }).map((c) => c.x)).toEqual([50, 100, 150, 200, 250]);
    expect(copiesOf(feature(), { len: 500 }).map((c) => c.x)).toEqual([100, 200, 300, 400, 500]);
  });

  it("changing the count re-spreads them over the same path", () => {
    expect(copiesOf(feature({ count: 3 }), { len: 250 }).map((c) => c.x)).toEqual([125, 250]);
    expect(copiesOf(feature({ count: 11 }), { len: 250 }).map((c) => c.x)).toEqual([25, 50, 75, 100, 125, 150, 175, 200, 225, 250]);
  });

  it("a path that is gone leaves no copies, and a document without the pattern is untouched", () => {
    const f = feature();
    f.entities = f.entities.filter((e) => e.id !== "L");
    expect(copiesOf(f, { len: 250 })).toEqual([]);
  });
});

describe("Pattern on Path: follow path orientation", () => {
  it("off, a slot keeps its direction; on, it turns with the tangent", () => {
    const R = 30;
    const ents: ResolvedEntity[] = [
      { type: "circle", id: "P", x: 0, y: 0, radius: R },
      // a slot lying ACROSS the path at (R,0), pointing outward along x
      { type: "slot", id: "S", x1: R - 3, y1: 0, x2: R + 3, y2: 0, width: 2 },
    ];
    const base = { id: "p", type: "patternPath" as const, sources: ["S"], path: ["P"], count: 4 };
    type Slot = Extract<ResolvedEntity, { type: "slot" }>;
    const flat = copies(base, ents) as Slot[];
    const turned = copies({ ...base, orient: true }, ents) as Slot[];
    for (const s of flat) expect(s.y2 - s.y1).toBeCloseTo(0, 9); // still along x
    turned.forEach((s, i) => {
      // still pointing outward from the centre: radial, as the source is to the path
      const mx = (s.x1 + s.x2) / 2, my = (s.y1 + s.y2) / 2;
      const a = ((i + 1) * Math.PI) / 2;
      expect(mx).toBeCloseTo(R * Math.cos(a), 9);
      expect(my).toBeCloseTo(R * Math.sin(a), 9);
      const dir = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
      expect(Math.cos(dir - a)).toBeCloseTo(1, 9);
    });
  });
});

// The preview and the build are two maths libraries that differ in the last
// bit, so a choice on an exact tie has to have a stated winner. The parity
// fixture's tie-* cases hold both sides to it; these say what it is.
describe("Pattern on Path: a tie goes one stated way", () => {
  type Poly = Extract<ResolvedEntity, { type: "polygon" }>;
  const deg = (r: number) => (((r * 180) / Math.PI) % 360 + 360) % 360;

  for (const sides of [3, 5, 6, 8, 9]) {
    for (const angle of [0, 15, 90]) {
      it(`${sides} corners from ${angle} degrees: each copy turns one corner more than the last`, () => {
        for (let corner = 0; corner < sides; corner++) {
          const a = (angle * Math.PI) / 180 + (corner / sides) * 2 * Math.PI;
          const ents: ResolvedEntity[] = [
            { type: "polygon", id: "P", x: 50, y: 50, radius: 30, sides, angle },
            { type: "polygon", id: "S", x: 50 + 35 * Math.cos(a), y: 50 + 35 * Math.sin(a), radius: 3, sides: 5, angle: 0 },
          ];
          const out = copies({ id: "p", type: "patternPath", sources: ["S"], path: ["P"], count: sides, orient: true }, ents) as Poly[];
          expect(out).toHaveLength(sides - 1);
          out.forEach((c, i) => {
            const turn = deg((c.angle * Math.PI) / 180), want = (360 / sides) * (i + 1);
            expect(turn, `corner ${corner}, copy ${i}`).toBeCloseTo(want, 6);
            // turned about the corner, so still outside it, 35 mm from the centre
            expect(Math.hypot(c.x - 50, c.y - 50)).toBeCloseTo(35, 6);
          });
        }
      });
    }
  }

  it("from the middle of a symmetric arc or spline, the copies run forward along the path", () => {
    const spline = { type: "spline", id: "P", asDrawn: true, points: [[-20, 0], [-10, 10], [0, 12.5], [10, 10], [20, 0]].map(([x, y]) => ({ x, y })) } as ResolvedEntity;
    for (const [path, y] of [[{ type: "arc", id: "P", x1: -25, y1: 0, x2: 25, y2: 0, mx: 0, my: 5 } as ResolvedEntity, 5], [spline, 12.5]] as const) {
      const out = copies({ id: "p", type: "patternPath", sources: ["C"], path: ["P"], count: 3, mode: "spacing", spacing: 7.5 }, [path, circle("C", 0, y)]);
      const xs = centres(out).map(([x]) => x!);
      expect(xs).toHaveLength(2);
      expect(xs[0]).toBeGreaterThan(7);
      expect(xs[1]).toBeGreaterThan(xs[0]!);
    }
  });

  it("a source as near two places on the path is measured from the first", () => {
    // the centre of a square: the bottom side, drawn first, and its middle
    const out = copies({ id: "p", type: "patternPath", sources: ["C"], path: ["R"], count: 4 },
      [{ type: "rectangle", id: "R", x: 10, y: 20, width: 30, height: 30 }, circle("C", 10, 20)]);
    const want = [[25, 35], [10, 50], [-5, 35]]; // a quarter of the loop each, from the bottom middle
    centres(out).forEach(([x, y], i) => {
      expect(x).toBeCloseTo(want[i]![0]!, 9);
      expect(y).toBeCloseTo(want[i]![1]!, 9);
    });
  });
});
