// What is not drawn is not hovered, not selected and not handed to a tool
// (round 0101, the pick hunt):
//
//  - The eye toggle keeps the Highlighter, so a face selected before its body
//    was hidden stayed selected and Delete removed it on the hidden body.
//  - A face stayed lit in the hover colour after the pointer left the 3D view,
//    and through all of Bodies mode.
//  - The Fillet tool lit and took an edge on the far side of the body from the
//    middle of the face in front of it (Viewport.pickEdgeOn passed no test).
//  - Press/Pull, Offset Face and Delete Face took a face selection that spans
//    two bodies and stamped the first body on every face.
//
// WHAT THIS OBSERVES: the Highlighter's real selection and the real vertex
// colours, after the REAL setModel / installPointer / setSelectionMode /
// handleHover / pickEdgeOn / selectedFacesOnOneBody run off the prototype over
// real buildBodyMesh bodies. A real Viewport needs WebGL, so they run against
// a stand-in `this` (the datumHoverInModelView.test.ts pattern).
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { Viewport } from "./viewport";
import { Highlighter } from "./highlight";
import { Picker } from "./picking";
import { buildBodyMesh } from "./render";
import type { ModelView } from "./render";
import type { RebuildResult } from "../types";
import { EDGE_HOVER } from "./colors3d";

const W = 1000;
const H = 800;
const RECT = { left: 0, top: 0, right: W, bottom: H, width: W, height: H, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
const RES = new THREE.Vector2(W, H);

/** Two 20 mm square faces side by side in the XY plane, a at x=-20 (face 0)
 *  and b at x=+20 (faces 1 and 2: its front, and a second one 10 mm behind),
 *  each front with its four edges. */
function twoBodies() {
  const quad = (cx: number, z: number) => [cx - 10, -10, z, cx + 10, -10, z, cx + 10, 10, z, cx - 10, 10, z];
  const ring = (id: string, cx: number): RebuildResult["edges"] => [
    { id: `${id}L`, points: [[cx - 10, -10, 0], [cx - 10, 10, 0]], body: id },
    { id: `${id}R`, points: [[cx + 10, -10, 0], [cx + 10, 10, 0]], body: id },
    { id: `${id}B`, points: [[cx - 10, -10, 0], [cx + 10, -10, 0]], body: id },
    { id: `${id}T`, points: [[cx - 10, 10, 0], [cx + 10, 10, 0]], body: id },
  ];
  const metas = [
    { id: "a", name: "a", faceStart: 0, faceCount: 1 },
    { id: "b", name: "b", faceStart: 1, faceCount: 2 },
  ];
  const edges = [...ring("a", -20), ...ring("b", 20)];
  const result = {
    mesh: {
      positions: [...quad(-20, 0), ...quad(20, 0), ...quad(20, -10)],
      indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 8, 9, 10, 8, 10, 11],
      faceIds: [0, 0, 1, 1, 2, 2],
    },
    edges,
    bbox: { min: [-30, -10, -10], max: [30, 10, 0] },
    bodies: metas,
  } as RebuildResult;
  const bodies = metas.map((m) => buildBodyMesh(result, m, edges.filter((e) => e.body === m.id), RES, "etag-" + m.id));
  const view: ModelView = { bodies, edges: bodies.flatMap((b) => b.edges.refs), orphanEdges: null, box: new THREE.Box3() };
  return { result, view, a: bodies[0]!, b: bodies[1]! };
}

function camera() {
  const c = new THREE.PerspectiveCamera(45, W / H, 0.1, 10000);
  c.position.set(0, 0, 200);
  c.lookAt(0, 0, 0);
  c.updateMatrixWorld(true);
  return c;
}

const onScreen = (p: [number, number, number], cam = camera()) => {
  const v = new THREE.Vector3(...p).project(cam);
  return { x: (v.x * 0.5 + 0.5) * W, y: (-v.y * 0.5 + 0.5) * H };
};

type Listener = (e: unknown) => void;

