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
import { setPrompt } from "../ui/prompt";
import { t } from "../i18n";
import type { SketchOverlay, WorldRegion } from "./overlay";
import { pointInRegion } from "./region";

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

/** What the hidden-profile check reads off the viewport. */
export interface ProfileView extends RegionPickView {
  projectToScreen(world: THREE.Vector3): { x: number; y: number };
  readonly camera: THREE.Camera;
}

/** Rays one check may cast. Past it the answer is "not hidden": the prompt says
 *  nothing rather than something it has not looked at. */
const HIDDEN_RAYS = 64;

/** Is every one of these areas behind a body from here, so that no click can take
 *  one? Each is looked at in its middle and near its outline, and one point in
 *  the open is enough to leave it pickable. */
export function allRegionsHidden(regions: readonly WorldRegion[], view: Pick<ProfileView, "projectToScreen" | "behindSurfaceAt">): boolean {
  let rays = 0;
  for (const wr of regions) {
    const { loop, interior } = wr.region;
    const step = Math.max(1, Math.ceil(loop.length / 8));
    const near = loop.filter((_, i) => i % step === 0)
      .map((p) => p.clone().lerp(interior, 0.1))
      .filter((p) => pointInRegion(p, wr.region))
      .map((p) => wr.plane.to3D(p.x, p.y));
    for (const world of [wr.interior3D, ...near]) {
      if (++rays > HIDDEN_RAYS) return false;
      const at = view.projectToScreen(world);
      if (!view.behindSurfaceAt(at.x, at.y)(world)) return false;
    }
  }
  return regions.length > 0;
}

/** The prompt of a tool that waits for a profile to be clicked. A profile behind
 *  a body is neither drawn nor pickable (the rule above), and "select a profile"
 *  over a plain grey plate left the user clicking at nothing: the sketch they had
 *  just finished was under it. So while every profile is hidden, and after a click
 *  aimed at a hidden one, the prompt says that and what to do. */
export class ProfilePrompt {
  private text = "";
  private hidden = false;
  private seenFrom = "";
  /** `text` has to stay readable: only a click can say that one is hidden, and
   *  then beside `text` */
  private optional = false;

  constructor(
    private overlay: Pick<SketchOverlay, "regions" | "committedRegionAtRay">,
    private view: ProfileView,
    /** areas the user is not looking for: picked already, or not this tool's to take */
    private skip: (wr: WorldRegion) => boolean,
  ) {}

  /** Ask for a profile with `text`, or say that they are all hidden. `optional`:
   *  the tool has enough already, or `text` is a warning the user must get to
   *  read, so it is shown whatever is hidden. Every way into a pick phase goes
   *  through here: a prompt set past it is replaced by the last session's. */
  ask(text: string, optional = false): void {
    this.text = text;
    this.optional = optional;
    this.look();
    this.say();
  }

  /** A pick changed what is still needed; the request itself stays. */
  again(optional: boolean): void {
    this.ask(this.text, optional);
  }

  /** Answer one click with `text`. It stays until there is something new to say. */
  answer(text: string): void {
    this.hidden = false;
    setPrompt(text);
  }

  /** The pointer moved over `hit` (what a click would take). Looks again when the
   *  view has changed since, but not in the middle of an orbit. */
  moved(hit: WorldRegion | null, buttons: number): void {
    const was = this.hidden;
    if (hit) this.hidden = false;
    else if (!buttons && this.viewKey() !== this.seenFrom) this.look();
    if (this.hidden !== was) this.say();
  }

  /** A click took nothing. When a profile lies under it behind the body, say so. */
  missed(clientX: number, clientY: number): void {
    const wr = this.overlay.committedRegionAtRay(this.view.rayFrom(clientX, clientY).ray);
    if (!wr || this.skip(wr)) return;
    this.hidden = true;
    this.say();
  }

  private look(): void {
    this.seenFrom = this.viewKey();
    this.hidden = !this.optional && allRegionsHidden(this.overlay.regions.filter((wr) => !this.skip(wr)), this.view);
  }

  private viewKey(): string {
    const c = this.view.camera;
    return [...c.matrixWorld.elements, ...c.projectionMatrix.elements].join();
  }

  private say(): void {
    if (!this.hidden) setPrompt(this.text);
    else setPrompt(this.optional ? t("feature.profileHiddenToo", { prompt: this.text }) : t("feature.profileHidden"));
  }
}
