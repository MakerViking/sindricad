// The cache a Plane at Angle / Plane Normal to Edge is saved with is the frame
// the sidecar KEEPS: it takes a body edge's sense from the cache's X (hinge) or
// origin (normal plane), and a normal plane's X from the cache's X, carried
// square onto the edge as it is now (builder._hinge_line, _normal_plane). So
// the cache has to be the plane the sidecar builds when nothing has moved.
//
// The numbers below are the sidecar's own, printed by
// sidecar/test_plane_angle_normal.py for the two edges the review of 457ea51
// reproduced with: the leaning top edge of a 30 x 20 quad (fingerprint
// authored at k = +0.2) and a triangle's hypotenuse at 63 degrees.
import { describe, it, expect } from "vitest";
import { orientLikeFingerprint, planeAtAngle, planeNormalTo, planeThroughLines, planeThroughPoints, type V3 } from "./planeAngle";

const close = (a: readonly number[], b: readonly number[], tol = 1e-9) =>
  a.every((v, i) => Math.abs(v - b[i]!) <= tol);

describe("the cache agrees with the sidecar", () => {
  it("a plane at 90 degrees about the quad's leaning edge, from its top face", () => {
    const dir: V3 = [0.009999500037496875, 0.9999500037496876, 0];
    const p = planeAtAngle([0.1, 10, 10], dir, [0, 0, 1], 90)!;
    // the sidecar's placement, before its offset of 5
    expect(close(p.normal, [0.9999500037496876, -0.009999500037496875, 0])).toBe(true);
    expect(close(p.xdir, dir)).toBe(true);
    expect(close(p.origin, [0.1, 10, 10])).toBe(true);
  });

  it("a plane normal to the triangle's hypotenuse at 63 degrees, halfway along", () => {
    const h = 10 * Math.tan((63 * Math.PI) / 180);
    const fp = { mid: [5, 0, h / 2] as V3, dir: [0.45399049973954686, 0, -0.8910065241883679] as V3 };
    // the viewport hands the edge over in either order; the start is the
    // fingerprint's end 0, the top
    const pts = orientLikeFingerprint([[10, 0, 0], [0, 0, h]], fp.mid, fp.dir);
    expect(pts[0]).toEqual([0, 0, h]);
    const p = planeNormalTo(pts, 0.5, null)!;
    expect(close(p.origin, [5, 0, 9.813052527525752])).toBe(true);
    expect(close(p.normal, [0.45399049973954686, 0, -0.8910065241883679])).toBe(true);
    expect(close(p.xdir, [0, 1, 0])).toBe(true);
  });
});

describe("planeNormalTo at the start of a curve", () => {
  it("an arc's start faces along its tangent, not its first chord", () => {
    // a quarter of a radius-10 circle from (10, 0, 0), in 24 chords: the first
    // chord alone is 3.75 degrees round, so 1.875 degrees off the tangent (+Y)
    const pts: V3[] = [];
    for (let i = 0; i <= 24; i++) {
      const a = (i / 24) * (Math.PI / 2);
      pts.push([10 * Math.cos(a), 10 * Math.sin(a), 0]);
    }
    const plane = planeNormalTo(pts, 0, [0, 0, 1])!;
    expect(plane.origin).toEqual([10, 0, 0]);
    expect(Math.acos(Math.min(1, plane.normal[1]))).toBeLessThan(1e-4);
    expect(Math.abs(plane.normal[2])).toBeLessThan(1e-12);
  });

  it("a corner at the second point keeps the first chord", () => {
    const plane = planeNormalTo([[0, 0, 0], [5, 0, 0], [5, 5, 0]], 0, null)!;
    expect(plane.normal).toEqual([1, 0, 0]);
  });
});


// sidecar/test_plane_points_lines.py checks the same inputs against the kernel.
describe("a plane through points or lines", () => {
  const facing = (pts: [V3, V3, V3]) => planeThroughPoints(...pts)!.normal.map((v) => Math.round(v * 1e9) / 1e9 + 0);

  it("faces the way the origin planes do, whatever order the points come in", () => {
    const o: V3 = [0, 0, 0], x: V3 = [1, 0, 0], y: V3 = [0, 1, 0], z: V3 = [0, 0, 1];
    expect([facing([o, x, y]), facing([o, y, x])]).toEqual([[0, 0, 1], [0, 0, 1]]);
    expect([facing([o, x, z]), facing([o, z, x])]).toEqual([[0, -1, 0], [0, -1, 0]]);
    expect([facing([o, y, z]), facing([o, z, y])]).toEqual([[1, 0, 0], [1, 0, 0]]);
  });

  it("refuses points in a line and two at one place, at the sidecar's tolerance", () => {
    for (const c of [[20, 0, 0], [5, 1e-4, 0], [10, 0, 0], [0, 0, 0]] as V3[]) expect(planeThroughPoints([0, 0, 0], [10, 0, 0], c)).toBeNull();
    expect(planeThroughPoints([0, 0, 0], [10, 0, 0], [5, 0.1, 0])).not.toBeNull();
  });

  it("takes parallel and meeting lines, and refuses skew and identical ones", () => {
    const u = { p: [20, 0, 20] as V3, d: [1, 0, 0] as V3 };
    const diagonal = planeThroughLines(u, { p: [20, 40, 0], d: [-1, 0, 0] });
    if (typeof diagonal === "string") throw new Error(diagonal);
    const l = Math.hypot(20, 40);
    expect(close(diagonal.normal, [0, 20 / l, 40 / l])).toBe(true);
    expect(close(diagonal.xdir, [1, 0, 0]) && close(diagonal.origin, [20, 0, 20])).toBe(true);
    expect(planeThroughLines(u, { p: [0, 20, 20], d: [0, 1, 0] })).toMatchObject({ normal: [0, 0, 1] });
    expect(planeThroughLines(u, { p: [40, 40, 10], d: [0, 0, 1] })).toBe("skew");
    expect(planeThroughLines(u, { p: [90, 0, 20], d: [-1, 0, 0] })).toBe("sameLine");
  });
});
