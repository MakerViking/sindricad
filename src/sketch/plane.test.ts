import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { SketchPlane, alignPlaneToFaceEdges, planeFromFace } from "./plane";

describe("SketchPlane base planes", () => {
  it("XY has the identity basis and a Z normal", () => {
    const p = new SketchPlane("XY");
    expect([p.u.x, p.u.y, p.u.z]).toEqual([1, 0, 0]);
    expect([p.v.x, p.v.y, p.v.z]).toEqual([0, 1, 0]);
    expect([p.n.x, p.n.y, p.n.z]).toEqual([0, 0, 1]);
    expect(p.key).toBe("XY");
    expect(p.base).toBe("XY");
    expect(p.serialize()).toBe("XY");
  });
  it("XZ normal points along -Y", () => {
    const n = new SketchPlane("XZ").n;
    expect(n.x).toBeCloseTo(0);
    expect(n.y).toBeCloseTo(-1);
    expect(n.z).toBeCloseTo(0);
  });
  it("YZ normal points along +X", () => {
    const n = new SketchPlane("YZ").n;
    expect(n.x).toBeCloseTo(1);
    expect(n.y).toBeCloseTo(0);
  });
  it("to2D and to3D round-trip", () => {
    const p = new SketchPlane("XY");
    const world = p.to3D(3, 4);
    expect([world.x, world.y, world.z]).toEqual([3, 4, 0]);
    const flat = p.to2D(world);
    expect(flat.x).toBeCloseTo(3);
    expect(flat.y).toBeCloseTo(4);
  });
});

describe("SketchPlane from a PlaneDef", () => {
  const spec = { origin: [1, 2, 3] as [number, number, number], normal: [0, 0, 1] as [number, number, number], xdir: [1, 0, 0] as [number, number, number] };
  it("builds an orthonormal basis at the given origin", () => {
    const p = new SketchPlane(spec);
    expect([p.origin.x, p.origin.y, p.origin.z]).toEqual([1, 2, 3]);
    expect(p.v.y).toBeCloseTo(1); // n x u = (0,0,1)x(1,0,0) = (0,1,0)
    expect(p.base).toBeNull();
    expect(p.key).toBe(JSON.stringify(spec));
  });
  it("to2D is relative to the origin", () => {
    const flat = new SketchPlane(spec).to2D(new THREE.Vector3(4, 2, 3));
    expect(flat.x).toBeCloseTo(3); // 4-1 along u
    expect(flat.y).toBeCloseTo(0); // 2-2 along v
  });
  it("basisMatrix and orientation are callable and place the origin", () => {
    const m = new SketchPlane(spec).basisMatrix();
    const pos = new THREE.Vector3().setFromMatrixPosition(m);
    expect([pos.x, pos.y, pos.z]).toEqual([1, 2, 3]);
    expect(new SketchPlane(spec).basisMatrix(-1)).not.toBe(m); // flipped normal path
    expect(new SketchPlane(spec).orientation()).toBeInstanceOf(THREE.Quaternion);
  });
});

describe("alignPlaneToFaceEdges", () => {
  // a w x h rectangle on z = 0, turned `deg` about Z, as two triangles
  function rect(w: number, h: number, deg: number) {
    const r = (deg * Math.PI) / 180;
    const p = (x: number, y: number) =>
      new THREE.Vector3(x * Math.cos(r) - y * Math.sin(r), x * Math.sin(r) + y * Math.cos(r), 0);
    const [a, b, c, d] = [p(0, 0), p(w, 0), p(w, h), p(0, h)];
    return [new THREE.Triangle(a, b, c), new THREE.Triangle(a, c, d)];
  }
  const up = planeFromFace([0, 0, 1], [0, 0, 0]);
  /** angle of U from world X, folded to [0, 90) */
  const uAngle = (xdir: readonly number[]) => {
    const a = (Math.atan2(xdir[1]!, xdir[0]!) * 180) / Math.PI;
    return ((a % 90) + 90) % 90;
  };

  it("turns U onto the edges of a face turned 45 degrees", () => {
    const out = alignPlaneToFaceEdges(up, rect(40, 20, 45));
    expect(uAngle(out.xdir)).toBeCloseTo(45, 6);
    expect(out.origin).toEqual(up.origin);
    expect(out.normal).toEqual(up.normal);
  });

  it("follows any turn, e.g. 30 degrees", () => {
    expect(uAngle(alignPlaneToFaceEdges(up, rect(40, 20, 30)).xdir)).toBeCloseTo(30, 6);
  });

  it("keeps the exact world-based plane on a face square to the world", () => {
    expect(alignPlaneToFaceEdges(up, rect(40, 20, 0))).toBe(up);
  });

  it("keeps the world-based plane on a round face", () => {
    const tris: THREE.Triangle[] = [];
    const o = new THREE.Vector3();
    const N = 64;
    for (let i = 0; i < N; i++) {
      const a0 = (i / N) * 2 * Math.PI + 0.3, a1 = ((i + 1) / N) * 2 * Math.PI + 0.3;
      tris.push(new THREE.Triangle(o, new THREE.Vector3(10 * Math.cos(a0), 10 * Math.sin(a0), 0),
        new THREE.Vector3(10 * Math.cos(a1), 10 * Math.sin(a1), 0)));
    }
    expect(alignPlaneToFaceEdges(up, tris)).toBe(up);
  });

  it("aligns a turned side face too (normal not along Z)", () => {
    // a 30 x 10 wall in a vertical plane whose normal is (cos 45, sin 45, 0),
    // its long edges tilted 20 degrees from horizontal
    const n = new THREE.Vector3(1, 1, 0).normalize();
    const side = planeFromFace([n.x, n.y, n.z], [5, 5, 0]);
    const U = new THREE.Vector3(...side.xdir), V = new THREE.Vector3().crossVectors(n, U);
    const r = (20 * Math.PI) / 180;
    const base = new THREE.Vector3(5, 5, 0);
    const p = (x: number, y: number) => base.clone()
      .addScaledVector(U, x * Math.cos(r) - y * Math.sin(r))
      .addScaledVector(V, x * Math.sin(r) + y * Math.cos(r));
    const [a, b, c, d] = [p(0, 0), p(30, 0), p(30, 10), p(0, 10)];
    const out = alignPlaneToFaceEdges(side, [new THREE.Triangle(a, b, c), new THREE.Triangle(a, c, d)]);
    const x = new THREE.Vector3(...out.xdir);
    const turned = (Math.atan2(x.dot(V), x.dot(U)) * 180) / Math.PI;
    expect(((turned % 90) + 90) % 90).toBeCloseTo(20, 6);
    expect(Math.abs(x.dot(n))).toBeLessThan(1e-9);
  });
});
