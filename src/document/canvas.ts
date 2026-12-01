// Canvases: reference images lying on a plane, for tracing (types.ts CanvasRef).
//
// Everything here is pure: where a canvas's corners are on its plane, how a
// calibration rescales it, which plane it sits on right now. The viewport
// layer (viewport/canvasLayer.ts), the tool (features/canvasTool.ts) and the
// tests all read the same functions, so the image the user sees and the numbers
// the tests measure cannot disagree.
//
// Coordinates. A canvas is placed in its plane's own 2D frame (SketchPlane's
// u/v, mm). "Image coordinates" (u, v) run -0.5..0.5 across the image, u to
// the right and v up, as the picture is meant to be seen: image (0, 0) is its
// centre, (-0.5, 0.5) its top-left corner. Flip mirrors the image about its
// own centre lines BEFORE the rotation, so a flipped canvas rotates the way the
// mirrored picture looks, not the other way round.

import type { CanvasRef, Feature, PlaneDef, PlaneSpec } from "../types";
import { planeOf } from "./planeOf";

/** A change to a canvas: a key set to undefined is REMOVED (a flag turned off
 *  is absent, never `false`, so files stay clean). */
export type CanvasPatch = { [K in keyof Omit<CanvasRef, "id">]?: CanvasRef[K] | undefined };

/** The default opacity of a new canvas: see through, so the model behind it
 *  stays readable while tracing. */
export const DEFAULT_CANVAS_OPACITY = 0.5;

/** The canvas's height in mm: its width times the image's own aspect ratio. A
 *  zero-sized image (never written by this build) reads as square rather than
 *  as a NaN that would make the quad vanish. */
export function canvasHeight(c: Pick<CanvasRef, "width" | "image">): number {
  const { width: w, height: h } = c.image;
  return w > 0 && h > 0 ? (c.width * h) / w : c.width;
}

/** Image coordinates (u, v in -0.5..0.5) to the plane's 2D coordinates (mm). */
export function imageToPlane(c: CanvasRef, u: number, v: number): [number, number] {
  const a = u * c.width * (c.flipX ? -1 : 1);
  const b = v * canvasHeight(c) * (c.flipY ? -1 : 1);
  const th = (c.rotation * Math.PI) / 180;
  const cos = Math.cos(th), sin = Math.sin(th);
  return [c.x + a * cos - b * sin, c.y + a * sin + b * cos];
}

/** The inverse of imageToPlane: where a point of the plane falls on the image.
 *  Inside the picture when both are within -0.5..0.5. */
export function planeToImage(c: CanvasRef, x: number, y: number): [number, number] {
  const th = (c.rotation * Math.PI) / 180;
  const cos = Math.cos(th), sin = Math.sin(th);
  const dx = x - c.x, dy = y - c.y;
  const a = dx * cos + dy * sin;
  const b = -dx * sin + dy * cos;
  const h = canvasHeight(c);
  return [
    c.width ? (a / c.width) * (c.flipX ? -1 : 1) : 0,
    h ? (b / h) * (c.flipY ? -1 : 1) : 0,
  ];
}

/** True if the plane point lies on the image. */
export function onImage(c: CanvasRef, x: number, y: number): boolean {
  const [u, v] = planeToImage(c, x, y);
  return Math.abs(u) <= 0.5 && Math.abs(v) <= 0.5;
}

/** The image's four corners on the plane: top-left, top-right, bottom-right,
 *  bottom-left of the picture as it is meant to be seen. */
export function canvasCorners(c: CanvasRef): [number, number][] {
  return [
    imageToPlane(c, -0.5, 0.5),
    imageToPlane(c, 0.5, 0.5),
    imageToPlane(c, 0.5, -0.5),
    imageToPlane(c, -0.5, -0.5),
  ];
}

/** Calibrate: the user clicked `p1` and `p2` on the image (plane coordinates)
 *  and says they are `distance` mm apart. The canvas is scaled about `p1`, so
 *  the first point stays exactly where it was clicked and the second lands
 *  `distance` from it along the same direction. Rotation and flips do not
 *  change: a uniform scale about a point commutes with both.
 *
 *  Null when it cannot be done: the two points coincide (no length to scale)
 *  or the distance is not a positive finite number. */
export function calibrateCanvas(
  c: CanvasRef,
  p1: readonly [number, number],
  p2: readonly [number, number],
  distance: number,
): Pick<CanvasRef, "x" | "y" | "width"> | null {
  const measured = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  if (!(measured > 1e-9) || !(distance > 0) || !Number.isFinite(distance)) return null;
  const s = distance / measured;
  return {
    x: p1[0] + s * (c.x - p1[0]),
    y: p1[1] + s * (c.y - p1[1]),
    width: c.width * s,
  };
}

/** Move by a drag on the plane: the image keeps its offset from the point that
 *  was grabbed. */
export function movedCanvas(c: CanvasRef, from: readonly [number, number], to: readonly [number, number]): Pick<CanvasRef, "x" | "y"> {
  return { x: c.x + (to[0] - from[0]), y: c.y + (to[1] - from[1]) };
}

/** The plane a canvas sits on right now. Same rule as a sketch (planeOf), so a
 *  canvas on a datum follows the datum's offset, and one on a face follows the
 *  face: `facePlanes` holds the face planes re-resolved after the last build
 *  (canvasTool.refreshFacePlanes), keyed by canvas id. Without an entry the
 *  datum, then the cached `plane`, is used: never worse than where it was put.
 *
 *  The id handed to planeOf cannot be a feature id, so a canvas never picks up
 *  a feature's resolved plane by sharing its id. */
