// Cameras + navigation. Perspective and Orthographic kept in parallel; toggle
// preserves apparent zoom. camera-controls (yomotsu) with a MCAD-style mouse
// map: middle = orbit, right = pan, wheel = zoom; Shift+middle = pan. The
// middle button's two jobs can be swapped (View menu, mouseLayout.ts).

import * as THREE from "three";
import CameraControls from "camera-controls";
import { foldPivot } from "./orbitPivot";
import { isSaneBox, isSaneCoord } from "./modelBox";
import { PERSP_FAR_MIN, PERSP_NEAR_MIN } from "./depthRange";
import type { MouseLayout } from "./mouseLayout";

CameraControls.install({ THREE });

const FOV = 45;
// Closest the perspective camera may sit to its pivot (mm). Kept comfortably above
// the camera's smallest near plane (0.1, depthRange.ts) so an extreme zoom-in can't push the surface behind
// near — which used to clip the whole model away, leaving just the grid.
const MIN_PERSP_DIST = 0.5;
/** Half-extent framed when there is nothing to frame (an empty document), in mm.
 *  Roughly a fist-sized part, so the ground grid lands at a legible scale rather
 *  than as one enormous cell or a haze of tiny ones. */
const EMPTY_VIEW_MM = 50;
/** The orthographic camera's depth range: near = -this, far = +this, measured
 *  from the camera, so everything within it is DRAWN, behind the camera too. */
const ORTHO_DEPTH_MM = 10000;

/** How far from the box centre Fit puts the camera, for a bounding sphere of
 *  radius `r` (padding already applied).
 *
 *  Perspective: the distance at which the sphere just fills the vertical FOV.
 *
 *  Orthographic: the frustum carries the scale, so the distance changes nothing
 *  on screen. It decides where the camera stands in the scene, and that
 *  matters for picking: the depth range reaches ORTHO_DEPTH_MM BEHIND the
 *  camera, so geometry back there is drawn, but a pick ray starts at the
 *  camera, so it cannot be clicked, and a click on it selects whatever is drawn
 *  under it. So the camera goes 2r out, or further when the rest of the model
 *  reaches further toward it: `reach` is how far the model's bounding sphere
 *  extends from the centre toward the camera. Never so far that the framed
 *  sphere leaves the depth range, which caps it at ORTHO_DEPTH_MM - r.
 *
 *  This used to be max(controls.distance, 2r), which keeps the camera wherever
 *  it already was when that is further out. A camera an absurd box had thrown
 *  5.2e100 mm away therefore STAYED there on every later Fit in Ortho (and in
 *  Auto on a straight-on view, which is ortho too), with the model 5e100 mm
 *  beyond the far plane: a blank view that Fit could not recover. Nothing
 *  about the previous camera belongs in the answer. A bare 2r, the first
 *  replacement, stood the camera INSIDE an assembly after Isolate and Fit
 *  (measured in the app on a Front view: 19.9 mm from a 10 mm part). Show all
 *  then drew the plate in front of the part, and a click on the plate
 *  selected the part. */
export function fitDistance(r: number, ortho: boolean, reach = 0): number {
  if (!ortho) return r / Math.sin((FOV * Math.PI) / 180 / 2);
  const framed = r * 2;
  // `reach > framed` rather than Math.max, so a NaN reach falls back to 2r
  const clear = reach > framed ? reach : framed;
  return Math.min(clear, Math.max(framed, ORTHO_DEPTH_MM - r));
}

export interface CameraRig {
  controls: CameraControls;
  get active(): THREE.Camera;
  isOrtho(): boolean;
  /** 'auto' = Fusion's "Perspective with Ortho Faces": perspective while orbiting,
   *  orthographic whenever the view axis is world-axis-aligned — so straight-on
   *  views are truly flat (no parallax skew between bodies). */
  projectionMode(): ProjectionMode;
  setProjectionMode(mode: ProjectionMode): void;
  resize(w: number, h: number): void;
  update(dt: number): boolean;
  /** Zoom by a multiplicative factor (>1 = zoom out, <1 = zoom in). Works in BOTH
   *  projections via absolute dolly/zoom, so it's immune to the wheel-action
   *  ambiguity that left perspective unable to zoom in WebKitGTK. When `pivot`
   *  (a world point, usually under the cursor) is given, zooms TOWARD it
   *  (MCAD-style dolly-to-cursor) instead of toward the orbit target. */
  zoomBy(factor: number, pivot?: THREE.Vector3): void;
  /** Where the content is, so a zoom cannot walk the orbit target away from
   *  it. `null` when there is no model: zoom then behaves as before. */
  setContentBounds(box: THREE.Box3 | null): void;
  /** Whether a zoom IN may pull the orbit target back into the content ball
   *  (see containTarget). On by default; sketch view turns it off. Zooming out
   *  is always contained. */
  setZoomContainment(on: boolean): void;
  /** Half the visible view height at the orbit target, in world units — the
   *  natural scale for making input steps (SpaceMouse pan) zoom-proportional
   *  in BOTH projections, like wheel zoom already is. */
  viewScale(): number;
  fit(box: THREE.Box3, enableTransition?: boolean): void;
  setStandardView(view: StandardView): void;
  /** orient to an arbitrary view direction (eye = target + dir·d), with a chosen
   *  world up. Used by the ViewCube for corners/edges and for redefined sides. */
  setViewDir(dir: THREE.Vector3, up: THREE.Vector3): void;
  /** Roll (bank) the view around the forward / screen-into-monitor axis by
   *  `angle` radians. camera-controls has no native roll, so we rotate the
   *  camera up-vector about the view direction and re-apply it. */
  roll(angle: number): void;
  /** Free-orbit by az/pol radians about the SCREEN axes (SpaceMouse tumble).
   *  Unlike controls.rotate(), which camera-controls clamps just short of the
   *  poles every frame (Spherical.makeSafe), this rotates the orbit up-vector
   *  along with the camera, so vertical orbit passes straight over the top —
   *  3Dconnexion-style free rotation, upside down included. */
  tumble(az: number, pol: number): void;
  /** One discrete orbit step (the arrow keys): `tumble`, unless orbit is locked
   *  — a sketch's Lock to Plane holds against a key exactly as it does against
   *  the mouse. Returns whether the view turned. */
  orbitStep(az: number, pol: number): boolean;
  /** Lock out mouse orbit (sketch "lock to plane"); middle-drag pans instead. */
  setOrbitLocked(locked: boolean): void;
  /** Which of its two jobs the middle button does without Shift (GitHub #76).
   *  Alt+left follows it, since Alt+left IS the middle button. */
  setMouseLayout(layout: MouseLayout): void;
  mouseLayout(): MouseLayout;
  /** True while the gesture in progress is an ORBIT, as opposed to a pan or a
   *  dolly. Lets the viewport decide whether a drag wants an orbit pivot
   *  without importing camera-controls' action vocabulary. */
  isOrbiting(): boolean;
  /** Swing the NEXT rotate about `point` instead of the view centre, WITHOUT
   *  moving the picture. Resolve the point per gesture and set it at drag
   *  start; clearOrbitPivot() folds it away again. */
  setOrbitPivot(point: THREE.Vector3): void;
  /** Announce an intercepted mouse orbit's start (camera-controls' own
   *  `controlstart` does not fire for one — see beginOrbit). */
  setOnOrbitStart(fn: () => void): void;
  /** Announce that a pointer drag actually MOVED the camera (an orbit or a
   *  pan), as opposed to a press. See onUserMove. */
  setOnUserMove(fn: () => void): void;
  /** Fold an orbit pivot back into a plain position/target pair. No-op when no
   *  pivot is set, and never changes what is on screen. */
  clearOrbitPivot(): void;
  lookAtPlane(
    origin: THREE.Vector3,
    normal: THREE.Vector3,
    up: THREE.Vector3,
  ): void;
  restoreUp(): void;
}

