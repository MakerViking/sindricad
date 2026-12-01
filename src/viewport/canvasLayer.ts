// Draws canvases (reference images on a plane) into the 3D view.
//
// Display only, and deliberately outside every pick path: the viewport's picks
// raycast named lists (the body index, the datum quads, the sketch overlay),
// never the scene, and nothing here is added to any of them. So a canvas never
// takes a click meant for a face, an edge or a sketch curve. The one exception
// is `hit`, which only the canvas tool calls, and only while a canvas is being
// edited.
//
// DRAW ORDER is what makes tracing work, and it is set by THREE's group order,
// which is compared before an object's own renderOrder:
//
//   model (group 0)  ->  canvases (group CANVAS_GROUP_ORDER)  ->  sketch overlay (group 10)
//
// After the model, so a body in front of a canvas hides it (normal depth) and a
// face a canvas lies on does not paint over it. Before the sketch overlay, so a
// curve being traced is drawn ON TOP of the picture at full strength rather than
// washed out by it. That second half needs the canvas in three's OPAQUE list
// (the overlay's lines are opaque; every transparent object is drawn after every
// opaque one). So the material is `transparent: false` with CustomBlending set
// to ordinary alpha blending: three only skips blending for NormalBlending on an
// opaque material, and only forces alpha to 1 (its OPAQUE define) for that same
// combination, so this blends exactly like a transparent material while being
// sorted with the opaque ones.

import * as THREE from "three";
import type { CanvasRef, PlaneSpec } from "../types";
import { SketchPlane } from "../sketch/plane";
import { imageToPlane, onImage } from "../document/canvas";
import type { DecodedImage } from "../io/canvasImages";
import { CANVAS_MISSING, SELECT } from "./colors3d";

/** Between the model's group (0) and the sketch overlay's (10). */
export const CANVAS_GROUP_ORDER = 5;

/** How far a canvas floats off its plane, toward the plane's normal, in mm. A
 *  canvas on a face would otherwise share the face's depth exactly; the model's
 *  own depth offset already pushes faces back, and this is the belt to that
 *  braces on a GPU whose offset is shallower than it reports. Far below
 *  anything a user can see or measure. */
export const CANVAS_LIFT_MM = 0.01;

export interface CanvasDraw {
  canvas: CanvasRef;
  plane: PlaneSpec;
  /** null while loading, or when the image cannot be shown (`missing`) */
  image: DecodedImage | null;
  missing?: boolean;
  /** outlined: being edited */
  editing?: boolean;
}

interface Drawn {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  outline: THREE.LineLoop<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  draw: CanvasDraw;
}

/** The world positions of a canvas's corners (top-left, top-right,
 *  bottom-right, bottom-left of the picture), lifted off the plane. Exported so
 *  a test measures what is drawn rather than re-deriving it. */
export function canvasWorldCorners(c: CanvasRef, plane: PlaneSpec, lift = CANVAS_LIFT_MM): THREE.Vector3[] {
  const sp = new SketchPlane(plane);
  const uv: [number, number][] = [[-0.5, 0.5], [0.5, 0.5], [0.5, -0.5], [-0.5, -0.5]];
  return uv.map(([u, v]) => {
    const [x, y] = imageToPlane(c, u, v);
    return sp.to3D(x, y).addScaledVector(sp.n, lift);
  });
}

function blendedMaterial(): THREE.MeshBasicMaterial {
  const m = new THREE.MeshBasicMaterial({
    side: THREE.DoubleSide,
    transparent: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.SrcAlphaFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendEquation: THREE.AddEquation,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  });
  return m;
}

export class CanvasLayer {
  readonly group = new THREE.Group();
  private drawn = new Map<string, Drawn>();
  /** one texture per decoded image, shared by every canvas showing it */
  private textures = new WeakMap<object, THREE.Texture>();
  private live = new Set<THREE.Texture>();
  private markers = new THREE.Group();

  constructor(private requestRender: () => void) {
    this.group.renderOrder = CANVAS_GROUP_ORDER;
    this.group.name = "canvases";
    this.group.add(this.markers);
  }

  private texture(img: DecodedImage): THREE.Texture {
    let tex = this.textures.get(img.source);
    if (!tex) {
      tex = new THREE.Texture(img.source);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 4;
      tex.needsUpdate = true;
      this.textures.set(img.source, tex);
    }
    this.live.add(tex);
    return tex;
  }