export function canvasPlaneOf(
  c: CanvasRef,
  buildPlanes: Record<string, PlaneDef> | undefined,
  features: readonly Feature[],
  facePlanes: ReadonlyMap<string, PlaneDef>,
): PlaneSpec {
  if (c.face) {
    const own = facePlanes.get(c.id);
    if (own) return own;
  }
  return planeOf({ id: `\u0000canvas:${c.id}`, plane: c.plane, ...(c.planeId ? { planeId: c.planeId } : {}) }, buildPlanes, features as Feature[]);
}

/** A face's plane re-derived from where the face is now, the way the sidecar
 *  re-derives a face-anchored sketch's (builder._face_anchored_plane): the
 *  normal flipped back to the cached side, the WORLD origin projected onto the
 *  face's plane, and the cached x axis made perpendicular to the new normal, so
 *  there is no in-plane spin. `centroid` and `normal` are the resolved face's
 *  fingerprint (the `query` op's answer). */
export function refacedPlane(
  cached: PlaneDef,
  centroid: readonly [number, number, number],
  normal: readonly [number, number, number],
): PlaneDef | null {
  const len = Math.hypot(normal[0], normal[1], normal[2]);
  if (!(len > 1e-12)) return null;
  let n: [number, number, number] = [normal[0] / len, normal[1] / len, normal[2] / len];
  const dot = (a: readonly number[], b: readonly number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  if (dot(n, cached.normal) < 0) n = [-n[0], -n[1], -n[2]];
  const d = dot(n, centroid);
  const xd = dot(cached.xdir, n);
  const x: [number, number, number] = [cached.xdir[0] - n[0] * xd, cached.xdir[1] - n[1] * xd, cached.xdir[2] - n[2] * xd];
  const xl = Math.hypot(x[0], x[1], x[2]);
  if (!(xl > 1e-9)) return null; // the face turned 90 degrees: no x axis to keep
  const z = (v: number) => v + 0; // no -0: it would read as a different plane in a deep compare
  return {
    origin: [z(n[0] * d), z(n[1] * d), z(n[2] * d)],
    normal: [z(n[0]), z(n[1]), z(n[2])],
    xdir: [z(x[0] / xl), z(x[1] / xl), z(x[2] / xl)],
  };
}

/** A fresh canvas id, unique among `existing`. Canvases have their own id
 *  space ("cv1", "cv2"...), separate from features, because they are not in
 *  the timeline and must never be mistaken for a feature by id. */
export function nextCanvasId(existing: readonly CanvasRef[]): string {
  let n = 0;
  for (const c of existing) {
    const m = /^cv(\d+)$/.exec(c.id);
    if (m) n = Math.max(n, Number(m[1]));
  }
  return `cv${n + 1}`;
}

/** Sanitise canvases read from a file: a document from someone else is
 *  untrusted, so anything that is not a well-formed canvas is dropped rather
 *  than handed to the viewport (a NaN width makes a quad that throws on every
 *  frame; a hash that is not hex would be used to name a file). */
export function sanitizeCanvases(raw: unknown): CanvasRef[] {
  if (!Array.isArray(raw)) return [];
  const out: CanvasRef[] = [];
  const seen = new Set<string>();
  const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const vec = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every(fin);
  const planeOk = (p: unknown): p is PlaneSpec =>
    p === "XY" || p === "XZ" || p === "YZ" ||
    (!!p && typeof p === "object" && vec((p as PlaneDef).origin) && vec((p as PlaneDef).normal) && vec((p as PlaneDef).xdir));
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const c = r as Record<string, unknown>;
    const img = c.image as Record<string, unknown> | undefined;
    if (typeof c.id !== "string" || !c.id || seen.has(c.id)) continue;
    if (!img || typeof img.hash !== "string" || !/^[0-9a-f]{64}$/.test(img.hash)) continue;
    if (img.ext !== "png" && img.ext !== "jpg" && img.ext !== "webp") continue;
    if (!fin(img.width) || !fin(img.height) || img.width <= 0 || img.height <= 0) continue;
    if (!planeOk(c.plane)) continue;
    if (!fin(c.x) || !fin(c.y) || !fin(c.rotation) || !fin(c.width) || !(c.width > 0)) continue;
    seen.add(c.id);
    out.push({
      id: c.id,
      name: typeof c.name === "string" && c.name ? c.name.slice(0, 200) : c.id,
      image: { hash: img.hash, ext: img.ext, width: img.width, height: img.height },
      plane: c.plane,
      ...(typeof c.planeId === "string" ? { planeId: c.planeId } : {}),
      ...(c.face && typeof c.face === "object" ? { face: c.face as NonNullable<CanvasRef["face"]> } : {}),
      x: c.x,
      y: c.y,
      rotation: c.rotation,
      width: c.width,
      ...(c.flipX === true ? { flipX: true as const } : {}),
      ...(c.flipY === true ? { flipY: true as const } : {}),
      opacity: fin(c.opacity) ? Math.min(1, Math.max(0, c.opacity)) : DEFAULT_CANVAS_OPACITY,
      ...(c.onTop === true ? { onTop: true as const } : {}),
      ...(c.locked === true ? { locked: true as const } : {}),
      ...(c.hidden === true ? { hidden: true as const } : {}),
    });
  }
  return out;
}