export type StandardView =
  | "front"
  | "back"
  | "left"
  | "right"
  | "top"
  | "bottom"
  | "iso";

export type ProjectionMode = "persp" | "ortho" | "auto";

/** How far one arrow-key press turns the view: 15 degrees, the SolidWorks
 *  default. The ViewCube only offers its fixed 45/90 degree targets, and a tester
 *  asked for something finer. The arrow keys' labels (shortcut.g.view* in
 *  locales/en.json) state this number; change them with it. */
export const VIEW_STEP = (15 * Math.PI) / 180;

/** What the MIDDLE mouse button should do for one press, given Shift, the
 *  sketch's orbit lock and the chosen layout (GitHub #76).
 *
 *  Pure and derived per-press, like leftButtonAction. It used to be a Shift
 *  keydown/keyup swap on `window`, which a missed keyup (focus loss with Shift
 *  held) left stuck, and which also fired in the middle of a drag.
 *
 *  The lock wins over everything: inside a sketch locked to its plane the middle
 *  button only ever pans, Shift or not, in either layout. */
export function middleButtonAction(
  shiftKey: boolean,
  orbitLocked: boolean,
  layout: MouseLayout = "middleOrbits",
): typeof CameraControls.ACTION.ROTATE | typeof CameraControls.ACTION.TRUCK {
  const A = CameraControls.ACTION;
  if (orbitLocked) return A.TRUCK;
  // Shift flips the button to its other job, whichever job is the plain one.
  const orbits = layout === "middlePans" ? shiftKey : !shiftKey;
  return orbits ? A.ROTATE : A.TRUCK;
}

/** What the LEFT mouse button should do for one press, given the modifiers held
 *  at that instant.
 *
 *  Pure and derived per-press on purpose. Without Alt the answer is always NONE,
 *  so left-click selection cannot be left broken by a modifier state that got out
 *  of sync. With Alt held it mirrors the middle button exactly, Shift, sketch
 *  lock and the mouse layout included, so the rule to teach is simply
 *  "Option+left-drag IS middle-drag". */
export function leftButtonAction(
  altKey: boolean,
  shiftKey: boolean,
  orbitLocked: boolean,
  layout: MouseLayout = "middleOrbits",
):
  | typeof CameraControls.ACTION.NONE
  | typeof CameraControls.ACTION.ROTATE
  | typeof CameraControls.ACTION.TRUCK {
  const A = CameraControls.ACTION;
  if (!altKey) return A.NONE; // left belongs to selection
  return middleButtonAction(shiftKey, orbitLocked, layout);
}


