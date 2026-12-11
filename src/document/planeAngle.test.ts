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
import { orientLikeFingerprint, planeAtAngle, planeNormalTo, type V3 } from "./planeAngle";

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