  /** Show exactly these canvases. Cheap enough to call on every change: a
   *  document holds a handful, and each is four vertices. */
  set(draws: readonly CanvasDraw[]) {
    const keep = new Set<string>();
    const usedTex = new Set<THREE.Texture>();
    for (const d of draws) {
      if (d.canvas.hidden) continue;
      keep.add(d.canvas.id);
      let e = this.drawn.get(d.canvas.id);
      if (!e) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(12), 3));
        // TL, TR, BR, BL: the picture's own corners (imageToPlane applies the flips)
        geo.setAttribute("uv", new THREE.BufferAttribute(new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]), 2));
        geo.setIndex([0, 3, 2, 0, 2, 1]);
        const mesh = new THREE.Mesh(geo, blendedMaterial());
        mesh.name = `canvas:${d.canvas.id}`;
        const og = new THREE.BufferGeometry();
        og.setAttribute("position", new THREE.BufferAttribute(new Float32Array(12), 3));
        const outline = new THREE.LineLoop(og, new THREE.LineBasicMaterial({ color: SELECT, depthTest: true }));
        this.group.add(mesh, outline);
        e = { mesh, outline, draw: d };
        this.drawn.set(d.canvas.id, e);
      }
      e.draw = d;
      const corners = canvasWorldCorners(d.canvas, d.plane);
      const pos = e.mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
      const opos = e.outline.geometry.getAttribute("position") as THREE.BufferAttribute;
      corners.forEach((p, i) => {
        pos.setXYZ(i, p.x, p.y, p.z);
        opos.setXYZ(i, p.x, p.y, p.z);
      });
      pos.needsUpdate = true;
      opos.needsUpdate = true;
      e.mesh.geometry.computeBoundingSphere();
      e.outline.geometry.computeBoundingSphere();

      const m = e.mesh.material;
      const tex = d.image ? this.texture(d.image) : null;
      if (tex) usedTex.add(tex);
      if (m.map !== tex) {
        m.map = tex;
        m.needsUpdate = true;
      }
      m.color.set(tex ? 0xffffff : CANVAS_MISSING);
      m.opacity = tex ? d.canvas.opacity : Math.min(d.canvas.opacity, 0.35);
      const onTop = !!d.canvas.onTop;
      if (m.depthTest === onTop) {
        m.depthTest = !onTop;
        m.needsUpdate = true;
      }
      // still before the sketch overlay when drawn through the bodies: the
      // curves being traced stay on top either way
      e.mesh.renderOrder = onTop ? 1 : 0;
      // a missing image is outlined too, so its extent can be seen and found
      e.outline.visible = !!d.editing || !tex;
      e.outline.material.color.set(d.editing ? SELECT : CANVAS_MISSING);
      e.outline.material.depthTest = !onTop;
    }
    for (const [id, e] of this.drawn) {
      if (keep.has(id)) continue;
      this.group.remove(e.mesh, e.outline);
      e.mesh.geometry.dispose();
      e.mesh.material.dispose();
      e.outline.geometry.dispose();
      e.outline.material.dispose();
      this.drawn.delete(id);
    }
    for (const tex of this.live) {
      if (usedTex.has(tex)) continue;
      tex.dispose(); // re-uploaded from the same image if it comes back
      this.live.delete(tex);
    }
    this.requestRender();
  }

  /** The point where `ray` meets canvas `id`'s image, in its plane's 2D
   *  coordinates, or null when it misses the picture. Only the canvas tool
   *  calls this, and only for the canvas it is editing. */
  hit(id: string, ray: THREE.Ray): { x: number; y: number; world: THREE.Vector3 } | null {
    const e = this.drawn.get(id);
    if (!e) return null;
    const sp = new SketchPlane(e.draw.plane);
    const lifted = new THREE.Plane().setFromNormalAndCoplanarPoint(sp.n, sp.origin.clone().addScaledVector(sp.n, CANVAS_LIFT_MM));
    const world = ray.intersectPlane(lifted, new THREE.Vector3());
    if (!world) return null;
    const p = sp.to2D(world);
    return onImage(e.draw.canvas, p.x, p.y) ? { x: p.x, y: p.y, world } : null;
  }

  /** Where `ray` meets canvas `id`'s plane (not only the image): a drag that
   *  leaves the picture keeps moving it. */
  planePoint(id: string, ray: THREE.Ray): { x: number; y: number } | null {
    const e = this.drawn.get(id);
    if (!e) return null;
    const sp = new SketchPlane(e.draw.plane);
    const world = ray.intersectPlane(sp.plane, new THREE.Vector3());
    if (!world) return null;
    const p = sp.to2D(world);
    return { x: p.x, y: p.y };
  }

  /** Calibration marks: dots at `points` (world) and a line between the first
   *  two. Empty clears them. Drawn over everything so they stay visible on a
   *  busy picture. */
  setMarkers(points: readonly THREE.Vector3[], dotSize: number) {
    for (const o of [...this.markers.children]) {
      this.markers.remove(o);
      const any = o as THREE.Mesh;
      any.geometry?.dispose();
      (any.material as THREE.Material | undefined)?.dispose();
    }
    for (const p of points) {
      const dot = new THREE.Mesh(
        new THREE.SphereGeometry(dotSize, 12, 8),
        new THREE.MeshBasicMaterial({ color: SELECT, depthTest: false }),
      );
      dot.position.copy(p);
      dot.renderOrder = 2;
      this.markers.add(dot);
    }
    if (points.length >= 2) {
      const g = new THREE.BufferGeometry().setFromPoints([points[0]!, points[1]!]);
      const line = new THREE.Line(g, new THREE.LineBasicMaterial({ color: SELECT, depthTest: true }));
      line.renderOrder = 2;
      this.markers.add(line);
    }
    this.requestRender();
  }

  /** The world box of every canvas on screen (hidden ones are not drawn, so
   *  not counted), or null when there is none. What Fit frames them by. */
  boundingBox(): THREE.Box3 | null {
    if (!this.drawn.size) return null;
    const box = new THREE.Box3();
    for (const e of this.drawn.values()) {
      e.mesh.geometry.computeBoundingBox();
      if (e.mesh.geometry.boundingBox) box.union(e.mesh.geometry.boundingBox);
    }
    return box.isEmpty() ? null : box;
  }

  /** How many canvases are on screen right now (hidden ones are not). */
  get count(): number {
    return this.drawn.size;
  }
}
