// File > Save Image: a clean, shaded picture of the bodies for a presentation
// or an advert (Doug: "turn off the background grid to show a presentation
// image"; he was exporting STEP to FreeCAD just to get one).
//
// What the picture leaves out, and why:
//   - the ground grid, the origin axes, the origin and datum planes, sketches,
//     reference canvases, measure markers, tool previews and gizmos. Everything
//     in the scene that is not a body is hidden, whether or not it is on screen:
//     a product shot is of the part, and construction geometry in it reads as
//     clutter. Hiding by "not a body" rather than by a list of names is
//     deliberate, so a helper added to the scene later cannot leak into it.
//   - the ViewCube: it is its own render pass, which this never runs.
//   - selection and hover highlights, on faces and on edges: painted back to
//     each face's base colour for the shot. The base colour IS the body's
//     appearance (its assigned colour, a texture inlay, an analysis mode the
//     user turned on), so that stays.
//   - sketch dimension labels and every other HTML overlay: they are DOM, not
//     pixels of the WebGL canvas, so they never reach it.
//
// What it keeps: every visible body, its edges (optional), a section cut and
// its caps, and the camera exactly as the user framed it. A size whose shape
// differs from the window's widens the view rather than cropping it, so
// nothing the user framed falls off the edge.
//
// How: the live renderer draws into its own canvas at the export size, the
// pixels are copied out in the same task (the canvas has no preserved drawing
// buffer), and everything is put back and the live frame redrawn before the
// task ends. The browser never composites the in-between state, so the
// viewport does not visibly change. A transparent background is two renders,
// on black and on white: the canvas is opaque, and the difference between the
// two gives each pixel's coverage, antialiased edges included.

import * as THREE from "three";
import type { BodyMesh } from "./render";
import type { BodyEdges } from "./edgeLines";
import { EDGE_IDLE_COLOR, EDGE_IDLE_WIDTH } from "./edgeLines";

export type ShotBackground = "viewport" | "white" | "transparent";
export type ShotSize = "window" | "window2x" | "fhd" | "uhd";

export const SHOT_BACKGROUNDS: readonly ShotBackground[] = ["viewport", "white", "transparent"];
export const SHOT_SIZES: readonly ShotSize[] = ["window", "window2x", "fhd", "uhd"];

export interface ShotOptions {
  background: ShotBackground;
  size: ShotSize;
  edges: boolean;
}

export const DEFAULT_SHOT: ShotOptions = { background: "viewport", size: "window2x", edges: true };

/** The largest side a shot is ever rendered at, whatever the GPU allows. */
export const MAX_SHOT_SIDE = 8192;

/** Output pixels for a size choice. "window" is what the canvas shows in device
 *  pixels; the fixed sizes are exact. Clamped, shape kept, to `maxSide`. */
export function shotPixelSize(
  size: ShotSize,
  view: { width: number; height: number },
  devicePixelRatio: number,
  maxSide = MAX_SHOT_SIDE,
): { width: number; height: number } {
  const dpr = Math.min(Math.max(devicePixelRatio || 1, 1), 2);
  let w: number, h: number;
  if (size === "fhd") [w, h] = [1920, 1080];
  else if (size === "uhd") [w, h] = [3840, 2160];
  else {
    const k = size === "window2x" ? 2 : 1;
    w = Math.round(Math.max(1, view.width) * dpr * k);
    h = Math.round(Math.max(1, view.height) * dpr * k);
  }
  const over = Math.max(w, h) / maxSide;
  if (over > 1) {
    w = Math.max(1, Math.floor(w / over));
    h = Math.max(1, Math.floor(h / over));
  }
  return { width: w, height: h };
}

/** Render at twice the size and scale down (plain supersampling, on top of
 *  whatever MSAA the canvas has, and the only antialiasing on a GPU whose MSAA
 *  is switched off as broken) when that stays inside the GPU's limits and a
 *  sane amount of memory. 4K is drawn 1:1. */
export function supersampleFactor(width: number, height: number, maxSide: number): 1 | 2 {
  const MAX_PIXELS = 3840 * 2160; // what is drawn, after the factor
  if (width * 2 > maxSide || height * 2 > maxSide) return 1;
  if (width * height * 4 > MAX_PIXELS) return 1;
  return 2;
}

/** A camera for the shot: a CLONE of the live one (the live camera is never
 *  touched), its frustum widened to the shot's shape so it CONTAINS what the
 *  window shows. A wider shot shows more at the sides, a taller one more above
 *  and below; nothing the user framed is cropped. */