/** A stand-in Viewport around a real model view, Highlighter and Picker. */
function viewport() {
  const m = twoBodies();
  const vp = Object.create(Viewport.prototype) as any;
  const listeners = new Map<string, Listener[]>();
  vp.canvas = {
    getBoundingClientRect: () => RECT,
    addEventListener: (type: string, fn: Listener) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    style: {},
  };
  vp.ndc = new THREE.Vector2();
  vp.sharedRaycaster = new THREE.Raycaster();
  vp.rig = { active: camera() };
  vp.model = m.view;
  vp.lastResult = m.result;
  vp.highlighter = new Highlighter(m.view);
  vp.picker = new Picker();
  vp.clipPlane = null;
  vp.datumQuads = [];
  vp.hoveredDatum = null;
  vp.selectedDatum = null;
  vp.selectionMode = "faces";
  vp.suspendPicking = false;
  vp.setOverrideSide = null;
  vp.streaming = false;
  vp.needsRender = false;
  vp.lingerFrames = 0;
  vp.downPos = { x: 0, y: 0 };
  vp.hoverPending = null;
  vp.hoverRaf = 0;
  let selectionNews = 0;
  const heard: string[] = [];
  vp.onSelectionChange = () => { selectionNews++; heard.push("change"); };
  const hiddenFaces: number[][] = [];
  vp.onSelectionHidden = (ids: number[]) => { hiddenFaces.push(ids); heard.push("hidden"); };
  vp.regionHoverAt = () => false;
  let regionClears = 0;
  vp.regionHoverClear = () => { regionClears++; };
  const h = vp.highlighter as Highlighter;
  const hovered = () => ({
    face: (h as unknown as { hoveredFace: number | null }).hoveredFace,
    edge: (h as unknown as { hoveredEdge: { id: string } | null }).hoveredEdge?.id ?? null,
  });
  /** whether any vertex of the body's faces is painted the hover colour */
  const litHover = (body: typeof m.a) => {
    const c = body.mesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    const hover = new THREE.Color(EDGE_HOVER);
    for (let v = 0; v < c.count; v++) {
      if (Math.abs(c.getX(v) - hover.r) < 1e-4 && Math.abs(c.getY(v) - hover.g) < 1e-4 && Math.abs(c.getZ(v) - hover.b) < 1e-4) return true;
    }
    return false;
  };
  /** whether the body's colours are its base colours again */
  const atBase = (body: typeof m.a) => {
    const c = body.mesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    for (let v = 0; v < c.count; v++) {
      if (Math.abs(c.getX(v) - body.baseColors[v * 3]!) > 1e-6) return false;
    }
    return true;
  };
  const fire = (type: string, e: unknown = {}) => { for (const fn of listeners.get(type) ?? []) fn(e); };
  return { vp, ...m, h, hovered, litHover, atBase, fire, listeners, selectionNews: () => selectionNews, hiddenFaces, heard, regionClears: () => regionClears };
}

