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
import { SketchPlane } from "../sketch/plane";
import type { Selector } from "../types";

/** The most canvases a document holds. Matches container.rs MAX_CANVASES: a
 *  file claiming more is cut to this many, and Insert refuses past it. */
export const MAX_CANVASES = 64;

/** Placement bounds: a kilometre each way. Generous for any real reference,
 *  and keeps a hostile file's numbers inside what float32 vertices and the
 *  camera can hold without turning the view into NaN. */
const MAX_MM = 1e6;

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

/** Image PIXEL coordinates (0, 0 the picture's top-left corner, (width,
 *  height) its bottom-right) to the plane's 2D coordinates. Pixels name a spot
 *  ON THE PICTURE, so a point stored this way stays on the same feature of the
 *  image whatever the canvas is moved, turned or resized to afterwards. */
export function pixelToPlane(c: CanvasRef, px: number, py: number): [number, number] {
  return imageToPlane(c, px / c.image.width - 0.5, 0.5 - py / c.image.height);
}
/** The inverse of pixelToPlane. */
export function planeToPixel(c: CanvasRef, x: number, y: number): [number, number] {
  const [u, v] = planeToImage(c, x, y);
  return [(u + 0.5) * c.image.width, (0.5 - v) * c.image.height];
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

/** The rotation that stands a new canvas upright: the picture's "up" along
 *  world +Z as seen on the plane. A vertical face's plane gets its x axis from
 *  the face pick, which on a side face is world Z, so without this an image put
 *  on a wall lands turned 90 degrees. Horizontal planes have no up (0), and so
 *  do XZ and YZ, whose y axis already is +Z (0 there too). */
export function uprightRotation(plane: PlaneSpec): number {
  const sp = new SketchPlane(plane);
  if (Math.abs(sp.n.z) > 0.99) return 0;
  // world +Z in the plane's own (u, v); image up after a turn by r is (-sin r, cos r)
  const deg = (Math.atan2(-sp.u.z, sp.v.z) * 180) / Math.PI;
  return Math.round(deg * 1e6) / 1e6 + 0;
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
  const mm = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_MM;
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
    if (!fin(img.width) || !fin(img.height) || img.width <= 0 || img.height <= 0 || img.width > 1e6 || img.height > 1e6) continue;
    if (!planeOk(c.plane)) continue;
    if (!mm(c.x) || !mm(c.y) || !mm(c.width) || !(c.width > 0)) continue;
    if (!fin(c.rotation) || Math.abs(c.rotation) > 1e9) continue;
    if (!mm(canvasHeight({ width: c.width, image: { hash: img.hash, ext: img.ext, width: img.width, height: img.height } }))) continue;
    if (out.length >= MAX_CANVASES) break;
    // a face reference goes to the sidecar's query op: only a well-formed face
    // selector survives; a bad one is dropped and the canvas keeps its plane
    const face = c.face === undefined ? undefined : sanitizeFaceSelector(c.face);
    seen.add(c.id);
    out.push({
      id: c.id,
      name: typeof c.name === "string" && c.name ? c.name.slice(0, 200) : c.id,
      image: { hash: img.hash, ext: img.ext, width: img.width, height: img.height },
      plane: c.plane,
      ...(typeof c.planeId === "string" ? { planeId: c.planeId } : {}),
      ...(face ? { face } : {}),
      x: c.x,
      y: c.y,
      rotation: (c.rotation % 360) + 0,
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

/** A face selector read from a file, rebuilt from its known fields only, or
 *  null when it is not one a canvas could have written. What a canvas stores
 *  is a by:"match" fingerprint (insert hardens the pick), so that, and the two
 *  simple face forms, are accepted; anything else, any non-finite number, an
 *  unknown surface kind or an odd body id, and the reference is dropped. Only
 *  what is checked here is passed on, so nothing extra rides to the sidecar. */
export function sanitizeFaceSelector(raw: unknown): Selector | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_MM;
  const vec = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every(fin);
  if (r.kind !== "face") return null;
  const body = r.body === undefined ? undefined
    : typeof r.body === "string" && /^[A-Za-z0-9_:-]{1,128}$/.test(r.body) ? r.body : null;
  if (body === null) return null;
  const withBody = <T extends object>(sel: T) => (body !== undefined ? { ...sel, body } : sel);
  if (r.by === "nearest" && vec(r.point)) return withBody({ kind: "face" as const, by: "nearest" as const, point: [...r.point] as [number, number, number] });
  if (r.by === "normal" && vec(r.dir)) return withBody({ kind: "face" as const, by: "normal" as const, dir: [...r.dir] as [number, number, number] });
  if (r.by !== "match" || !r.fp || typeof r.fp !== "object") return null;
  const fp = r.fp as Record<string, unknown>;
  if (!vec(fp.centroid) || !vec(fp.normal)) return null;
  const SURF = ["plane", "cylinder", "cone", "sphere", "torus", "bspline", "other"];
  if (fp.area !== undefined && !(fin(fp.area) && fp.area >= 0)) return null;
  if (fp.radius !== undefined && !(fin(fp.radius) && fp.radius >= 0)) return null;
  if (fp.surface !== undefined && !(typeof fp.surface === "string" && SURF.includes(fp.surface))) return null;
  if (r.nth !== undefined && !(Number.isInteger(r.nth) && (r.nth as number) >= 0 && (r.nth as number) < 1e6)) return null;
  const clean = {
    centroid: [...fp.centroid] as [number, number, number],
    normal: [...fp.normal] as [number, number, number],
    ...(fp.area !== undefined ? { area: fp.area as number } : {}),
    ...(fp.surface !== undefined ? { surface: fp.surface as NonNullable<import("../types").FaceFingerprint["surface"]> } : {}),
    ...(fp.radius !== undefined ? { radius: fp.radius as number } : {}),
  };
  return withBody({ kind: "face" as const, by: "match" as const, fp: clean, ...(r.nth !== undefined ? { nth: r.nth as number } : {}) });
}
