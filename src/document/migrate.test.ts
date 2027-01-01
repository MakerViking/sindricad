import { describe, it, expect } from "vitest";
import { FORMAT_VERSION, migrateDocument, savedVersion } from "./migrate";
import type { CadDocument, Feature, SketchConstraint, SketchEntity } from "../types";
import { t } from "../i18n";

const v1 = (doc: Partial<CadDocument>): CadDocument =>
  ({ parameters: {}, features: [], ...doc }) as CadDocument; // no version field = v1

describe("migrateDocument", () => {
  it("converts polygon.angle radians → degrees for v1 docs only", () => {
    const doc = v1({
      features: [{ id: "f1", type: "sketch", plane: "XY", entities: [
        { type: "polygon", id: "e1", x: 0, y: 0, radius: 10, sides: 6, angle: Math.PI / 2 },
      ] }],
    });
    migrateDocument(doc);
    const poly = (doc.features[0] as { entities: { angle: number }[] }).entities[0]!;
    expect(poly.angle).toBeCloseTo(90);

    const already = v1({ version: 2, features: [{ id: "f1", type: "sketch", plane: "XY", entities: [
      { type: "polygon", id: "e1", x: 0, y: 0, radius: 10, sides: 6, angle: 90 },
    ] }] });
    migrateDocument(already);
    expect((already.features[0] as { entities: { angle: number }[] }).entities[0]!.angle).toBe(90);
  });

  it("warns and leaves newer-version docs untouched", () => {
    const doc = v1({ version: FORMAT_VERSION + 1, parameters: { w: 4 } });
    const warnings = migrateDocument(doc);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toMatch(/newer version/);
    expect(doc.paramDefs).toBeUndefined();
  });

  it("converts bare-name feature fields to dN model params and seeds user params", () => {
    const doc = v1({
      parameters: { thickness: 5 },
      features: [
        { id: "f2", type: "extrude", sketch: "f1", distance: "thickness", operation: "new" },
        { id: "f4", type: "extrude", sketch: "f1", distance: "thickness", operation: "cut" },
      ],
    });
    migrateDocument(doc);
    expect((doc.features[0] as { distance: number }).distance).toBe(5);
    expect((doc.features[1] as { distance: number }).distance).toBe(5);
    expect(doc.paramDefs!["thickness"]).toEqual({ expr: "5", value: 5, unit: "mm" });
    expect(doc.paramDefs!["d1"]).toEqual({
      expr: "thickness", value: 5, unit: "mm",
      target: { kind: "feature", feature: "f2", field: "distance" },
    });
    expect(doc.paramDefs!["d2"]!.target).toEqual({ kind: "feature", feature: "f4", field: "distance" });
  });

  it("binds rigid-entity fields but leaves solved geometry on the legacy path", () => {
    const doc = v1({
      parameters: { r: 8, width: 40 },
      features: [{ id: "f1", type: "sketch", plane: "XY", entities: [
        { type: "polygon", id: "e1", x: 0, y: 0, radius: "r", sides: 6, angle: 0 },
        { type: "rectangle", id: "e2", width: "width", height: 20, x: 0, y: 0 },
      ] }],
    });
    migrateDocument(doc);
    const [poly, rect] = (doc.features[0] as { entities: Record<string, unknown>[] }).entities;
    expect(poly!["radius"]).toBe(8); // bound: solver never writes rigid shapes
    expect(rect!["width"]).toBe("width"); // NOT bound: the solver owns rectangles
    const dPoly = Object.values(doc.paramDefs!).find((d) => d.target?.kind === "entity");
    expect(dPoly?.target).toEqual({ kind: "entity", sketch: "f1", entity: "e1", field: "radius" });
  });

  it("stamps ids on dimension constraints and keeps existing ones", () => {
    const doc = v1({
      features: [{ id: "f1", type: "sketch", plane: "XY", entities: [], constraints: [
        { type: "distance", id: "c7", line: "e1", value: 10 },
        { type: "radius", e: "e2", value: 4 },
        { type: "horizontal", line: "e1" }, // not a dim: no id
      ] }],
    });
    migrateDocument(doc);
    const cs = (doc.features[0] as { constraints: Record<string, unknown>[] }).constraints;
    expect(cs[0]!["id"]).toBe("c7");
    expect(cs[1]!["id"]).toMatch(/^c\d+$/);
    expect(cs[1]!["id"]).not.toBe("c7"); // loaded ids are reserved before stamping
    expect(cs[2]!["id"]).toBeUndefined();
  });

  it("is idempotent and leaves empty docs without a paramDefs key", () => {
    const doc = v1({
      parameters: { thickness: 5 },
      features: [{ id: "f2", type: "extrude", sketch: "f1", distance: "thickness", operation: "new" }],
    });
    migrateDocument(doc);
    const once = JSON.stringify(doc);
    migrateDocument(doc);
    expect(JSON.stringify(doc)).toBe(once);

    const empty = v1({});
    migrateDocument(empty);
    expect("paramDefs" in empty).toBe(false);
  });

  it("v3 (projected entities) is a no-op stamp: v3 docs pass through unchanged, twice", () => {
    // Pins the current format so a version bump has to come past these tests.
    // v5 moved geometry OUT of the document (inline base64 `brep` -> the `geom`
    // content hash carried in the container), but a v3 document still passes
    // through migrateDocument untouched: `brep` is still READ, so nothing here
    // rewrites it. v6 (shape operands) and v7 (a primitive's centre) are
    // stamps too, each only on a document that uses it. v8 (two-point
    // alignments) rewrites only zero X/Y distances, and v9 (points on the
    // origin) only adds a join for a point lying on the origin, which this
    // document has none of. v10 (canvases) migrates nothing: it is stamped
    // only on a document that holds a canvas. Nor does v11 (spline tangent
    // handles): stamped only on a document with a handle set. Nor does v12
    // (body appearance): stamped only on a document with an appearance set. Nor
    // does v13 (Pattern on Path): stamped only on a document that holds one.
    expect(FORMAT_VERSION).toBe(13);
    const doc = v1({
      version: 3,
      features: [{ id: "f1", type: "sketch", plane: "XY", entities: [
        { type: "projected", id: "p1",
          source: { kind: "edge", body: "body1",
            sel: { kind: "edge", by: "match", fp: { mid: [0, 0, 0], dir: [1, 0, 0] } } },
          curve: { kind: "line", x1: 0, y1: 0, x2: 20, y2: 0 } },
      ] }],
    });
    const before = JSON.stringify(doc);
    expect(migrateDocument(doc)).toEqual([]); // in-format: no warnings
    expect(JSON.stringify(doc)).toBe(before);
    migrateDocument(doc); // idempotent
    expect(JSON.stringify(doc)).toBe(before);
  });

  it("v4 (offset constraint + sketch planeId) is a no-op stamp too", () => {
    const doc = v1({
      version: 4,
      features: [
        { id: "dp", type: "datumPlane", plane: "XY", offset: 12 },
        // planeId keeps the datum link; plane stays as the resolved cache
        { id: "f1", type: "sketch", planeId: "dp",
          plane: { origin: [0, 0, 12], normal: [0, 0, 1], xdir: [1, 0, 0] },
          entities: [{ type: "circle", id: "c1", radius: 5, x: 0, y: 0 },
                     { type: "circle", id: "c2", radius: 7, x: 0, y: 0 }],
          constraints: [{ type: "offset", id: "k1", pairs: [{ src: "c1", cpy: "c2" }], value: 2 }] },
      ],
    });
    const before = JSON.stringify(doc);
    expect(migrateDocument(doc)).toEqual([]); // in-format: no warnings
    expect(JSON.stringify(doc)).toBe(before);
    migrateDocument(doc); // idempotent
    expect(JSON.stringify(doc)).toBe(before);
  });

  it("v13 only for a document with a Pattern on Path, and the build before it warns on one", () => {
    const doc = (type: string) => v1({ features: [{ id: "s", type: "sketch", plane: "XY",
      entities: [{ type: "line", id: "L", x1: 5, y1: 5, x2: 50, y2: 5 }, { type: "circle", id: "C", x: 5, y: 5, radius: 1 }],
      patterns: [type === "patternPath"
        ? { id: "p", type, sources: ["C"], path: ["L"], count: 4 }
        : { id: "p", type: "patternCircular", sources: ["C"], cx: 0, cy: 0, count: 4, angle: 360 }] }] });
    expect(savedVersion(doc("patternCircular").features)).toBe(5);
    expect(savedVersion(doc("patternPath").features)).toBe(13);
    expect(migrateDocument({ ...doc("patternPath"), version: 13 }, 12).length).toBeGreaterThan(0);
    expect(migrateDocument({ ...doc("patternPath"), version: 13 })).toEqual([]);
  });

  it("the sketch/datum `face` anchor does NOT bump FORMAT_VERSION", () => {
    // GH #52 adds one optional key to two feature arms — the same shape as the
    // v3->v4 `planeId` addition above, and it gets the same answer: no bump.
    // A bump costs every OLDER build the "made by a newer version — unknown data
    // may be lost" warning on EVERY document the new build saves, including the
    // overwhelming majority that carry no anchor at all. `plane` stays written
    // as the resolved cache, so an old build still places the sketch correctly;
    // it simply stops following the face. (v6 does not undo this: it is
    // stamped only on a document that names a shape's corner, centre or side,
    // savedVersion below.)
    const doc = v1({
      version: 5,
      features: [
        { id: "b1", type: "box", length: 20, width: 20, height: 10 },
        { id: "s1", type: "sketch",
          plane: { origin: [0, 0, 5], normal: [0, 0, 1], xdir: [1, 0, 0] },
          face: { kind: "face", by: "nearest", point: [9.5, 0, 5], body: "body1" },
          entities: [{ type: "circle", id: "c1", radius: 3, x: 0, y: 0 }] },
        { id: "dp1", type: "datumPlane", plane: "XY", offset: 4,
          face: { kind: "face", by: "nearest", point: [9.5, 0, 5], body: "body1" } },
      ],
    });
    expect(savedVersion(doc.features)).toBe(5);
    const before = JSON.stringify(doc);
    expect(migrateDocument(doc)).toEqual([]); // in-format: no warnings
    expect(JSON.stringify(doc)).toBe(before); // and not one byte rewritten
    migrateDocument(doc); // idempotent
    expect(JSON.stringify(doc)).toBe(before);
  });
});

