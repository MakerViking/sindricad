// A visible sketch UNDER the body must not take clicks aimed at the body's faces.
//
// Thomas, 2026-11-25, on his own document: "Several of the faces are
// unselectable, and it comes and goes a bit." The document keeps the base sketch
// (f1, on XY at z = 0) visible after extruding it. committedRegionAtRay tested
// only "does the cursor ray cross a region's outline", never "is the region in
// front of what the cursor is on", and the model view gives a sketch region
// priority over a face (EDGE > sketch REGION > body FACE). So every face whose
// ray went on to cross the sketch's outline, 25 mm further down and hidden by
// the solid, selected the invisible sketch area instead: 46 of 102 probes over
// 16 of his 21 faces, depending on the camera angle (the "comes and goes"). The
// face did not even light on hover, because the hover took the hidden region too.
//
// WHAT THIS OBSERVES: pointer events delivered to the viewport's own canvas
// listeners (installPointer), through the real handleHover / handleClick, the
// real Picker against a real body mesh (assembled by the shipped
// RebuildAssembly), the real SketchOverlay built from a document, and the
// region hooks wired exactly as main.ts wires them (regionUnderCursor; a source
// check below holds main.ts to that). The oracle is what the user sees: which
// face is selected, which body's colours changed, which sketch area is selected.
// A real Viewport needs WebGL, so its methods run on a stand-in `this` (the
// reusedBodyFaceRange.test.ts pattern).
import { afterAll, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { harness, FakePointerEvent } from "./rig.testkit";
import { Viewport } from "./viewport";
import { ProgressiveModel } from "./progressive";
import { Picker } from "./picking";
import { disposeBody, type BodyMesh } from "./render";
import { RebuildAssembly, manifestFromBodies } from "../geometry/assembly";
import type { WireBodyFull } from "../geometry/assembly";
import { SketchOverlay } from "../sketch/overlay";
import { regionUnderCursor } from "../sketch/regionUnderCursor";
import type { CadDocument, RebuildResult } from "../types";
import mainSrc from "../main.ts?raw";
import pressPullSrc from "../features/pressPullTool.ts?raw";

// queueHover picks once per animation frame: run the frame at once.
vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
  cb(0);
  return 0;
});
vi.stubGlobal("cancelAnimationFrame", () => {});
// what the prompt banner says
const prompts: (string | null)[] = [];
vi.mock("../ui/prompt", () => ({ setPrompt: (m: string | null) => void prompts.push(m) }));
afterAll(() => vi.unstubAllGlobals());

const W = 800;
const H = 600;

// The body: a 40 mm block standing ON the sketch, z = 0..40, extruded from it.
// BoxGeometry's triangles come in pairs per side: +x -x +y -y +z -z (bottom is 5).
const TOP = 4;
const MINUS_Y = 3;
function block(): WireBodyFull {
  const g = new THREE.BoxGeometry(40, 40, 40).toNonIndexed();
  g.translate(0, 0, 20);
  const positions = Array.from(g.getAttribute("position").array as Float32Array);
  return {
    id: "body1", name: "Body1", etag: "e1",
    positions,
    indices: Array.from({ length: positions.length / 3 }, (_, i) => i),
    faceIds: [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5],
    faceCount: 6,
    edges: [],
  };
}
function reply(): RebuildResult {
  const bodies = [block()];
  const b = RebuildAssembly.begin(
    { protocol: 2, bbox: { min: [-20, -20, 0], max: [20, 20, 40] } },
    manifestFromBodies(bodies),
    new Map(),
    null,
    null,
  );
  if (b.kind !== "stream") throw new Error(`expected a stream, got ${b.kind}`);
  for (const w of bodies) expect(b.assembly.writeBody(w)).toBe(true);
  const r = b.assembly.complete();
  if (!r) throw new Error("assembly incomplete");
  return r;
}

// The sketch the block was extruded from, still shown: its one area is the
// block's footprint, at z = 0 under the whole solid.
const doc = {
  version: 5,
  parameters: {},
  features: [
    {
      id: "f1",
      type: "sketch",
      plane: "XY",
      entities: [{ type: "rectangle", id: "e0", x: 0, y: 0, width: 40, height: 40 }], // x, y: the centre
      constraints: [],
    },
  ],
} as unknown as CadDocument;

