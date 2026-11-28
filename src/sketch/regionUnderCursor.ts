// The committed sketch area a model-view pointer at (x, y) would take.
//
// One function for every caller (the model view's hover and click in main.ts,
// Press/Pull's pick phase), so the rule cannot drift between them: the front-
// most visible region under the cursor, EXCEPT where the body hides it. A region
// behind the surface the cursor is on is not drawn there (the fills are
// depth-tested), so a click there belongs to the face in front.
//
// Without that exception the sketch a body was extruded from, left visible,
// took every click aimed at a face above or beside it whenever the ray happened
// to cross its outline: from the top every top face, from an angle most side
// faces, with no highlight anywhere because the area it lit was behind the
// solid. A sketch lying ON the face stays inside the occluder's two-pixel
// allowance, so EDGE > sketch REGION > body FACE still holds where the user
// can see the sketch.
//
// Extrude and Loft pick their profiles through this too. `keep` names areas the
// calling tool has already PICKED: those stay pickable behind the body, because
// the tool's own preview solid (Loft's, Extrude's built preview for a taper or
// a target) is standing on exactly those areas, and the click that drops one
// has to reach it. The tools also pass the area the user just clicked, at that
// same spot (lastClickAt): dropping an area takes it out of the selection, and
// without that the same click could not put it back while the body hid it.
// Extrude draws its picked areas' outline on top of
// everything, so what it keeps is also what the user can see.
import type * as THREE from "three";
import type { SketchOverlay, WorldRegion } from "./overlay";

export interface RegionPickView {
  rayFrom(clientX: number, clientY: number): { ray: THREE.Ray };
  behindSurfaceAt(clientX: number, clientY: number): (world: THREE.Vector3) => boolean;
}

/** A region's identity across overlay rebuilds (the objects are re-detected on
 *  every preview rebuild; the sketch and the interior point are stable). */
export function regionKey(wr: WorldRegion): string {
  const p = wr.interior3D;
  return `${wr.sketchId}|${[p.x, p.y, p.z].map((v) => (v ?? 0).toFixed(3)).join(",")}`;
}

/** The click that dropped an area can pick it again at the same spot, even while
 *  a body hides it (dropping took it out of the selection, and an unselected area
 *  behind a body is not drawn, so it is otherwise unreachable). Only THAT spot: a
 *  remembered area must not take clicks aimed at the body's faces elsewhere. */
export interface LastClick { key: string; x: number; y: number }
export const UNDO_CLICK_PX = 4;
export function lastClickAt(last: LastClick | null, wr: WorldRegion, x: number, y: number): boolean {
  return !!last && last.key === regionKey(wr) && Math.hypot(last.x - x, last.y - y) <= UNDO_CLICK_PX;
}

export function regionUnderCursor(
  overlay: Pick<SketchOverlay, "committedRegionAtRay">,
  view: RegionPickView,
  clientX: number,
  clientY: number,
  keep?: (wr: WorldRegion) => boolean,
): WorldRegion | null {
  const ray = view.rayFrom(clientX, clientY).ray;
  const behind = view.behindSurfaceAt(clientX, clientY);
  return overlay.committedRegionAtRay(ray, (world, wr) => behind(world) && !keep?.(wr));
}