// Round 3 decision R1. What the tools make is pinned in io/olderBuildFormat
// (clicks, Finish, Save); this is every other spelling the document allows,
// against the sketch it sits in.
describe("savedVersion: v6 only for a sketch that names a shape's corner, centre or side", () => {
  const ents: SketchEntity[] = [
    { type: "polygon", id: "H", x: 0, y: 0, radius: 10, sides: 6, angle: 0 },
    { type: "slot", id: "S", x1: 10, y1: 0, x2: 40, y2: 0, width: 6 },
    { type: "rectangle", id: "R", x: 10, y: 5, width: 40, height: 20 },
    { type: "line", id: "l", x1: 30, y1: 20, x2: 40, y2: 30 },
    { type: "circle", id: "c", x: 0, y: 30, radius: 4 },
  ];
  const sketch = (...constraints: SketchConstraint[]): Feature[] =>
    [{ id: "f1", type: "sketch", plane: "XY", entities: ents, constraints }];

  it.each<[string, SketchConstraint]>([
    ["a polygon's corner dimensioned", { type: "p2pDistance", e1: "H", p1: 2, e2: "l", p2: 0, value: 12 }],
    ["a REFERENCE dimension to a polygon's centre", { type: "p2pDistance", e1: "H", p1: -1, e2: "l", p2: 0, value: 12, driven: true }],
    ["a slot side's end (the only spelling it has)", { type: "p2lDistance", e: "S~0", p: 0, line: "l", value: 5 }],
    ["a slot's axis", { type: "vertical", line: "S~2" }],
    ["a polygon's side in an offset", { type: "offset", pairs: [{ src: "H~1", cpy: "l" }], value: 2 }],
    ["a point on a polygon's side", { type: "pointOn", e: "l", p: 0, curve: "H~3" }],
    ["a point on a rectangle's side", { type: "pointOn", e: "l", p: 0, curve: "R~1" }],
    ["a rectangle's centre, second operand", { type: "coincident", e1: "l", p1: 1, e2: "R", p2: 4 }],
    ["a rectangle's centre fixed", { type: "fix", e: "R", p: 4 }],
  ])("%s", (_name, c) => {
    expect(savedVersion(sketch(c))).toBe(6);
  });

  it.each<[string, SketchConstraint[]]>([
    ["no constraints, polygon and slot drawn", []],
    ["a rectangle's corners and sides", [
      { type: "coincident", e1: "R", p1: 3, e2: "l", p2: 0 },
      { type: "parallel", l1: "R~0", l2: "l" },
      { type: "p2pDistance", e1: "R", p1: 0, e2: "R", p2: 2, value: 20 },
    ]],
    // an older build keeps a pointOn it does not know in the file (its
    // pruneConstraints' default arm): it stops holding it, it does not lose it
    ["a point on a plain line or circle", [
      { type: "pointOn", e: "l", p: 0, curve: "c" },
      { type: "pointOn", e: "c", p: 0, curve: "l" },
    ]],
  ])("%s stays v5", (_name, cs) => {
    expect(savedVersion(sketch(...cs))).toBe(5);
  });

  it("a polygon's number a parameter sets is no constraint: v5", () => {
    // the rigid-shape numbers bind through paramDefs, not through a constraint
    const poly: SketchEntity = { type: "polygon", id: "H", x: 0, y: 0, radius: "r", sides: 6, angle: 0 };
    expect(savedVersion([{ id: "f1", type: "sketch", plane: "XY", entities: [poly] }])).toBe(5);
  });

  it("this build reads v6 without a word; the build before it warns", () => {
    const doc = (): CadDocument => ({ version: 6, parameters: {}, features: sketch({ type: "fix", e: "H", p: -1 }) });
    expect(migrateDocument(doc())).toEqual([]);
    expect(migrateDocument(doc(), 5)).toEqual([t("file.warning.newerVersion")]);
  });
});