function setup(d: CadDocument = doc) {
  const h = harness();
  const group = new THREE.Group();
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const canvas = {
    addEventListener: (t: string, f: (e: unknown) => void) => (listeners[t] ??= []).push(f),
    removeEventListener: (t: string, f: (e: unknown) => void) => void (listeners[t] = (listeners[t] ?? []).filter((g) => g !== f)),
    style: {} as Record<string, string>,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: W, bottom: H, width: W, height: H }),
  };
  const vp = Object.create(Viewport.prototype) as Viewport & Record<string, unknown>;
  Object.assign(vp, {
    rig: h.rig,
    canvas,
    ndc: new THREE.Vector2(),
    projScratch: new THREE.Vector3(),
    sharedRaycaster: new THREE.Raycaster(),
    scene: { modelGroup: group, renderer: { localClippingEnabled: false, setSize() {} } },
    progressive: new ProgressiveModel(group, disposeBody),
    picker: new Picker(),
    cube: { handleLeftClick: () => false },
    setOverrideSide: null,
    downPos: { x: 0, y: 0 },
    dragMoved: false,
    hoverPending: null,
    hoverRaf: 0,
    highlighter: null,
    model: null,
    lastResult: null,
    streaming: false,
    suspendPicking: false,
    selectionMode: "faces",
    datumQuads: [],
    hoveredDatum: null,
    selectedDatum: null,
    resolution: new THREE.Vector2(W, H),
    targetGridZ: 0,
    datumPlaneDefs: [],
    analysis: "none",
    bodyPaint: {},
    texturePaint: {},
    zebra: false,
    combs: false,
    clipPlane: null,
    savedMats: new Map(),
    needsRender: false,
    lingerFrames: 0,
    userMovedCamera: false,
    cameraDriven: false,
  });
  (vp as unknown as { installPointer(): void }).installPointer();
  vp.setModel(reply());

  const overlay = new SketchOverlay();
  overlay.update(d);
  // main.ts's wiring, minus its sketch-open / tool-busy gate (neither is on here)
  vp.regionHoverAt = (x, y) => {
    const wr = regionUnderCursor(overlay, vp, x, y);
    overlay.setHoverRegion(wr);
    return !!wr;
  };
  vp.regionPickAt = (x, y, additive) => {
    const wr = regionUnderCursor(overlay, vp, x, y);
    if (!wr) return false;
    overlay.toggleRegionSelection(wr, additive);
    return true;
  };

  const look = (eye: [number, number, number]) => {
    h.rig.controls.setLookAt(...eye, 0, 0, 20, false);
    h.rig.update(0.016);
    h.rig.active.updateMatrixWorld(); // the renderer does this before a real frame
  };
  const pixel = (p: [number, number, number]) => {
    const n = new THREE.Vector3(...p).project(h.rig.active);
    return { clientX: ((n.x + 1) / 2) * W, clientY: ((1 - n.y) / 2) * H };
  };
  const fire = (type: string, at: { clientX: number; clientY: number }, button: number, buttons: number, ctrlKey = false) => {
    const e = Object.assign(new FakePointerEvent({ ...at, button, buttons }), { ctrlKey, metaKey: false, shiftKey: false, altKey: false });
    for (const f of listeners[type] ?? []) f(e);
  };
  /** The cursor comes to rest at `p` (one pointermove, one frame). */
  const moveTo = (p: [number, number, number]) => fire("pointermove", pixel(p), -1, 0);
  /** A plain left click at `p`, as a mouse delivers it: move, press, release. */
  const clickAt = (p: [number, number, number]) => {
    overlay.clearRegionSelection();
    vp.clearSelection();
    const at = pixel(p);
    fire("pointermove", at, -1, 0);
    fire("pointerdown", at, 0, 1);
    fire("pointerup", at, 0, 0);
    return { faces: vp.getSelectedFaceIds(), regions: overlay.selectedRegions().length };
  };
  /** Bodies wearing a colour other than their base: what is lit on screen. */
  const lit = () => {
    const b = (vp as unknown as { model: { bodies: BodyMesh[] } }).model.bodies[0]!;
    const c = b.mesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    for (let i = 0; i < c.array.length; i++) if (Math.abs((c.array[i] as number) - b.baseColors[i]!) > 1e-6) return true;
    return false;
  };
  const regionHovered = () => !!(overlay as unknown as { hovered: unknown }).hovered;
  return { vp, overlay, look, clickAt, moveTo, lit, regionHovered, fire, pixel };
}