export function shotCamera(live: THREE.Camera, viewAspect: number, shotAspect: number): THREE.Camera {
  const cam = live.clone();
  if (cam instanceof THREE.PerspectiveCamera) {
    if (shotAspect < viewAspect) {
      // keep the window's horizontal extent: open the vertical field of view
      const half = Math.atan(Math.tan(THREE.MathUtils.degToRad(cam.fov / 2)) * (viewAspect / shotAspect));
      cam.fov = THREE.MathUtils.radToDeg(half * 2);
    }
    cam.aspect = shotAspect;
    cam.updateProjectionMatrix();
  } else if (cam instanceof THREE.OrthographicCamera) {
    const cx = (cam.left + cam.right) / 2;
    const cy = (cam.top + cam.bottom) / 2;
    let hw = (cam.right - cam.left) / 2;
    let hh = (cam.top - cam.bottom) / 2;
    if (shotAspect >= hw / hh) hw = hh * shotAspect;
    else hh = hw / shotAspect;
    cam.left = cx - hw;
    cam.right = cx + hw;
    cam.top = cy + hh;
    cam.bottom = cy - hh;
    cam.updateProjectionMatrix();
  }
  return cam;
}

/** Hide everything under `root` except lights, the `keep` objects and the
 *  groups that hold them. Only ever HIDES: a kept object that is invisible (a
 *  hidden body) stays invisible. Returns the undo, which puts back exactly the
 *  visibility each hidden object had. */
export function isolateForShot(root: THREE.Object3D, keep: Iterable<THREE.Object3D>): () => void {
  const kept = new Set<THREE.Object3D>(keep);
  const path = new Set<THREE.Object3D>();
  for (const k of kept) {
    for (let p = k.parent; p; p = p.parent) path.add(p);
  }
  const hidden: THREE.Object3D[] = [];
  const walk = (node: THREE.Object3D) => {
    for (const child of node.children) {
      if (kept.has(child) || (child as THREE.Light).isLight) continue;
      if (path.has(child)) {
        walk(child);
        continue;
      }
      if (child.visible) {
        child.visible = false;
        hidden.push(child);
      }
    }
  };
  walk(root);
  return () => {
    for (const o of hidden) o.visible = true;
  };
}

/** Paint every face back to its base colour and every edge to the idle colour
 *  and width, for the shot: no selection, hover or error tint. Only bodies that
 *  actually carry a highlight are touched (an assembly is tens of MiB of
 *  colours). Returns the undo, which writes the exact live colours back. */
export function scrubHighlights(bodies: readonly BodyMesh[], edges: readonly BodyEdges[]): () => void {
  const undo: (() => void)[] = [];
  for (const b of bodies) {
    const attr = b.mesh.geometry.getAttribute("color") as THREE.BufferAttribute | undefined;
    if (!attr) continue;
    const live = attr.array as Float32Array;
    const base = b.baseColors;
    if (base.length !== live.length || sameFloats(live, base)) continue;
    const saved = live.slice();
    live.set(base);
    reupload(attr);
    undo.push(() => {
      live.set(saved);
      reupload(attr);
    });
  }
  const idle = new THREE.Color(EDGE_IDLE_COLOR);
  // compared against float32 storage, so in float32
  const ir = Math.fround(idle.r), ig = Math.fround(idle.g), ib = Math.fround(idle.b);
  for (const e of edges) {
    const width = e.material.linewidth;
    if (width !== EDGE_IDLE_WIDTH) {
      e.material.linewidth = EDGE_IDLE_WIDTH;
      undo.push(() => {
        e.material.linewidth = width;
      });
    }
    const attr = e.object.geometry.attributes.instanceColorStart as THREE.InterleavedBufferAttribute | undefined;
    if (!attr) continue;
    const live = attr.data.array as Float32Array;
    let painted = false;
    for (let i = 0; i < live.length; i += 3) {
      if (live[i] !== ir || live[i + 1] !== ig || live[i + 2] !== ib) {
        painted = true;
        break;
      }
    }
    if (!painted) continue;
    const saved = live.slice();
    for (let i = 0; i < live.length; i += 3) {
      live[i] = ir;
      live[i + 1] = ig;
      live[i + 2] = ib;
    }
    reuploadData(attr.data);
    undo.push(() => {
      live.set(saved);
      reuploadData(attr.data);
    });
  }
  return () => {
    for (let i = undo.length - 1; i >= 0; i--) undo[i]!();
  };
}

function sameFloats(a: Float32Array, b: Float32Array): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function reupload(attr: THREE.BufferAttribute) {
  attr.clearUpdateRanges(); // the whole buffer, not a queued sub-range
  attr.needsUpdate = true;
}
function reuploadData(data: THREE.InterleavedBuffer) {
  data.clearUpdateRanges();
  data.needsUpdate = true;
}

/** Coverage from one render on black and one on white. A pixel the model
 *  covers fully reads the same on both; an empty one reads 0 and 255; an edge
 *  pixel in between. alpha = 1 - (white - black), and the colour is the black
 *  render un-premultiplied. Writes RGBA into `out` (may be `black`). */