// Field report 3ff3dc1b. A build before Centre X/Y/Z builds every primitive on
// the origin whatever its x/y/z say, so a document that puts one anywhere else
// is v7 and that build warns on open. At the origin it builds the same there:
// still v5.
describe("savedVersion: v7 only for a primitive placed off the origin", () => {
  const box = { id: "b1", type: "box", length: 20, width: 20, height: 20 };
  it.each<[string, Record<string, unknown>]>([
    ["a new box resting on the grid", { ...box, x: 0, y: 0, z: 10, onGrid: true }],
    ["a box with a typed centre", { ...box, x: 0, y: 0, z: 10 }],
    ["a box moved sideways", { ...box, x: -4 }],
    ["a cylinder", { id: "c1", type: "cylinder", radius: 10, height: 20, y: 3 }],
    ["a sphere", { id: "s1", type: "sphere", radius: 10, z: 10 }],
  ])("%s is v7", (_name, f) => {
    expect(savedVersion([f as unknown as Feature])).toBe(7);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a box saved before the fields", box],
    ["a box placed at the origin", { ...box, x: 0, y: 0, z: 0 }],
  ])("%s stays v5", (_name, f) => {
    expect(savedVersion([f as unknown as Feature])).toBe(5);
  });

  it("this build reads v7 without a word; the build before it warns", () => {
    const doc = (): CadDocument => ({ version: 7, parameters: {}, features: [{ ...box, z: 10 } as unknown as Feature] });
    expect(migrateDocument(doc())).toEqual([]);
    expect(migrateDocument(doc(), 6)).toEqual([t("file.warning.newerVersion")]);
  });
});