// High above and a little to the side. The ray to the top face's centre goes
// on to cross z = 0 inside the footprint, at about (-6, 8): the hidden sketch
// area is on the line of sight, which is the whole bug.
const ABOVE: [number, number, number] = [40, -50, 300];
const BELOW: [number, number, number] = [40, -50, -300];

describe("a sketch left visible under its body (Thomas, 2026-11-25)", () => {
  it("precondition: the shown sketch has one area, exactly the block's footprint", () => {
    const { overlay } = setup();
    expect(overlay.regions.length).toBe(1);
    const xs = overlay.regions[0]!.region.loop.map((p) => p.x);
    const ys = overlay.regions[0]!.region.loop.map((p) => p.y);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([-20, 20, -20, 20]);
  });

  it("clicking the top face selects the top face, not the hidden sketch area", () => {
    const { look, clickAt } = setup();
    look(ABOVE);
    expect(clickAt([0, 0, 40])).toEqual({ faces: [TOP], regions: 0 });
  });

  it("clicking a side face whose ray crosses the sketch outline selects that face", () => {
    const { look, clickAt } = setup();
    look(ABOVE);
    expect(clickAt([0, -20, 20])).toEqual({ faces: [MINUS_Y], regions: 0 });
  });

  it("hovering the top face lights it, and lights no sketch area", () => {
    const { look, moveTo, lit, regionHovered } = setup();
    look(ABOVE);
    moveTo([0, 0, 40]);
    expect(lit(), "the face under the cursor did not light").toBe(true);
    expect(regionHovered(), "a sketch area behind the solid was hover-lit").toBe(false);
  });

  it("PRIORITY KEPT: the sketch lying ON the bottom face still wins there", () => {
    // EDGE > sketch REGION > body FACE is a user decision: a sketch you can see
    // on a face is the thing a click there takes. Only a HIDDEN one stops.
    const { look, clickAt } = setup();
    look(BELOW);
    expect(clickAt([0, 0, 0])).toEqual({ faces: [], regions: 1 });
  });

  it("moving from a lit face onto a sketch area puts the face's light out", () => {
    const { look, moveTo, lit, regionHovered } = setup();
    look(BELOW);
    moveTo([0, -20, 20]); // the -y side, seen from below: the face lights
    expect(lit()).toBe(true);
    moveTo([0, 0, 0]); // onto the bottom, where the sketch area takes the hover
    expect(regionHovered()).toBe(true);
    expect(lit(), "the side face stayed lit while the cursor sat on the sketch").toBe(false);
  });

  it("main.ts and Press/Pull ask regionUnderCursor, the rule this file tests", () => {
    // The hooks above are main.ts's, re-declared because main.ts cannot be
    // imported in a test. These hold the real ones to the same call.
    const hooks = mainSrc.slice(mainSrc.indexOf("viewport.regionHoverAt ="), mainSrc.indexOf("viewport.regionPickAt =") + 600);
    expect(hooks.match(/regionUnderCursor\(overlay, viewport, x, y\)/g)?.length, "main.ts region hooks").toBe(2);
    expect(mainSrc.includes("overlay.committedRegionAtRay("), "main.ts picks a region without the occlusion test").toBe(false);
    expect(pressPullSrc).toMatch(/regionUnderCursor\(this\.overlay, this\.viewport, e\.clientX, e\.clientY\)/);
    expect(pressPullSrc.includes("committedRegionAtRay("), "Press/Pull picks a region without the occlusion test").toBe(false);
  });
});

// ---- The same rule inside Extrude and Loft ---------------------------------
//
// Both tools picked their profiles with their own copy of the old outline-only
// test, so with the base sketch shown, an area HIDDEN under the solid took the
// click (and lit on hover) while you aimed at the visible area or the face in
// front of it. They go through regionUnderCursor now, with one exemption: an
// area the tool has already picked stays pickable, because the tool's own
// preview solid stands on it and clicking it again is how it is dropped.
//
// The tools run for real: constructed on the stand-in viewport, started, and
// driven by pointer events on the canvas their start() listened on (the
// viewport's own handlers are on it too and stand aside: suspendPicking).
import { ExtrudeTool } from "../features/extrudeTool";
import { LoftTool } from "../features/loftTool";
import { t } from "../i18n";