describe("hiding a body with the eye", () => {
  it("drops that body's faces and edges from the selection, and says so", () => {
    const k = viewport();
    k.h.toggleSelectFace(0); // on a
    k.h.toggleSelectFace(1); // on b
    k.h.toggleSelectEdge(k.b.edges.refs[0]!);
    k.h.toggleSelectEdge(k.a.edges.refs[0]!);

    k.vp.setModel(k.result, false, ["b"]); // the store re-emits the SAME result: the visibility-only path

    expect(k.b.mesh.visible, "precondition: the body is hidden").toBe(false);
    expect(k.h.getSelectedFaces(), "a face of the hidden body is still selected").toEqual([0]);
    expect(k.h.getSelectedEdges().map((e) => e.id), "an edge of the hidden body is still selected").toEqual(["aL"]);
    expect(k.vp.selectedFacesForPressPull().faceIds, "a tool would still be handed the hidden face").toEqual([0]);
    expect(k.selectionNews(), "the selection changed and nobody was told").toBe(1);
    expect(k.atBase(k.b), "the hidden body kept its selection paint for when it is shown again").toBe(true);
  });

  it("names the faces that went, before it says the selection changed", () => {
    // A face click selects the feature that made the face as well (main.ts).
    // That stayed selected after the hide, and Delete removed it on the body
    // nobody could see: whoever selected more than the face has to be told
    // WHICH faces went.
    const k = viewport();
    k.h.toggleSelectFace(0); // on a
    k.h.toggleSelectFace(1); // on b
    k.h.toggleSelectFace(2); // on b
    k.vp.setModel(k.result, false, ["b"]);
    expect(k.hiddenFaces).toEqual([[1, 2]]);
    expect(k.heard).toEqual(["hidden", "change"]);
  });

  it("names no faces when only an edge went", () => {
    const k = viewport();
    k.h.toggleSelectFace(0); // on a, which stays
    k.h.toggleSelectEdge(k.b.edges.refs[0]!);
    k.vp.setModel(k.result, false, ["b"]);
    expect(k.hiddenFaces).toEqual([]);
    expect(k.heard).toEqual(["change"]);
  });

  it("drops the hover on it too", () => {
    const k = viewport();
    k.h.setHover({ kind: "face", faceId: 2 });
    k.vp.setModel(k.result, false, ["b"]);
    expect(k.hovered().face).toBeNull();
    expect(k.litHover(k.b)).toBe(false);
  });

  it("leaves a selection on the bodies still shown alone, and says nothing", () => {
    const k = viewport();
    k.h.toggleSelectFace(0);
    k.h.toggleSelectEdge(k.a.edges.refs[1]!);
    k.vp.setModel(k.result, false, ["b"]);
    expect(k.h.getSelectedFaces()).toEqual([0]);
    expect(k.h.getSelectedEdges().map((e) => e.id)).toEqual(["aR"]);
    expect(k.selectionNews()).toBe(0);
  });

  it("keeps a whole-body selection: the Browser row still shows that one", () => {
    const k = viewport();
    k.h.toggleSelectBody("b");
    k.vp.setModel(k.result, false, ["b"]);
    expect(k.h.getSelectedBodies()).toEqual(["b"]);
  });

  it("leaves the edges of the body pickable the moment it is shown again", () => {
    const k = viewport();
    const at = onScreen([30, 0, 0]); // the middle of b's right edge
    expect(k.vp.pickEntity(at.x, at.y), "precondition: shown, its edge is picked").toMatchObject({ kind: "edge", edge: { id: "bR" } });
    k.vp.setModel(k.result, false, ["b"]);
    expect(k.vp.pickEntity(at.x, at.y), "an edge of the hidden body was picked").toBeNull();
    k.vp.hideFlushSeams = () => {}; // the show path re-runs it; not what this is about
    k.vp.setModel(k.result, false, []);
    expect(k.vp.pickEntity(at.x, at.y), "the body is back and its edge cannot be picked").toMatchObject({ kind: "edge", edge: { id: "bR" } });
  });
});

describe("the hover highlight when the pointer is no longer over the model", () => {
  it("goes when the pointer leaves the 3D view", () => {
    const k = viewport();
    k.vp.installPointer();
    k.h.setHover({ kind: "face", faceId: 0 });
    k.vp.hoveredDatum = "f9";
    k.vp.hoverPending = { clientX: 5, clientY: 5, buttons: 0 }; // a move this frame has not handled yet
    expect(k.litHover(k.a), "precondition: the face is lit").toBe(true);

    expect(k.listeners.has("pointerleave"), "the canvas has no pointerleave handler").toBe(true);
    k.fire("pointerleave");

    expect(k.hovered(), "the face stayed hovered with the pointer off the canvas").toEqual({ face: null, edge: null });
    expect(k.litHover(k.a), "the face stayed painted").toBe(false);
    expect(k.vp.hoveredDatum, "a lit construction plane stayed lit").toBeNull();
    expect(k.vp.hoverPending, "the queued move would light it again next frame").toBeNull();
    expect(k.regionClears(), "a lit sketch area stayed lit").toBe(1);
    expect(k.vp.needsRender, "the change was never asked to be drawn").toBe(true);
  });

  it("goes when the selection mode switches", () => {
    const k = viewport();
    k.h.setHover({ kind: "face", faceId: 0 });
    k.vp.setSelectionMode("bodies");
    expect(k.hovered().face, "the face lit in Faces mode is still lit in Bodies mode").toBeNull();
    expect(k.litHover(k.a)).toBe(false);
  });

  it("does not sit through Bodies mode when something else lit it", () => {
    const k = viewport();
    k.vp.selectionMode = "bodies";
    k.h.setHover({ kind: "face", faceId: 0 });
    k.vp.bodyIdAt = () => null;
    k.vp.handleHover({ clientX: 5, clientY: 5, buttons: 0 });
    expect(k.hovered().face).toBeNull();
    expect(k.litHover(k.a)).toBe(false);
  });
});