export function createCameraRig(
  dom: HTMLElement,
  aspect: number,
): CameraRig {
  // the viewport moves near/far to fit what is drawn, every frame (depthRange.ts)
  const persp = new THREE.PerspectiveCamera(FOV, aspect, PERSP_NEAR_MIN, PERSP_FAR_MIN);
  persp.up.set(0, 0, 1); // Z-up
  persp.position.set(80, -120, 90);

  const frustum = 100;
  const ortho = new THREE.OrthographicCamera(
    (-frustum * aspect) / 2,
    (frustum * aspect) / 2,
    frustum / 2,
    -frustum / 2,
    -ORTHO_DEPTH_MM,
    ORTHO_DEPTH_MM,
  );
  ortho.up.set(0, 0, 1);
  ortho.position.copy(persp.position);

  let usingOrtho = false;
  let active: THREE.Camera = persp;
  let mode: ProjectionMode = "auto";
  let rollAngle = 0; // persistent view bank (radians), re-applied each update()
  let orbitLocked = false; // sketch "lock to plane": disable mouse orbit
  let mouseLayout: MouseLayout = "middleOrbits"; // GitHub #76, set by the viewport
  type MouseAction = CameraControls["mouseButtons"]["left"];
  /** The mouse orbit in progress, if any (see beginOrbit). Declared up here
   *  because the button-map listener below reads it. */
  let orbitDrag: { id: number; x: number; y: number; button: "left" | "middle"; restore: MouseAction } | null = null;
  // ortho zoom queued this frame but not yet applied by controls.update() —
  // lets same-frame wheel bursts chain correctly (see zoomBy).
  let pendingOrthoZoom: number | null = null;

  const controls = new CameraControls(persp, dom);
  // camera-controls assumes Y-up by default; tell it we orbit around +Z so the
  // ViewCube, standard views, and orbit all behave in CAD (Z-up) space.
  controls.updateCameraUp();
  // A drag follows the pointer, it does not trail it. camera-controls smooths a
  // drag toward its target with draggingSmoothTime = 0.125 s by default, which
  // puts the view about seven frames behind the mouse: a right-drag pan still
  // arriving a tenth of a second after the hand stopped. Reported from Linux as
  // "a perceptible delay between moving the mouse and the corresponding
  // movement on the screen" (field report dd5ade19). Mouse orbit and wheel zoom
  // never had it, because they go through setLookAt/dollyTo with the transition
  // off; pan (TRUCK) and every touch gesture still did. One frame of damping
  // puts nine tenths of a move on screen within two frames and all of it
  // within four, nothing a hand can feel, while still rounding off the
  // per-event jitter a raw mouse delivers. smoothTime, which paces the animated
  // standard-view and fit transitions, is untouched.
  controls.draggingSmoothTime = 1 / 60;

  // mainstream MCAD mouse map. Wheel is handled explicitly by the viewport (rig.zoomBy)
  // rather than camera-controls' built-in action: its perspective DOLLY wheel was
  // unreliable in the WebKitGTK webview, and an absolute dolly/zoom is robust.
  const A = CameraControls.ACTION;
  controls.mouseButtons.left = A.NONE; // left reserved for selection
  controls.mouseButtons.middle = middleButtonAction(false, orbitLocked, mouseLayout);
  controls.mouseButtons.right = A.TRUCK;
  controls.mouseButtons.wheel = A.NONE;

  // Shift+middle swaps the middle button to its other job (pan in the default
  // layout, orbit in the "middle pans" one). Derived per press from the event,
  // in the capture listener below, for the same reasons as Alt+left.
  //
  // Alt/Option + left-drag behaves EXACTLY like a middle-drag, for the many mice
  // and trackballs that have no middle button at all (a Mac trackball user could
  // otherwise only reach standard views: right-drag pans, but nothing free-orbits).
  // Same convention as Blender's "Emulate 3 Button Mouse" and FreeCAD's Blender
  // navigation, so the people who own this hardware already know the gesture.
  //
  // Alt is the ONLY modifier free to take: Shift and Ctrl/Cmd are both additive
  // selection here, and on macOS Ctrl+click is an OS-level secondary click that
  // never arrives as a left button anyway.
  //
  // Read from the EVENT, in the CAPTURE phase, rather than tracking Alt through
  // keydown/keyup. Two reasons, and the first is the important one:
  //   1. A missed keyup (Cmd-Tab away with Option held, focus loss, a window
  //      manager grabbing Alt+drag) would leave `left` stuck on ROTATE and kill
  //      left-click SELECTION until Alt was tapped again. Trading "cannot orbit"
  //      for "cannot select" is a bad deal. Deriving it per-press cannot desync.
  //   2. camera-controls binds its own pointerdown to this same element and is
  //      constructed first, so a bubble-phase listener would run too late to
  //      change the mapping it is about to read.
  //
  // Not while an intercepted orbit is in progress: its button sits on NONE until
  // release (see beginOrbit), and a second button pressed mid-drag putting it
  // back on ROTATE would hand the same drag to camera-controls as well.
  dom.addEventListener(
    "pointerdown",
    (e) => {
      if (!(e instanceof PointerEvent) || orbitDrag) return;
      controls.mouseButtons.left = leftButtonAction(e.altKey, e.shiftKey, orbitLocked, mouseLayout);
      controls.mouseButtons.middle = middleButtonAction(e.shiftKey, orbitLocked, mouseLayout);
    },
    { capture: true },
  );

  controls.dollyToCursor = true;

  // --- free orbit ----------------------------------------------------------
  // Rotate the camera OFFSET and the orbit UP-VECTOR together about the screen
  // axes (yaw about visual up, pitch about visual right), then re-seat
  // camera-controls in the rotated up-space. Because offset and up rotate by the
  // same quaternion, the polar angle camera-controls sees NEVER changes — the
  // pole travels with the camera, so its per-frame (0, π) clamp
  // (Spherical.makeSafe) has nothing to bite. Axis signs match controls.rotate():
  // +az orbits CCW seen from above, +pol tips the camera downward.
  //
  // A function declaration, not a method on `rig`: the pointer handlers below are
  // registered before `rig` exists, and reaching through `rig` from them would be
  // a temporal-dead-zone trap waiting for the first refactor that fires one early.
  function tumbleBy(az: number, pol: number) {
    const target = controls.getTarget(new THREE.Vector3());
    const offset = controls.getPosition(new THREE.Vector3()).sub(target);
    reseatDegenerateUp(target, offset);
    active.updateMatrixWorld();
    // visual axes from the rendered orientation (roll bank included)
    const right = new THREE.Vector3().setFromMatrixColumn(active.matrixWorld, 0);
    const vup = new THREE.Vector3().setFromMatrixColumn(active.matrixWorld, 1);
    const q = new THREE.Quaternion()
      .setFromAxisAngle(vup.normalize(), az)
      .multiply(new THREE.Quaternion().setFromAxisAngle(right.normalize(), pol));
    offset.applyQuaternion(q);
    const u = persp.up.clone().applyQuaternion(q).normalize();
    persp.up.copy(u);
    ortho.up.copy(u);
    controls.updateCameraUp();
    controls.setLookAt(
      target.x + offset.x,
      target.y + offset.y,
      target.z + offset.z,
      target.x,
      target.y,
      target.z,
      false,
    );
  }

  /** An orbit up-vector lying ON the view axis is a degenerate basis, and this
   *  gesture cannot dig itself out of one: the camera's right/up axes come out of
   *  a cross product of magnitude ~1e-16, so they are float noise, and because
   *  offset and up rotate by the SAME quaternion the angle between them is an
   *  invariant of the gesture — once parallel, parallel forever, with every frame
   *  re-deriving a different random basis. That is field report ada02e3d, "every
   *  rotation increment adjusts the view angle by 90 degrees". Fall back to a
   *  world axis that is not the view axis so the basis stays well-conditioned,
   *  the same rule restoreUp() applies on leaving a sketch.
   *
   *  The test is EXACT parallelism, not "near the pole": a view a hair off the
   *  axis (|up·fwd| = 0.999999999999995) orbits perfectly, and re-seating that
   *  one would be a visible roll snap on a view that works today. */
  function reseatDegenerateUp(target: THREE.Vector3, offset: THREE.Vector3) {
    const fwd = offset.clone().normalize();
    if (new THREE.Vector3().crossVectors(persp.up, fwd).length() > 1e-7) return;
    // Z-up is the model default; only when Z IS the view axis does it have to go.
    const up = Math.abs(fwd.z) > Math.abs(fwd.y)
      ? new THREE.Vector3(0, 1, 0)
      : new THREE.Vector3(0, 0, 1);
    persp.up.copy(up);
    ortho.up.copy(up);
    controls.updateCameraUp();
    // camera-controls only writes the camera on update(), and the caller reads
    // the RENDERED basis a line from now — square the camera itself too, or this
    // first drag step still turns on the noise we just removed.
    active.position.copy(target).add(offset);
    active.lookAt(target);
  }

  // Drive MOUSE orbit through tumbleBy as well, instead of camera-controls'
  // native ROTATE. Its rotate clamps the polar angle just short of the poles on
  // every frame, so a middle-drag stops dead looking straight down and can never
  // carry on over the top — "The view rotation is artificially constrained and
  // cannot rotate freely beyond a certain limit" (field report 73038285). The
  // SpaceMouse has orbited freely all along precisely because it took this path.
  //
  // Only presses that WOULD have been A.ROTATE are taken over; TRUCK (pan, on
  // right-drag and on Shift+middle) stays with camera-controls, as does every
  // touch gesture. The button map remains authoritative — this reads it rather
  // than re-deriving which button orbits.
  /** Called when an intercepted mouse orbit BEGINS — the replacement for
   *  camera-controls' `controlstart`, which no longer fires for one. Set by the
   *  viewport, which uses it to aim the orbit pivot. */
  let onOrbitStart: (() => void) | undefined;
  /** Called when a pointer drag MOVES the camera. Not the same as a gesture
   *  starting: camera-controls fires `controlstart` on every press on the
   *  canvas, a left SELECTION click included (its action is NONE, and it moves
   *  nothing), so a start cannot say whether the user moved the camera. The
   *  viewport needs exactly that to know when a load's owed Fit must give way:
   *  a click on the view while a document loads cost it its framing. */
  let onUserMove: (() => void) | undefined;
  // camera-controls fires `control` on every pointer move of any press, the
  // selection press included, so only a press mapped to an action counts.
  controls.addEventListener("control", () => {
    if (controls.currentAction !== A.NONE) onUserMove?.();
  });
  const TAU = Math.PI * 2;

  /** Which button map slot this press uses, or null for one we never orbit on. */
  function slotFor(button: number): "left" | "middle" | null {
    return button === 0 ? "left" : button === 1 ? "middle" : null;
  }

  function beginOrbit(e: PointerEvent) {
    const slot = slotFor(e.button);
    if (!slot || orbitDrag) return;
    const action = controls.mouseButtons[slot];
    if (action !== A.ROTATE) return; // pan, selection, or orbit-locked — not ours
    // Hide it from camera-controls, which reads the map in its own (bubble-phase)
    // pointerdown a moment from now, and restore the value on release.
    orbitDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, button: slot, restore: action };
    controls.mouseButtons[slot] = A.NONE;
    // camera-controls fires `controlstart` when IT begins a gesture, and the
    // viewport hangs the orbit pivot off that event. Taking the press away from
    // it also took that event away, so the pivot silently stopped being applied
    // to mouse orbits — announce the start ourselves.
    onOrbitStart?.();
  }

  function moveOrbit(e: PointerEvent) {
    if (!orbitDrag || e.pointerId !== orbitDrag.id) return;
    const dx = e.clientX - orbitDrag.x;
    const dy = e.clientY - orbitDrag.y;
    orbitDrag.x = e.clientX;
    orbitDrag.y = e.clientY;
    if (dx !== 0 || dy !== 0) onUserMove?.();
    // camera-controls' own conversion, so the drag feels identical: it divides
    // by HEIGHT for both axes (its comment: "to refer the resolution") and
    // passes the negated pointer delta to rotate().
    const h = dom.clientHeight || 1;
    tumbleBy((-TAU * dx) / h, (-TAU * dy) / h);
  }

  function endOrbit(e: PointerEvent) {
    if (!orbitDrag || e.pointerId !== orbitDrag.id) return;
    controls.mouseButtons[orbitDrag.button] = orbitDrag.restore;
    orbitDrag = null;
  }

  // Capture phase for the same reason the Alt+left mapping above uses it:
  // camera-controls is constructed first and binds its own pointerdown to this
  // element, so a bubble-phase listener would run after it had already read the
  // map. The move/up pair goes on the document because a drag routinely leaves
  // the canvas, and `pointercancel` matters — a lost pointer must not strand
  // the button on A.NONE and kill orbit for the rest of the session.
  dom.addEventListener("pointerdown", (e) => { if (e instanceof PointerEvent) beginOrbit(e); }, { capture: true });
  const doc = dom.ownerDocument;
  doc.addEventListener("pointermove", (e) => { if (e instanceof PointerEvent) moveOrbit(e); });
  doc.addEventListener("pointerup", (e) => { if (e instanceof PointerEvent) endOrbit(e); });
  doc.addEventListener("pointercancel", (e) => { if (e instanceof PointerEvent) endOrbit(e); });
  window.addEventListener("blur", () => {
    // focus loss mid-drag never delivers pointerup
    if (orbitDrag) {
      controls.mouseButtons[orbitDrag.button] = orbitDrag.restore;
      orbitDrag = null;
    }
  });

  controls.setTarget(0, 0, 0, false);

  // Swap the active camera between projections, preserving apparent zoom in BOTH
  // directions. 'auto' mode swaps constantly (every axis-align / orbit-away), so
  // any scale mismatch would pop visibly: persp→ortho bakes the scale into the
  // frustum and clears residual ortho zoom; ortho→persp dollies to the distance
  // that reproduces the ortho apparent height.
  function swapProjection() {
    const from = active;
    const to = usingOrtho ? persp : ortho;
    const dist = controls.distance;
    to.position.copy(from.position);
    to.quaternion.copy(from.quaternion);
    if (!usingOrtho) {
      // persp -> ortho: match ortho frustum to the perspective frustum height
      const h = 2 * Math.tan((FOV * Math.PI) / 180 / 2) * dist;
      const aspect2 = (persp.aspect as number) || ortho.right / ortho.top || 1;
      ortho.top = h / 2;
      ortho.bottom = -h / 2;
      ortho.left = (-h * aspect2) / 2;
      ortho.right = (h * aspect2) / 2;
      ortho.updateProjectionMatrix();
      usingOrtho = true;
      active = to;
      controls.camera = to as THREE.PerspectiveCamera & THREE.OrthographicCamera;
      controls.updateCameraUp();
      controls.zoomTo(1, false); // frustum now carries the scale
    } else {
      // ortho -> persp: reproduce the ortho apparent height at the target
      const halfH = (ortho.top - ortho.bottom) / 2 / ortho.zoom;
      const newDist = Math.max(
        MIN_PERSP_DIST,
        halfH / Math.tan((FOV * Math.PI) / 360),
      );
      usingOrtho = false;
      active = to;
      controls.camera = to as THREE.PerspectiveCamera & THREE.OrthographicCamera;
      controls.updateCameraUp();
      controls.dollyTo(newDist, false);
    }
  }

  // 'auto' snaps to ortho when the view axis is within this of a world axis.
  // 0.5°: standard-view transitions converge well inside it, while the smallest
  // deliberate orbit nudge (~0.4°/px) leaves it after a couple of pixels.
  const AXIS_SNAP_COS = Math.cos((0.5 * Math.PI) / 180);
  const tmpTarget = new THREE.Vector3();
  const tmpPos = new THREE.Vector3();
  function viewAxisAligned(): boolean {
    const d = controls.getTarget(tmpTarget).sub(controls.getPosition(tmpPos));
    const len = d.length();
    if (len < 1e-9) return false;
    return Math.max(Math.abs(d.x), Math.abs(d.y), Math.abs(d.z)) / len >= AXIS_SNAP_COS;
  }
  /** In 'auto', keep the actual projection in sync with the view axis. Returns
   *  true when a swap happened (caller should re-render). */
  function applyAutoProjection(): boolean {
    if (mode !== "auto") return false;
    if (viewAxisAligned() === usingOrtho) return false;
    swapProjection();
    return true;
  }

  // ---- keeping the orbit target near the model --------------------------------
  //
  // Dolly-to-cursor is a similarity about the point under the cursor: camera
  // AND orbit target are scaled about it, which is what pins that point to its
  // pixel. Zooming OUT scales them away from it, and over empty space the
  // "point under the cursor" is invented at orbit distance (cursorWorldPoint),
  // so every zoom-out notch with the cursor off the model walks the orbit
  // target further from anything on screen. Nothing ever pulled it back: after
  // a few notches the default "View" pivot mode was orbiting a point hundreds
  // of millimetres from the part, and the model swung around a centre the user
  // could not see. Reported as "orbits around the wrong point" on a 270 mm
  // laptop stand, 2026-09-07; the same drift was measured on a BrokkrSculpt
  // file saved with its target 435 mm from a 133 mm model.
  //
  // The invariant: after a zoom, the orbit target lies inside a ball around the
  // model's bounding box, CONTENT_RADIUS_FACTOR times its half-diagonal. When
  // the similarity puts it outside, the target is pulled back to the ball
  // along the same line and the camera is moved by the SAME vector, so the view
  // direction and the zoom are exactly what the gesture asked for and only the
  // point under the cursor slides by the clamp. Making zoom-out asymmetric
  // (dollying axially) would stop the drift too, but it makes zoom-in-then-out
  // non-reversible; the clamp keeps every notch reversible until the ball is
  // reached. Pan (TRUCK) is deliberately not clamped: moving the target off the
  // model is what a pan is for, and Fit brings it back.
  const CONTENT_RADIUS_FACTOR = 1.5;
  const CONTENT_RADIUS_MIN_MM = 25;
  let contentCentre: THREE.Vector3 | null = null;
  let contentRadius = CONTENT_RADIUS_MIN_MM;
  // Zooming IN is not contained in sketch view (field report 262d70bb, "it
  // jumps around a bit"): the drawing can sit anywhere on the plane, far
  // outside a small model's ball, and every notch toward it slid the point
  // under the cursor back toward the model, 6.2 mm over 8 notches in the
  // reported document. A zoom in leaves the target on what is under the
  // cursor, which is on screen. Zooming OUT stays contained everywhere: that
  // is the drift the ball exists for, and it would outlast the sketch.
  let zoomContainment = true;
  /** Pull `target` into the content ball, moving `cam` by the same vector. */
  function containTarget(cam: THREE.Vector3, target: THREE.Vector3, zoomFactor: number) {
    if (!contentCentre || (!zoomContainment && zoomFactor < 1)) return;
    const limit = contentRadius * CONTENT_RADIUS_FACTOR;
    const away = target.clone().sub(contentCentre);
    const d = away.length();
    if (d <= limit) return;
    const shift = away.multiplyScalar(limit / d - 1); // toward the centre, by the overshoot
    target.add(shift);
    cam.add(shift);
  }

  // ---- orbit pivot ---------------------------------------------------------
  //
  // Orbiting about a point that is NOT the view centre is expressed as
  // camera-controls' focalOffset: setOrbitPoint() puts the orbit target on the
  // pivot and shifts the camera back by exactly as much in screen space, so the
  // picture is unchanged and the next rotate swings about the pivot.
  //
  // The catch is that a live focalOffset makes controls.getPosition() report a
  // camera that is NOT the one being rendered, and nearly everything else in
  // this file is built on those two being the same thing — zoomBy's
  // dolly-to-cursor similarity above all, which pins a world point to its pixel
  // by scaling the camera/target pair about it. So the offset is FOLDED BACK
  // OUT as soon as the gesture that needed it has settled.
  //
  // The fold is invisible because translating the camera AND the target by the
  // same vector leaves both the rendered position and the orientation
  // untouched: setLookAt only ever sees the pair, and the pair is only moved.
  //
  // Nothing here touches the camera up-vector, so it cannot walk into the
  // gimbal-lock hazard restoreUp() guards against — the pole is unmoved.
  const tmpOffset = new THREE.Vector3();
  // The camera/target pair from just before the pivot was set. Only meaningful
  // until the next controls.update(), which is exactly the window in which the
  // rendered camera does not yet reflect the offset and so cannot be measured.
  let pivotStash: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;

  function orbitPivotSet(): boolean {
    return controls.getFocalOffset(tmpOffset).lengthSq() > 0;
  }

  function setOrbitPivot(point: THREE.Vector3) {
    clearOrbitPivot(); // never stack a pivot on a pivot
    // camera-controls builds the compensating offset from the camera's current
    // basis, and two things about that basis are not what it assumes here:
    //  - update() banks `rollAngle` on top of camera-controls' own orientation
    //    every frame. Left on, the bank is baked into the offset and then
    //    applied a second time on the next frame, tipping the view.
    //  - setOrbitPoint reads matrixWorldInverse, which only a render recomputes
    //    — and this viewport renders on demand, so the last drawn frame is not
    //    a promise that it is current. Invert it here instead of trusting that.
    if (rollAngle !== 0) active.rotateZ(-rollAngle);
    active.updateMatrixWorld();
    active.matrixWorldInverse.copy(active.matrixWorld).invert();
    pivotStash = {
      pos: controls.getPosition(new THREE.Vector3(), false),
      target: controls.getTarget(new THREE.Vector3(), false),
    };
    controls.setOrbitPoint(point.x, point.y, point.z);
    if (rollAngle !== 0) {
      active.rotateZ(rollAngle);
      active.updateMatrixWorld();
    }
  }

  function clearOrbitPivot() {
    const stash = pivotStash;
    pivotStash = null;
    if (!orbitPivotSet()) return;
    const pos = controls.getPosition(new THREE.Vector3(), false);
    const target = controls.getTarget(new THREE.Vector3(), false);
    // active.position is where the offset actually put the camera; foldPivot
    // moves the reported pair onto it without re-aiming anything.
    const folded = foldPivot(pos, target, active.position);
    controls.setFocalOffset(0, 0, 0, false);
    if (stash) {
      // No frame has been drawn since the pivot was set, so active.position is
      // still the PRE-pivot camera and the fold above is meaningless. Nothing
      // has been orbited yet either, which is what makes restoring the stashed
      // pair exactly equivalent.
      controls.setLookAt(
        stash.pos.x,
        stash.pos.y,
        stash.pos.z,
        stash.target.x,
        stash.target.y,
        stash.target.z,
        false,
      );
      return;
    }
    controls.setLookAt(
      folded.pos.x,
      folded.pos.y,
      folded.pos.z,
      folded.target.x,
      folded.target.y,
      folded.target.z,
      false,
    );
  }

  const rig: CameraRig = {
    controls,
    get active() {
      return active;
    },
    isOrtho() {
      return usingOrtho;
    },
    projectionMode() {
      return mode;
    },
    setProjectionMode(m: ProjectionMode) {
      mode = m;
      const wantOrtho = m === "ortho" || (m === "auto" && viewAxisAligned());
      if (wantOrtho !== usingOrtho) swapProjection();
    },
    resize(w: number, h: number) {
      const aspect2 = w / h;
      persp.aspect = aspect2;
      persp.updateProjectionMatrix();
      const halfH = (ortho.top - ortho.bottom) / 2;
      ortho.left = -halfH * aspect2;
      ortho.right = halfH * aspect2;
      ortho.updateProjectionMatrix();
    },
    update(dt: number) {
      pendingOrthoZoom = null; // camera.zoom is authoritative again after this update
      const moved = controls.update(dt);
      // The rendered camera now reflects any pivot offset, so clearOrbitPivot()
      // can measure it instead of falling back to the stash.
      pivotStash = null;
      // Fold a finished orbit pivot away, but only once the motion has settled:
      // clearOrbitPivot() writes with enableTransition=false, which would snap
      // a damped orbit's tail dead if it landed mid-glide.
      // `!orbitDrag` for the same reason isOrbiting checks it: during an
      // intercepted mouse orbit camera-controls is idle and currentAction is
      // NONE, so without this the pivot would be folded away on the first frame
      // of the very drag it was set for.
      if (!controls.active && controls.currentAction === A.NONE && !orbitDrag) clearOrbitPivot();
      const swapped = applyAutoProjection();
      // Apply the persistent roll AFTER camera-controls positions the camera.
      // update() always rewrites the orientation from its own spherical state,
      // so re-banking every frame is idempotent — no drift, no position change,
      // and it never touches camera.up (so it can't fight the sketch-plane up
      // handling or desync camera-controls, which the old updateCameraUp roll did).
      if (rollAngle !== 0) {
        active.rotateZ(rollAngle); // camera local +Z is the view axis → banks in place
        active.updateMatrixWorld();
      }
      return moved || swapped || rollAngle !== 0;
    },
    viewScale() {
      if (usingOrtho) {
        return (ortho.top - ortho.bottom) / 2 / ortho.zoom;
      }
      return controls.distance * Math.tan((FOV * Math.PI) / 360);
    },
    setContentBounds(box: THREE.Box3 | null) {
      if (!box || box.isEmpty()) {
        contentCentre = null;
        return;
      }
      contentCentre = box.getCenter(new THREE.Vector3());
      contentRadius = Math.max(CONTENT_RADIUS_MIN_MM, box.getSize(new THREE.Vector3()).length() / 2);
    },
    zoomBy(factor: number, pivot?: THREE.Vector3) {
      // Everything below treats getPosition() as the rendered camera, which an
      // orbit pivot's screen-space offset falsifies — a wheel notch during the
      // damped tail of an orbit would drift the point under the cursor.
      clearOrbitPivot();
      const f = Math.max(0.1, Math.min(10, factor));
      if (usingOrtho) {
        // ortho.zoom only commits at the next controls.update(); fast wheels
        // deliver several events per frame, so chain off the PENDING zoom or
        // each same-frame step recomputes k against a stale value (over-trucks
        // the cursor tracking and drops all but one step of zoom).
        const curZoom = pendingOrthoZoom ?? ortho.zoom;
        const newZoom = Math.max(1e-4, curZoom / f);
        pendingOrthoZoom = newZoom;
        if (pivot) {
          // keep the cursor point fixed on screen: TRUCK camera and target together
          // toward it as the frustum shrinks/grows (k = 1 − oldZoom/newZoom).
          // Moving only the target re-aims the camera at it — a rotation that
          // progressively tilted the locked sketch view ~3°/click. Translating
          // both endpoints by the same delta keeps the view direction bit-exact.
          const target = controls.getTarget(new THREE.Vector3());
          const pos = controls.getPosition(new THREE.Vector3());
          const k = 1 - curZoom / newZoom;
          const nc = new THREE.Vector3(pos.x + (pivot.x - target.x) * k, pos.y + (pivot.y - target.y) * k, pos.z + (pivot.z - target.z) * k);
          const nt = new THREE.Vector3(target.x + (pivot.x - target.x) * k, target.y + (pivot.y - target.y) * k, target.z + (pivot.z - target.z) * k);
          containTarget(nc, nt, f);
          controls.setLookAt(nc.x, nc.y, nc.z, nt.x, nt.y, nt.z, false);
        }
        controls.zoomTo(newZoom, false);
      } else if (pivot) {
        // Dolly TOWARD THE CURSOR: scale the camera AND the orbit target about
        // the cursor point. That is a similarity about that point, so the point
        // under the cursor is pinned to its pixel by construction and cannot
        // drift away.
        //
        // This restores the behaviour that ef432dc (2026-07-12) replaced with an
        // axial dolly. Projecting the pivot onto the view axis threw its LATERAL
        // component away, so the camera dived forward while nothing tracked
        // sideways: whatever you aimed at slid off screen within ~7 notches and
        // the view filled with unrelated geometry. Field reports 9f62a2ac
        // ("camera teleports somewhere else") and db83c26e ("center point is
        // getting out of focus when scrolling in"), and plausibly 411082f2.
        //
        // ef432dc's justification — "in perspective any lateral camera move
        // re-angles the model" — is false for THIS branch: the camera→target
        // offset is (cam-target)*ff in both forms, so setLookAt receives
        // identical spherical angles and only a translated target. The
        // ~3°/click tilt it was chasing lived in the ORTHO branch and was fixed
        // separately, 55 minutes later, in a056aca.
        const cam = controls.getPosition(new THREE.Vector3());
        const target = controls.getTarget(new THREE.Vector3());
        const forward = target.clone().sub(cam).normalize();
        const depth = pivot.clone().sub(cam).dot(forward);
        // cursor point at/behind the camera (degenerate raycast) → dolly to target
        const anchor = depth > MIN_PERSP_DIST ? pivot : target;
        let ff = f;
        if (ff < 1) {
          // Zooming IN only. Clamp against whichever is nearer — the orbit
          // target or the surface under the cursor — because the surface is
          // often much closer than the target, and guarding only the target let
          // an extreme zoom push the surface through the near plane.
          //
          // The `ff < 1` gate is load-bearing: |cam-pivot| is routinely already
          // inside MIN_PERSP_DIST when the cursor sits on a near face, so an
          // ungated clamp would hit the early `return` and refuse to zoom OUT,
          // wedging the view.
          const near = Math.min(cam.distanceTo(target), cam.distanceTo(anchor));
          if (near * ff < MIN_PERSP_DIST) {
            if (near <= MIN_PERSP_DIST) return; // already as close as we allow
            ff = MIN_PERSP_DIST / near; // land exactly at the limit this step
          }
        }
        const nc = anchor.clone().add(cam.clone().sub(anchor).multiplyScalar(ff));
        const nt = anchor.clone().add(target.clone().sub(anchor).multiplyScalar(ff));
        containTarget(nc, nt, ff);
        controls.setLookAt(nc.x, nc.y, nc.z, nt.x, nt.y, nt.z, false);
      } else {
        // no pivot (programmatic): plain dolly toward the orbit target
        controls.dollyTo(Math.max(MIN_PERSP_DIST, controls.distance * f), false);
      }
    },
    fit(box: THREE.Box3, enableTransition = true) {
      // A live pivot offset would survive the setTarget/setPosition below and
      // leave the model framed off-centre — Fit that does not centre. Same
      // reason in setStandardView, setViewDir, lookAtPlane, restoreUp, tumble.
      clearOrbitPivot();
      // Manual fit that PRESERVES the current view direction. (camera-controls'
      // fitToBox resets the orbit to an axis view under a Z-up camera.)
      const center = box.getCenter(new THREE.Vector3());
      const sphere = box.getBoundingSphere(new THREE.Sphere(center.clone()));
      // An EMPTY document has an empty box, and three.js answers that with
      // Sphere.makeEmpty() — radius -1, not 0. Multiplied through, `dist` came
      // out NEGATIVE and the camera was placed behind its own target, looking
      // away from the scene: an empty viewport with no grid and no way to tell
      // why. It never showed while startup always loaded an example part with a
      // real box. Fall back to a human-scale view of the origin instead.
      //
      // A box the camera cannot sensibly aim at gets the same answer: the
      // ±1e100 mm box of an untriangulated cone face (see modelBox.ts) framed
      // "correctly" puts the camera 5.2e100 mm out, past any far plane, and a
      // blank view with the grid gone is no better than a wrong one. The
      // viewport sanitises its boxes before they get here; this is the last
      // line, because a stranded camera is the one failure Fit cannot undo.
      let r = sphere.radius * 1.15; // padding
      if (!isSaneBox(box)) {
        r = EMPTY_VIEW_MM;
        center.set(0, 0, 0);
      } else if (!(r > 0)) {
        r = EMPTY_VIEW_MM; // a single point, in a sketch: look at IT, from as far
      }
      // The direction is taken from where a transition is HEADED (the end
      // values), not from where the camera is drawn: resetView() is
      // setStandardView("iso") and then this, in the same tick, and reading the
      // drawn camera cancelled the turn to iso (viewReset.test.ts).
      const dir = controls
        .getPosition(new THREE.Vector3())
        .sub(controls.getTarget(new THREE.Vector3()))
        .normalize();
      // `!(x > y)` rather than `x < y` so a NaN direction takes the fallback too
      if (!(dir.lengthSq() > 1e-6)) dir.set(1, -1, 0.8).normalize();
      // An animated fit eases from wherever the camera is DRAWN. camera-controls'
      // ease is critically damped, closing about three orders of magnitude a
      // second, so from a camera stranded 5.2e100 mm out it took 28.6 s at
      // 60 fps (measured, 1,714 frames) before the part was even back inside
      // the far plane. Snap instead: the user is already looking at nothing.
      const drawnPos = controls.getPosition(new THREE.Vector3(), false);
      const drawnTarget = controls.getTarget(new THREE.Vector3(), false);
      const stranded = ![drawnPos.x, drawnPos.y, drawnPos.z, drawnTarget.x, drawnTarget.y, drawnTarget.z]
        .every(isSaneCoord);
      const animate = enableTransition && !stranded;

      if (usingOrtho) {
        // frame the sphere by setting the ortho zoom via frustum height
        const aspect2 = (ortho.right - ortho.left) / (ortho.top - ortho.bottom);
        const halfH = Math.max(r, r / Math.max(aspect2, 1e-3));
        ortho.top = halfH;
        ortho.bottom = -halfH;
        ortho.left = -halfH * aspect2;
        ortho.right = halfH * aspect2;
        ortho.updateProjectionMatrix();
        // The frustum carries the scale, so the accumulated wheel zoom has to
        // go — apparent half-height is (top − bottom) / 2 / zoom, and leaving a
        // zoom of 0.2 on it means this "fit" frames five times the box it just
        // measured. Fit appeared to work exactly once, at startup while zoom was
        // still 1, and then never again: field report 76237688, "it would do it
        // once but not do it again if I zoomed out ... ok in Persp or Auto but
        // does not work properly in Ortho". Same idiom as swapProjection.
        pendingOrthoZoom = null; // a queued wheel step must not re-apply over this
        controls.zoomTo(1, false);
      }
      // How far the whole model reaches toward the camera from the framed
      // centre: after Isolate, Fit frames one part, and the rest of the
      // assembly must still end up in front of an ortho camera (fitDistance).
      const reach = contentCentre
        ? contentCentre.clone().sub(center).dot(dir) + contentRadius * 1.15
        : 0;
      const dist = fitDistance(r, usingOrtho, reach);
      controls.setTarget(center.x, center.y, center.z, animate);
      controls.setPosition(
        center.x + dir.x * dist,
        center.y + dir.y * dist,
        center.z + dir.z * dist,
        animate,
      );
    },
    setStandardView(view: StandardView) {
      clearOrbitPivot();
      rollAngle = 0;
      const d = Math.max(controls.distance, 50);
      const dirs: Record<StandardView, [number, number, number]> = {
        front: [0, -1, 0],
        back: [0, 1, 0],
        left: [-1, 0, 0],
        right: [1, 0, 0],
        top: [0, 0, 1],
        bottom: [0, 0, -1],
        iso: [1, -1, 0.8],
      };
      // A free tumble may have left the orbit up-vector anywhere; a standard view
      // means "square me to the world" — with an up that is not the view axis.
      // Z-up on Top or Bottom would lay the orbit pole exactly along the line of
      // sight, leaving no well-defined "up" to turn around, and the picture then
      // snapped a quarter turn on every mouse move and every wheel notch (field
      // report ada02e3d). These two values are the ViewCube's own: FACE_VIEWS.top
      // and .bottom in viewCube.ts have always declared them, and the face-click
      // path threw them away by routing here.
      const ups: Record<StandardView, [number, number, number]> = {
        front: [0, 0, 1],
        back: [0, 0, 1],
        left: [0, 0, 1],
        right: [0, 0, 1],
        top: [0, 1, 0],
        bottom: [0, -1, 0],
        iso: [0, 0, 1],
      };
      const [ux, uy, uz] = ups[view];
      persp.up.set(ux, uy, uz);
      ortho.up.set(ux, uy, uz);
      controls.updateCameraUp();
      const [x, y, z] = dirs[view];
      const t = controls.getTarget(new THREE.Vector3());
      const n = new THREE.Vector3(x, y, z).normalize().multiplyScalar(d);
      controls.setPosition(t.x + n.x, t.y + n.y, t.z + n.z, true);
    },
    setViewDir(dir, up) {
      clearOrbitPivot();
      rollAngle = 0;
      // orient to a free direction with a chosen up. The camera keeps using +Z
      // up afterward for orbiting unless `up` differs; for the cube's axis views
      // (up = +Z) this matches setStandardView, and for top/bottom (up = ±Y) it
      // squares correctly. We set the camera up so the framing is upright.
      const d = Math.max(controls.distance, 50);
      const n = dir.clone().normalize();
      const u = up.clone().normalize();
      persp.up.copy(u);
      ortho.up.copy(u);
      controls.updateCameraUp();
      const t = controls.getTarget(new THREE.Vector3());
      controls.setLookAt(
        t.x + n.x * d,
        t.y + n.y * d,
        t.z + n.z * d,
        t.x,
        t.y,
        t.z,
        true,
      );
    },
    lookAtPlane(origin, normal, up) {
      clearOrbitPivot();
      rollAngle = 0;
      // Square the camera to a sketch plane: up = sketch +Y, look down -normal.
      // INSTANT (no transition): camera-controls aborts animated transitions on
      // any user input — a SpaceMouse twitch or an eager first click used to
      // strand the sketch view mid-flight at an oblique angle, which silently
      // ruined "draw exactly on the plane" precision. A snap is deterministic.
      persp.up.copy(up);
      ortho.up.copy(up);
      controls.updateCameraUp();
      const dist = Math.max(controls.distance, 120);
      const eye = origin.clone().addScaledVector(normal, dist);
      controls.setLookAt(
        eye.x,
        eye.y,
        eye.z,
        origin.x,
        origin.y,
        origin.z,
        false,
      );
    },
    restoreUp() {
      clearOrbitPivot();
      rollAngle = 0;
      // Re-seat the orbit AFTER changing up: updateCameraUp() only rebuilds the
      // internal up-basis — the stored spherical state still encodes the OLD
      // basis, so without setPosition the same numbers decode to a different
      // world position on the next tick (exiting a top-plane sketch snapped the
      // camera to a side-on view — the flat sketch "disappeared" edge-on).
      // Same getPosition→updateCameraUp→setPosition pattern as the library's
      // own applyCameraUp().
      const pos = controls.getPosition(new THREE.Vector3());
      // Z-up is the model default, but exiting a sketch on a Z-normal plane (XY,
      // or a plane parallel to it) leaves the camera looking straight DOWN -Z —
      // where world +Z is PARALLEL to the view axis. That is a degenerate orbit
      // basis: the pole sits on the view direction, so orbit gimbal-locks and
      // "moves a little, then jams" (SpaceMouse and mouse alike). Fall back to
      // Y-up for a near-vertical view so the basis stays well-conditioned.
      const fwd = controls.getTarget(new THREE.Vector3()).sub(pos).normalize();
      const up = Math.abs(fwd.z) > 0.999 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
      persp.up.copy(up);
      ortho.up.copy(up);
      controls.updateCameraUp();
      controls.setPosition(pos.x, pos.y, pos.z, false);
    },
    roll(angle) {
      // accumulate; the bank is re-applied every frame in update(). Cheap and
      // safe — no camera-controls state is touched here.
      rollAngle += angle;
    },
    tumble(az, pol) {
      // The SpaceMouse tumble is its own gesture, with no press to hang a pivot
      // on, so any pivot left over from a mouse orbit is folded away first
      // (#45's rule, kept). Mouse orbit reaches tumbleBy DIRECTLY and must NOT
      // clear it — the pivot is the whole point of that drag.
      clearOrbitPivot();
      tumbleBy(az, pol);
    },
    orbitStep(az, pol) {
      if (orbitLocked) return false;
      clearOrbitPivot(); // a key press has no pivot of its own, same as the SpaceMouse
      tumbleBy(az, pol);
      return true;
    },
    isOrbiting() {
      // A MOUSE orbit no longer goes through camera-controls at all — the press
      // is taken from it so the rotation can pass the poles (see beginOrbit), so
      // its `currentAction` stays NONE for the whole drag. Reading only that
      // would report "not orbiting" for the primary case and the pivot would
      // never be applied.
      if (orbitDrag) return true;
      // Mask, not equality: currentAction is an OR of every active button.
      // Deliberately only the plain rotate actions — a two-finger dolly-rotate
      // already has a pivot of its own (the pinch centre).
      const a = controls.currentAction;
      return (a & A.ROTATE) === A.ROTATE || (a & A.TOUCH_ROTATE) === A.TOUCH_ROTATE;
    },
    setOrbitPivot,
    clearOrbitPivot,
    setOnOrbitStart(fn: () => void) {
      onOrbitStart = fn;
    },
    setOnUserMove(fn: () => void) {
      onUserMove = fn;
    },
    setZoomContainment(on) {
      zoomContainment = on;
    },
    setOrbitLocked(locked) {
      orbitLocked = locked;
      // middle-drag pans while locked (no orbit); back to the layout on unlock
      if (!orbitDrag) controls.mouseButtons.middle = middleButtonAction(false, orbitLocked, mouseLayout);
    },
    setMouseLayout(layout) {
      mouseLayout = layout;
      if (!orbitDrag) controls.mouseButtons.middle = middleButtonAction(false, orbitLocked, mouseLayout);
    },
    mouseLayout() {
      return mouseLayout;
    },
  };

  return rig;
}