// setPrompt and DimInput are the only DOM the pick paths touch
(globalThis as unknown as { document: unknown }).document ??= {
  createElement: () => ({
    style: {},
    appendChild() {},
    addEventListener() {},
    remove() {},
    classList: { add() {}, remove() {}, toggle() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
  }),
  body: { appendChild() {} },
  getElementById: () => null,
};

// Two areas now: the footprint under the block, and one beside it in plain view.
const docTwo = {
  ...doc,
  features: [
    {
      id: "f1",
      type: "sketch",
      plane: "XY",
      entities: [
        { type: "rectangle", id: "e0", x: 0, y: 0, width: 40, height: 40 },
        { type: "rectangle", id: "e1", x: 60, y: 0, width: 40, height: 40 },
      ],
      constraints: [],
    },
  ],
} as unknown as CadDocument;

const UNDER = (o: SketchOverlay) => o.regions.find((r) => Math.abs(r.interior3D.x) < 20)!;
const BESIDE = (o: SketchOverlay) => o.regions.find((r) => r.interior3D.x > 40)!;

function toolSetup(kind: "extrude" | "loft") {
  const s = setup(docTwo);
  const store = { nextId: () => "f9", setPreview() {}, setEditPreview() {} };
  const tool =
    kind === "extrude"
      ? new ExtrudeTool(s.vp, s.overlay, store as never)
      : new LoftTool(s.vp, s.overlay, store as never);
  tool.start(() => {});
  /** A Ctrl-click: Extrude toggles the area without starting the depth drag
   *  (a plain click goes straight to it); Loft treats every click alike. */
  const ctrlClick = (p: [number, number, number]) => {
    const at = s.pixel(p);
    s.fire("pointermove", at, -1, 0);
    s.fire("pointerdown", at, 0, 1, true);
    s.fire("pointerup", at, 0, 0, true);
    return s.overlay.selectedRegions().map((r) => (r === UNDER(s.overlay) ? "under" : r === BESIDE(s.overlay) ? "beside" : "?"));
  };
  return { ...s, ctrlClick };
}

for (const kind of ["extrude", "loft"] as const) {
  describe(`${kind === "extrude" ? "Extrude" : "Loft"}: picking a profile with its sketch under a body`, () => {
    it("precondition: two areas, one under the block and one beside it, both on screen", () => {
      const s = toolSetup(kind);
      expect(s.overlay.regions.length).toBe(2);
      s.look(ABOVE);
      for (const p of [[0, 0, 40], [60, 0, 0]] as [number, number, number][]) {
        const at = s.pixel(p);
        expect(at.clientX > 0 && at.clientX < W && at.clientY > 0 && at.clientY < H).toBe(true);
      }
      expect((s.vp as unknown as { suspendPicking: boolean }).suspendPicking, "the tool owns the pointer").toBe(true);
    });

    it("a click on the block's top face does not pick the area hidden under it", () => {
      const s = toolSetup(kind);
      s.look(ABOVE);
      expect(s.ctrlClick([0, 0, 40])).toEqual([]);
    });

    it("hovering the block's top face lights no hidden area", () => {
      const s = toolSetup(kind);
      s.look(ABOVE);
      s.moveTo([0, 0, 40]);
      expect(s.regionHovered()).toBe(false);
    });

    it("the area in plain view still picks", () => {
      const s = toolSetup(kind);
      s.look(ABOVE);
      expect(s.ctrlClick([60, 0, 0])).toEqual(["beside"]);
    });

    it("from below, the area under the block is in view and picks", () => {
      const s = toolSetup(kind);
      s.look(BELOW);
      expect(s.ctrlClick([0, 0, 0])).toEqual(["under"]);
    });

    it("an area already picked can be dropped through the solid standing on it", () => {
      // The tool's own preview solid stands on its picked areas; dropping one is
      // a click on it. Picked from below, dropped from above.
      const s = toolSetup(kind);
      s.look(BELOW);
      expect(s.ctrlClick([0, 0, 0])).toEqual(["under"]);
      s.look(ABOVE);
      expect(s.ctrlClick([0, 0, 40])).toEqual([]);
    });

    it("an area the user dropped can be picked again at the same spot (the click that dropped it undoes)", () => {
      // Dropping an area takes it out of the tool's selection, and an unselected
      // area behind the body is not drawn. Before the tool remembered the areas
      // the user clicked, the re-add found nothing there and the area was gone
      // until a camera angle showed it (editf6 sweep: 27 VISIBLE_AREA_MISSED).
      const s = toolSetup(kind);
      s.look(BELOW);
      expect(s.ctrlClick([0, 0, 0])).toEqual(["under"]);
      s.look(ABOVE);
      expect(s.ctrlClick([0, 0, 40])).toEqual([]);
      expect(s.ctrlClick([0, 0, 40]), "the dropped area could not be re-picked").toEqual(["under"]);
    });

    it("a dropped area does not take clicks aimed at the body's face away from that spot", () => {
      const s = toolSetup(kind);
      s.look(BELOW);
      expect(s.ctrlClick([0, 0, 0])).toEqual(["under"]);
      s.look(ABOVE);
      expect(s.ctrlClick([0, 0, 40])).toEqual([]);
      expect(s.ctrlClick([10, 10, 40]), "the dropped area ghost-picked elsewhere on the face").toEqual([]);
    });

    it("an area never clicked stays unpickable behind the body, even after another was dropped", () => {
      const s = toolSetup(kind);
      s.look(BELOW);
      expect(s.ctrlClick([0, 0, 0])).toEqual(["under"]);
      s.look(ABOVE);
      expect(s.ctrlClick([0, 0, 40])).toEqual([]);
      expect(s.ctrlClick([60, 0, 0])).toEqual(["beside"]);
    });
  });
}

// An edit whose areas are gone opens with a warning that a pick replaces them. The
// hidden-profile prompt must not put an earlier session's text over it.
describe("Extrude: an edit's own warning outlives the pointer", () => {
  const NOT_FOUND = t("feature.extrude.edit.notFound", { count: 1 });
  const extrude = (ids: string[][]) => ({
    id: "x1", type: "extrude", sketch: "f1", distance: 5, operation: "new",
    regions: ids.map(() => [500, 500, 0]), regionEntities: ids,
  });
  const open = (eye: [number, number, number], before: [number, number, number], areas: "one" | "two" | "two sketches" = "two") => {
    const sketches = areas === "one" ? doc.features : areas === "two sketches"
      ? [doc.features[0]!, { ...docTwo.features[0]!, id: "f2", entities: [(docTwo.features[0] as unknown as { entities: unknown[] }).entities[1]] }]
      : docTwo.features;
    const d = { ...docTwo, features: [...sketches, extrude([["gone1"]])] } as unknown as CadDocument;
    const s = setup(d);
    const store = { document: d, nextId: () => "f9", setPreview() {}, setEditPreview() {}, isParamBound: () => false, beginEditPreview() {}, endEditPreview() {}, cancelEditPreview() {} };
    const tool = new ExtrudeTool(s.vp, s.overlay, store as never);
    // an earlier session, left on whatever that view made it say
    s.look(before);
    tool.start(() => {});
    (tool as unknown as { cancel(): void }).cancel();
    s.look(eye);
    expect(tool.startEdit("x1", () => {})).toBe(true);
    const press = (p: [number, number, number], ctrl = false) => s.fire("pointerdown", s.pixel(p), 0, 1, ctrl);
    return { ...s, press };
  };

  it.each([[ABOVE, BELOW], [BELOW, ABOVE], [ABOVE, ABOVE]])("seen from %j after a session from %j", (eye, before) => {
    const s = open(eye, before, "one"); // all there is to pick is hidden from above
    expect(prompts.at(-1)).toBe(NOT_FOUND);
    for (const from of [eye, before, eye]) {
      s.look(from);
      for (const p of [[60, 0, 0], [0, 0, 0], [60, 0, 0]] as [number, number, number][]) {
        s.moveTo(p);
        expect(prompts.at(-1)).toBe(NOT_FOUND);
      }
    }
  });

  it("a click on a hidden area explains itself beside the warning", () => {
    const s = open(ABOVE, BELOW);
    s.press([0, 0, 40]);
    expect(prompts.at(-1)).toBe(t("feature.profileHiddenToo", { prompt: NOT_FOUND }));
  });

  it("after a Ctrl-click the set it states is announced, and the old warning does not return", () => {
    const s = open(ABOVE, BELOW);
    s.press([60, 0, 0], true);
    const NEW_SET = t("feature.extrude.edit.droppedNewSet", { count: 1 });
    expect(prompts.at(-1)).toBe(NEW_SET);
    s.press([0, 0, 40]);
    expect(prompts.at(-1)).toBe(t("feature.profileHiddenToo", { prompt: NEW_SET }));
    s.moveTo([60, 0, 0]);
    expect(prompts.at(-1)).toBe(NEW_SET);
  });

  it("another sketch's area is refused, and the refusal stays while the pointer moves", () => {
    const s = open(ABOVE, BELOW, "two sketches");
    s.press([0, 0, 40]); // the hidden one first: its text must not come back over the refusal
    s.press([60, 0, 0]);
    expect(prompts.at(-1)).toBe(t("feature.extrude.edit.foreignRegion"));
    s.moveTo([60, 0, 0]);
    s.moveTo([0, 0, 60]);
    expect(prompts.at(-1)).toBe(t("feature.extrude.edit.foreignRegion"));
  });
});

it("Extrude: with an area picked, an orbit that hides the rest does not say the profile is hidden", () => {
  const s = toolSetup("extrude");
  s.look(ABOVE);
  s.ctrlClick([60, 0, 0]);
  const before = prompts.at(-1);
  s.look([40, -50, 301]);
  s.moveTo([-60, 0, 0]);
  expect(prompts.at(-1)).toBe(before);
  expect(before).toBe(t("feature.extrude.pickPrompt"));
});

it("Loft: a click on a hidden area keeps 'Enter to finish' on screen once two are picked", () => {
  const three = structuredClone(docTwo) as unknown as { features: { entities: unknown[] }[] };
  three.features[0]!.entities.push({ type: "rectangle", id: "e2", x: -60, y: 0, width: 40, height: 40 });
  const s = setup(three as unknown as CadDocument);
  s.look(ABOVE);
  new LoftTool(s.vp, s.overlay, { nextId: () => "f9", setPreview() {}, setEditPreview() {} } as never).start(() => {});
  for (const p of [[60, 0, 0], [-60, 0, 0], [0, 0, 40]] as [number, number, number][]) s.fire("pointerdown", s.pixel(p), 0, 1);
  expect(s.overlay.selectedRegions().length).toBe(2);
  expect(prompts.at(-1)).toBe(t("feature.profileHiddenToo", { prompt: t("feature.loft.profiles", { count: 2 }) }));
});

// The rule above is right, and it left a user clicking at a plain grey plate: the
// circle they had just drawn was under it, and the prompt said "Select a profile".
for (const kind of ["extrude", "loft"] as const) {
  describe(`${kind === "extrude" ? "Extrude" : "Loft"}: says so when the profile is behind a body`, () => {
    const HIDDEN = t("feature.profileHidden");
    const ASKS = t(kind === "extrude" ? "feature.extrude.pickPrompt" : "feature.loft.first");
    const start = (d: CadDocument, eye: [number, number, number]) => {
      const s = setup(d);
      s.look(eye);
      const store = { nextId: () => "f9", setPreview() {}, setEditPreview() {} };
      const tool = kind === "extrude" ? new ExtrudeTool(s.vp, s.overlay, store as never) : new LoftTool(s.vp, s.overlay, store as never);
      tool.start(() => {});
      return s;
    };
    const press = (s: ReturnType<typeof setup>, p: [number, number, number]) => {
      const at = s.pixel(p);
      s.fire("pointerdown", at, 0, 1, true);
      s.fire("pointerup", at, 0, 0, true);
    };

    it("when the only one is hidden, until an orbit brings it into view", () => {
      const s = start(doc, ABOVE);
      expect(prompts.at(-1)).toBe(HIDDEN);
      expect(s.overlay.selectedRegions(), "the click still does not go through the body").toEqual([]);
      s.look(BELOW);
      s.moveTo([60, 0, 0]); // anywhere: the view changed
      expect(prompts.at(-1)).toBe(ASKS);
      s.look(ABOVE);
      s.moveTo([60, 0, 0]);
      expect(prompts.at(-1)).toBe(HIDDEN);
    });

    it("not when one is in the open, until the click is aimed at the hidden one", () => {
      const s = start(docTwo, ABOVE);
      expect(prompts.at(-1)).toBe(ASKS);
      press(s, [0, 0, 40]);
      expect(s.overlay.selectedRegions()).toEqual([]);
      expect(prompts.at(-1)).toBe(HIDDEN);
      s.moveTo([60, 0, 0]); // over the one that can be picked
      expect(prompts.at(-1)).toBe(ASKS);
    });

    it("not when it is seen from the open side", () => {
      start(doc, BELOW);
      expect(prompts.at(-1)).toBe(ASKS);
    });
  });
}
