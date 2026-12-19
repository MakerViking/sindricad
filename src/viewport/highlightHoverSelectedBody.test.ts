// Pointing across a SELECTED body keeps it lit. Hover-out restored each face to
// its base colour even when its body was selected, so the highlight came off
// one face at a time as the pointer passed. With a body colour just assigned it
// looked like the colour only "took" on the faces you had pointed at
// (reported 2026-12-19). Picking a colour now also deselects the body
// (bodyColorMenuItems), so the colour shows on every face at once.
//
// A real Highlighter over a one-body view: two faces, one triangle each.
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { Highlighter } from "./highlight";
import { SELECT } from "./colors3d";

const RED = new THREE.Color(0xff0000);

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
  const rgb = (v: number) => [color.getX(v), color.getY(v), color.getZ(v)];
  const near = (v: number, c: THREE.Color, msg: string) =>
    rgb(v).forEach((x, i) => expect(x, msg).toBeCloseTo([c.r, c.g, c.b][i]!, 6));
  return { h, near };
}

describe("hovering a selected body", () => {
  it("leaves every face in the selection colour after the pointer moves off", () => {
    const { h, near } = view();
    h.toggleSelectBody("body1");
    h.hoverFace(10);
    h.hoverFace(11);
    h.hoverFace(null);
    const sel = new THREE.Color(SELECT);
    for (const v of [0, 1, 2, 3, 4, 5]) near(v, sel, "a face of the selected body lost its highlight on hover-out");
  });

  it("shows a colour assigned while selected on every face once the body is deselected", () => {
    const { h, near } = view();
    h.toggleSelectBody("body1");
    h.setBase(() => RED); // the colour pick repaints the base under the selection
    h.hoverFace(10);
    h.hoverFace(null);
    h.clearBodySelection(); // ...and then deselects the body
    for (const v of [0, 1, 2, 3, 4, 5]) near(v, RED, "a face did not show the assigned colour");
  });

  it("still restores an unselected body's face to its base on hover-out", () => {
    const { h, near } = view();
    h.setBase(() => RED);
    h.hoverFace(10);
    h.hoverFace(null);
    for (const v of [0, 1, 2]) near(v, RED, "an unselected face did not go back to its base");
  });
});