export function alphaFromBlackWhite(
  black: Uint8ClampedArray,
  white: Uint8ClampedArray,
  out: Uint8ClampedArray,
): Uint8ClampedArray {
  for (let i = 0; i < black.length; i += 4) {
    const kr = black[i]!, kg = black[i + 1]!, kb = black[i + 2]!;
    const diff = (white[i]! - kr + (white[i + 1]! - kg) + (white[i + 2]! - kb)) / 3;
    const a = Math.min(255, Math.max(0, 255 - diff));
    if (a <= 0) {
      out[i] = out[i + 1] = out[i + 2] = out[i + 3] = 0;
      continue;
    }
    const k = 255 / a;
    out[i] = kr * k;
    out[i + 1] = kg * k;
    out[i + 2] = kb * k;
    out[i + 3] = a;
  }
  return out;
}

/** The renderer calls a shot makes, so a test can stand in for WebGL. */
export type ShotRenderer = Pick<
  THREE.WebGLRenderer,
  "getPixelRatio" | "setPixelRatio" | "getSize" | "setSize" | "getClearColor" | "getClearAlpha" | "setClearColor" | "render"
>;

export interface ShotEnv {
  renderer: ShotRenderer;
  scene: THREE.Scene;
  /** the live camera: cloned for the shot, never modified */
  camera: THREE.Camera;
  /** the canvas's CSS size (what the live camera's aspect was set from) */
  viewSize: { width: number; height: number };
  devicePixelRatio: number;
  /** the GPU's largest drawable side (capped at MAX_SHOT_SIDE by the caller) */
  maxSide: number;
  bodies: readonly BodyMesh[];
  /** every edge drawable, orphans included */
  edges: readonly BodyEdges[];
  /** more objects to keep in the picture besides the bodies (section caps) */
  keep: readonly THREE.Object3D[];
  /** fat lines measure their width against this; see renderShot */
  setLineResolution(width: number, height: number): void;
  restoreLineResolution(): void;
  /** Copy what was JUST rendered into an RGBA image of `width` x `height`,
   *  scaling the drawing buffer down to it. Must run in the same task as the
   *  render. */
  grab(width: number, height: number): Uint8ClampedArray;
}

export interface ShotImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** Render the shot and put every piece of live state back, also when a render
 *  throws. See the file comment for what the picture leaves out. */
export function renderShot(env: ShotEnv, opts: ShotOptions): ShotImage {
  const { width, height } = shotPixelSize(opts.size, env.viewSize, env.devicePixelRatio, env.maxSide);
  const s = supersampleFactor(width, height, env.maxSide);
  const r = env.renderer;

  const prevRatio = r.getPixelRatio();
  const prevSize = r.getSize(new THREE.Vector2());
  const prevClear = r.getClearColor(new THREE.Color());
  const prevAlpha = r.getClearAlpha();

  const keep: THREE.Object3D[] = [...env.keep];
  for (const b of env.bodies) {
    keep.push(b.mesh);
    if (opts.edges) keep.push(b.edges.object);
  }
  if (opts.edges) for (const e of env.edges) keep.push(e.object);
  const undo: (() => void)[] = [];
  try {
    undo.push(isolateForShot(env.scene, keep));
    undo.push(scrubHighlights(env.bodies, opts.edges ? env.edges : []));

    const viewAspect = Math.max(1, env.viewSize.width) / Math.max(1, env.viewSize.height);
    const cam = shotCamera(env.camera, viewAspect, width / height);
    // Line widths are in resolution pixels. Scale them with the picture: by the
    // factor the window's view grows by to fill the shot, so an edge is as
    // heavy relative to the part as it is on screen.
    const grow = Math.min(width / Math.max(1, env.viewSize.width), height / Math.max(1, env.viewSize.height));
    env.setLineResolution(width / grow, height / grow);
    undo.push(() => env.restoreLineResolution());

    r.setPixelRatio(1);
    r.setSize(width * s, height * s, false);
    undo.push(() => {
      r.setPixelRatio(prevRatio);
      r.setSize(prevSize.x, prevSize.y, false);
    });
    undo.push(() => r.setClearColor(prevClear, prevAlpha));

    const pass = (color: THREE.ColorRepresentation) => {
      r.setClearColor(color, 1);
      r.render(env.scene, cam);
      return env.grab(width, height);
    };
    let data: Uint8ClampedArray;
    if (opts.background === "transparent") {
      const black = pass(0x000000);
      const white = pass(0xffffff);
      data = alphaFromBlackWhite(black, white, black);
    } else {
      data = pass(opts.background === "white" ? 0xffffff : prevClear);
    }
    return { width, height, data };
  } finally {
    for (let i = undo.length - 1; i >= 0; i--) undo[i]!();
  }
}

/** The file name the save dialog suggests: the document's name, as a PNG. */
export function shotFileName(docName: string): string {
  const base = docName.replace(/\.sindri$/i, "").replace(/[\\/:*?"<>|]/g, "_").trim();
  return `${base || "image"}.png`;
}

/** Linux save dialogs do not always append the filter's extension. */
export function withPngExtension(path: string): string {
  return /\.png$/i.test(path) ? path : `${path}.png`;
}
