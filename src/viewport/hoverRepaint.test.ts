// A pointer move that stays on the same face must not rewrite that face's
// colours: every move cleared the hover and painted it again, two writes and
// two uploads for no change on screen.
import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { Highlighter } from "./highlight";
import { EDGE_HOVER, SELECT } from "./colors3d";

function view() {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(new Array(18).fill(0), 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(new Array(18).fill(0.5), 3));
  geo.setIndex([0, 1, 2, 3, 4, 5]);
  const body = {
    id: "body1", name: "Body1", faceStart: 10, faceCount: 2, mesh: new THREE.Mesh(geo), faceIds: [10, 11],
    edges: {}, baseColors: new Float32Array(18).fill(0.5), faceTriangles: new Map([[10, [0]], [11, [1]]]),
  };
  const h = new Highlighter({ bodies: [body], edges: [], orphanEdges: null, box: new THREE.Box3() } as never);
  const color = geo.getAttribute("color") as THREE.BufferAttribute;
  const near = (v: number, c: THREE.Color, msg: string) =>
    [color.getX(v), color.getY(v), color.getZ(v)].forEach((x, i) => expect(x, msg).toBeCloseTo([c.r, c.g, c.b][i]!, 6));
  return { h, color, near };
}
const face = (faceId: number) => ({ kind: "face" as const, faceId });
const HOVER = new THREE.Color(EDGE_HOVER);
const IDLE = new THREE.Color(0.5, 0.5, 0.5);

describe("Highlighter.setHover", () => {
  it("writes nothing while the pointer stays on one face or one edge", () => {
    const { h, color } = view();
    h.setHover(face(10));
    const uploads = color.version;
    for (let i = 0; i < 20; i++) h.setHover(face(10));
    expect(color.version).toBe(uploads);

    const setColor = vi.fn();
    const edge = { draw: { setColor }, slot: 0 } as never;
    h.setHover({ kind: "edge", edge });
    for (let i = 0; i < 20; i++) h.setHover({ kind: "edge", edge });
    expect(setColor).toHaveBeenCalledTimes(1);
  });

  it("moves the hover, and clears it", () => {
    const { h, near } = view();
    h.setHover(face(10));
    near(0, HOVER, "face 10 is hovered");
    h.setHover(face(11));
    near(0, IDLE, "face 10 went back");
    near(3, HOVER, "face 11 is hovered");
    h.setHover(null);
    near(3, IDLE, "nothing is hovered");
  });

  it("lights the face again after something painted over it", () => {
    const { h, near } = view();
    h.setHover(face(10));
    h.toggleSelectFace(10);
    h.setHover(face(10));
    near(0, new THREE.Color(SELECT), "selected outranks hovered");
    h.toggleSelectFace(10); // clicked again: deselected, pointer still on it
    near(0, IDLE, "the deselect wrote the base");
    h.setHover(face(10));
    near(0, HOVER, "a deselected face under the pointer stayed unlit");
    h.setBase(() => new THREE.Color(0xff0000)); // repainted under the pointer
    h.toggleSelectBody("body1");
    h.clearBodySelection();
    h.setHover(face(10));
    near(0, HOVER, "a repaint left the face under the pointer unlit");
  });
});