describe("the edge tools' pick over their own edge overlay (Viewport.pickEdgeOn)", () => {
  /** b's second face is 10 mm behind its front one; an overlay edge drawn
   *  across the middle of it is hidden behind the front face. */
  const overlayBehind = () => {
    const meta = { id: "o", name: "o", faceStart: 0, faceCount: 0 };
    const edges: RebuildResult["edges"] = [{ id: "behind", points: [[20, -8, -10], [20, 8, -10]], body: "o" }];
    const result = { mesh: { positions: [], indices: [], faceIds: [] }, edges, bbox: { min: [0, 0, 0], max: [0, 0, 0] }, bodies: [meta] } as RebuildResult;
    return buildBodyMesh(result, meta, edges, RES, undefined).edges;
  };

  it("does not pick an edge behind the face under the cursor", () => {
    const k = viewport();
    const overlay = overlayBehind();
    const at = onScreen([20, 0, -10]);
    const cam = camera();
    expect(
      new Picker().pickEdgeOn(at.x, at.y, RECT, cam, [overlay.object])?.edge.id,
      "precondition: the raycast finds it, 8 px or more from any drawn edge",
    ).toBe("behind");
    expect(k.vp.pickEdgeOn(at.x, at.y, [overlay]), "the Fillet tool would light an edge behind the face").toBeNull();
  });

  it("picks the same edge once nothing is in front of it", () => {
    const k = viewport();
    const overlay = overlayBehind();
    const at = onScreen([20, 0, -10]);
    k.vp.setModel(k.result, false, ["b"]); // b hidden: the overlay edge is what is drawn there
    expect(k.vp.pickEdgeOn(at.x, at.y, [overlay])?.edge.id).toBe("behind");
  });

  it("picks an edge on the face it bounds, from the tool's whole grab radius", () => {
    const k = viewport();
    const overlay = k.view.bodies.map((b) => b.edges);
    const at = onScreen([30, 0, 0]); // b's right edge
    for (const dx of [-10, -3, 0, 3, 10]) {
      expect(k.vp.pickEdgeOn(at.x + dx, at.y, overlay)?.edge.id, `${dx} px from the line`).toBe("bR");
    }
  });
});

describe("a face selection that spans two bodies", () => {
  it("is split into the first face's body and what is left out", () => {
    const k = viewport();
    k.h.toggleSelectFace(1); // b, selected first
    k.h.toggleSelectFace(0); // a
    k.h.toggleSelectFace(2); // b again
    const sel = k.vp.selectedFacesOnOneBody();
    expect(sel.bodyId).toBe("b");
    expect(sel.faceIds, "faces of another body were handed over with this body's id").toEqual([1, 2]);
    expect(sel.selectors).toHaveLength(2);
    expect(sel.leftOut).toEqual([0]);
    expect(sel.anchor.x, "the arrow is anchored on the first face, on b").toBeGreaterThan(10);
  });

  it("is the whole selection when it is on one body", () => {
    const k = viewport();
    k.h.toggleSelectFace(1);
    k.h.toggleSelectFace(2);
    const sel = k.vp.selectedFacesOnOneBody();
    expect(sel.faceIds).toEqual([1, 2]);
    expect(sel.leftOut).toEqual([]);
  });

  it("is null with no face selected", () => {
    expect(viewport().vp.selectedFacesOnOneBody()).toBeNull();
  });
});
