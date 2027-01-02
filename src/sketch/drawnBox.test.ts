// What Fit frames of an open sketch: the drawing, in world space, and not the
// 1000 mm of synthetic axes that every session carries.
import { describe, expect, it } from "vitest";
import { SketchMode } from "./sketchMode";
import { SketchPlane } from "./plane";
import { originGeometry } from "./origin";
import type { PlaneSpec } from "../types";

function box(plane: PlaneSpec, entities: unknown[], patterns: unknown[] = [], active = true) {
  const s = Object.assign(Object.create(SketchMode.prototype), {
    active,
    plane: new SketchPlane(plane),
    entities: [...originGeometry(), ...entities],
    allPatterns: () => patterns,
    store: { document: { parameters: {} } },
  }) as SketchMode;
  const b = s.drawnBox();
  return b.isEmpty() ? null : [b.min.toArray(), b.max.toArray()].map((v) => v.map((n) => Math.round(n * 1e6) / 1e6 + 0));
}
const RECT = { type: "rectangle", id: "r1", x: 25, y: 15, width: 30, height: 20 };

describe("SketchMode.drawnBox", () => {
  it("is empty with nothing drawn, and with no sketch open", () => {
    expect(box("XY", [])).toBeNull();
    expect(box("XY", [RECT], [], false)).toBeNull();
  });
  it("is the drawing, on a base plane and on a face's own plane", () => {
    expect(box("XY", [RECT])).toEqual([[10, 5, 0], [40, 25, 0]]);
    const wall: PlaneSpec = { origin: [0, 35, 0], normal: [0, -1, 0], xdir: [1, 0, 0] };
    expect(box(wall, [RECT])).toEqual([[10, 35, 5], [40, 35, 25]]);
  });
  it("takes in a lone point, a projected curve, and a text before its glyphs arrive", () => {
    expect(box("XY", [
      { type: "point", id: "p1", x: -3, y: 4 },
      { type: "projected", id: "j1", curve: { kind: "line", x1: 0, y1: 0, x2: 50, y2: 1 } },
      { type: "text", id: "t1", text: "A", x: 7, y: -9, height: 10, angle: 0 },
    ])).toEqual([[-3, -9, 0], [50, 4, 0]]);
  });
});