// v8 -> v9: only an explicit Coincident (or Fix) holds a point on the origin
// now. A sketch saved before was drawn under the old rule, where whatever lay
// at (0, 0) was merged into the origin's fixed point, so it gets that join.
describe("v8 -> v9: a point lying on the origin in an older file stays held there", () => {
  const sketch = (entities: SketchEntity[], constraints: SketchConstraint[] = []): Feature[] =>
    [{ id: "f1", type: "sketch", plane: "XY", entities, constraints }];
  const doc = (version: number, f: Feature[]): CadDocument => ({ version, parameters: {}, features: f });
  const consOf = (d: CadDocument) => (d.features[0] as Extract<Feature, { type: "sketch" }>).constraints;
  const line: SketchEntity = { type: "line", id: "l", x1: 0, y1: 0, x2: 40, y2: 0 };
  const rect: SketchEntity = { type: "rectangle", id: "R", x: 10, y: 5, width: 20, height: 10 }; // corner 0 at (0, 0)

  it("an older file's line drawn from the origin is joined to it, once, however often it is opened", () => {
    const d = doc(7, sketch([line]));
    expect(migrateDocument(d)).toEqual([]);
    migrateDocument(d);
    expect(consOf(d)).toEqual([{ type: "coincident", e1: "__origin__", p1: 0, e2: "l", p2: 0 }]);
    // nothing in that an older build cannot read
    expect(savedVersion(d.features)).toBe(5);
  });

  it("one join for everything lying there: it is one merged point", () => {
    const d = doc(6, sketch([line, rect]));
    migrateDocument(d);
    expect(consOf(d)).toEqual([{ type: "coincident", e1: "__origin__", p1: 0, e2: "l", p2: 0 }]);
  });

  it("nothing is added where a Coincident or a Fix already holds one of them", () => {
    const held = doc(7, sketch([line, rect], [{ type: "coincident", e1: "R", p1: 0, e2: "__origin__", p2: 0 }]));
    migrateDocument(held);
    expect(consOf(held)).toHaveLength(1);
    const fixed = doc(7, sketch([line], [{ type: "fix", e: "l", p: 0 }]));
    migrateDocument(fixed);
    expect(consOf(fixed)).toEqual([{ type: "fix", e: "l", p: 0 }]);
  });

  it("a point that is only NEAR the origin is left alone", () => {
    const d = doc(7, sketch([{ ...line, x1: 0.01 } as SketchEntity]));
    migrateDocument(d);
    expect(consOf(d)).toEqual([]);
  });

  it("v7 and v8 files (a primitive's placement, two-point alignments) get the join too: drawn under the old rule", () => {
    for (const version of [7, 8]) {
      const d = doc(version, sketch([line]));
      migrateDocument(d);
      expect(consOf(d), `v${version}`).toEqual([{ type: "coincident", e1: "__origin__", p1: 0, e2: "l", p2: 0 }]);
    }
  });

  it("a v9 file's free point on the origin stays free, is saved as v9, and an older build warns", () => {
    const d = doc(9, sketch([line]));
    expect(migrateDocument(d)).toEqual([]);
    expect(consOf(d)).toEqual([]);
    expect(savedVersion(d.features)).toBe(9);
    expect(migrateDocument(doc(9, sketch([line])), 8)).toEqual([t("file.warning.newerVersion")]);
  });
});
