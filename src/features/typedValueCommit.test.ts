// A number typed into the box at the cursor is what gets committed, or nothing
// is. Audit 2026-12-11 (P4): Fillet/Chamfer and Offset Plane fell back to the
// last DRAGGED value when the typed text could not be read, so a typo became a
// different fillet radius or datum offset with the typo still on screen, while
// Press/Pull, Offset Face, Move and Extrude refused. Every commit path now reads
// the box through DimInput.readTyped, so "unreadable" means one thing: the
// field turns red, the tool stays open, and it says feature.badNumber.
//
// Driven through the REAL tool and its REAL DimInput on the element stub: the
// text goes in through the input's own `input` event and Enter through its own
// keydown, and what is asserted is the feature (or the patch) the store got.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as THREE from "three";
import { FakeEl, installFakeDocument } from "../ui/fakeDom.testkit";
import { t } from "../i18n";
import { setUnit } from "../ui/units";
import type { Feature, Selector } from "../types";

const prompt = new FakeEl("div");
installFakeDocument({ prompt });
(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 0;
(globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = () => {};
(globalThis as { window?: unknown }).window ??= { addEventListener() {}, removeEventListener() {} };

const { EdgeFeatureTool } = await import("./edgeFeatureTool");
const { PlaneOffsetTool } = await import("./planeOffsetTool");
const { PressPullTool } = await import("./pressPullTool");
const { FaceOffsetTool } = await import("./faceOffsetTool");
const { SketchPlane } = await import("../sketch/plane");

beforeEach(() => {
  prompt.textContent = "";
});
afterEach(() => setUnit("mm"));

interface DimField { def: { name: string }; input: FakeEl }
/** The input of the tool's box at the cursor named `name`. */
function field(tool: unknown, name: string): FakeEl {
  const fields = (tool as { dim: { fields: DimField[] } }).dim.fields;
  const f = fields.find((x) => x.def.name === name);
  if (!f) throw new Error(`no ${name} field open`);
  return f.input;
}
/** The user types `text` over whatever the box shows. */
function type(tool: unknown, name: string, text: string) {
  const input = field(tool, name);
  input.value = text;
  input.dispatch("input");
}
/** Enter in that box. */
function enter(tool: unknown, name: string) {
  field(tool, name).dispatch("keydown", {
    key: "Enter", isComposing: false, keyCode: 13, ctrlKey: false, metaKey: false,
    preventDefault() {}, stopPropagation() {},
  });
}

// --- Fillet / Chamfer -------------------------------------------------------

const EDGE = { kind: "edge", by: "nearest", point: [16, 0, 10], body: "b1" } as unknown as Selector;

function edgeHarness() {
  const added: Feature[] = [];
  const replaced: { id: string; f: Feature }[] = [];
  const done: (string | null)[] = [];
  const store = {
    document: { features: [], parameters: {} },
    buildState: { result: null },
    buildEpoch: 0,
    nextId: () => "fl9",
    isParamBound: () => false,
    setPreview() {},
    setEditPreview() {},
    beginEditPreview() {},
    endEditPreview() {},
    addFeature: (f: Feature) => added.push(f),
    replaceFeature: (id: string, f: Feature) => replaced.push({ id, f }),
    onBuild: (fn: (s: unknown) => void) => {
      fn({ building: false, result: null });
      return () => {};
    },
  };
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 0, 100);
  camera.updateMatrixWorld();
  const viewport = {
    camera,
    domElement: { style: { cursor: "" }, addEventListener() {}, removeEventListener() {} },
    suspendPicking: false,
    clearHover() {}, requestRender() {}, addToScene() {}, removeFromScene() {}, addEdgeOverlay() {},
    selectedEdgeSelectors: () => [EDGE],
    visibleEdgeLines: () => [],
    rayFrom: () => ({ intersectObjects: () => [] }),
    pickEdgeOn: () => null,
    snapStep: () => 0.1,
    projectToScreen: () => ({ x: 0, y: 0 }),
    pixelWorldSize: () => 1,
  };
  const tool = new EdgeFeatureTool(viewport as never, store as never);
  return { tool, added, replaced, done, value: () => (tool as unknown as { value: number }).value };
}

for (const kind of ["fillet", "chamfer"] as const) {
  const name = kind === "fillet" ? "radius" : "distance";
  describe(`${kind}: a typed value the tool cannot read`, () => {
    it(`"abc" + Enter commits nothing and keeps the tool open, the ${name} unchanged`, () => {
      const h = edgeHarness();
      h.tool.start(kind, (id) => h.done.push(id));
      const before = h.value();
      type(h.tool, name, "abc");
      enter(h.tool, name);
      expect(h.added, `a typo became a ${kind} of the last dragged ${name}`).toEqual([]);
      expect(h.done, "the tool closed on the typo").toEqual([]);
      expect(h.tool.active).toBe(true);
      expect(h.value(), `the ${name} moved`).toBe(before);
      expect(field(h.tool, name).classList.contains("invalid"), "the box gave no sign it cannot read that").toBe(true);
      expect(prompt.textContent).toBe(t("feature.badNumber"));

      // and the fix goes through, red cleared as soon as the text reads
      type(h.tool, name, "2,5");
      expect(field(h.tool, name).classList.contains("invalid")).toBe(false);
      enter(h.tool, name);
      expect(h.added).toHaveLength(1);
      expect(h.added[0]).toMatchObject({ type: kind, [name]: 2.5 });
    });

    it("0 + Enter says there is nothing to commit and stays open", () => {
      const h = edgeHarness();
      h.tool.start(kind, (id) => h.done.push(id));
      type(h.tool, name, "0");
      enter(h.tool, name);
      expect(h.added).toEqual([]);
      expect(h.done, "a zero closed the tool without a word").toEqual([]);
      expect(h.tool.active).toBe(true);
      expect(prompt.textContent).toBe(t("feature.nothingToCommit"));
    });
  });
}

// --- Offset Plane -----------------------------------------------------------

const XY = { origin: [0, 0, 0] as [number, number, number], normal: [0, 0, 1] as [number, number, number], xdir: [1, 0, 0] as [number, number, number] };

function planeHarness(features: Record<string, unknown>[] = []) {
  const patches: { id: string; patch: Record<string, unknown> }[] = [];
  const store = {
    document: { features },
    buildState: { result: undefined },
    isParamBound: () => false,
    updateFeature: (id: string, patch: Record<string, unknown>) => patches.push({ id, patch }),
  };
  const viewport = {
    suspendPicking: false,
    domElement: { addEventListener() {}, removeEventListener() {}, style: {} as Record<string, string> },
    projectToScreen: () => ({ x: 0, y: 0 }),
    addToScene() {},
    removeFromScene() {},
    pixelWorldSize: () => 0.1,
    rayFrom: () => ({ intersectObjects: () => [] }),
  };
  const tool = new PlaneOffsetTool(viewport as never, store as never);
  return { tool, patches };
}

describe("offset plane: a typed value the tool cannot read", () => {
  it('re-opened: "abc" + Enter writes no offset and keeps the tool open', () => {
    const h = planeHarness([{ id: "d1", type: "datumPlane", plane: XY, offset: 12 }]);
    const done: (string | null)[] = [];
    expect(h.tool.startEdit("d1", (id) => done.push(id))).toBe(true);
    type(h.tool, "offset", "abc");
    enter(h.tool, "offset");
    expect(h.patches, "a typo moved the plane to the dragged offset").toEqual([]);
    expect(done).toEqual([]);
    expect(h.tool.active).toBe(true);
    expect(field(h.tool, "offset").classList.contains("invalid")).toBe(true);
    expect(prompt.textContent).toBe(t("feature.badNumber"));

    type(h.tool, "offset", "-7");
    enter(h.tool, "offset");
    expect(h.patches).toEqual([{ id: "d1", patch: { offset: -7 } }]);
  });

  it('new: "abc" + Enter makes no plane', () => {
    const h = planeHarness();
    const made: unknown[] = [];
    h.tool.start(new SketchPlane(XY), (def) => made.push(def));
    (h.tool as unknown as { value: number }).value = 15; // a drag got as far as 15
    type(h.tool, "offset", "abc");
    enter(h.tool, "offset");
    expect(made, "a typo made a plane at the dragged 15").toEqual([]);
    expect(h.tool.active).toBe(true);
  });
});

// --- Press/Pull and Offset Face (already refused; now through readTyped) -----

function faceViewport() {
  return {
    suspendPicking: false,
    domElement: { style: {} as Record<string, string>, addEventListener() {}, removeEventListener() {} },
    selectedFacesOnOneBody: () => ({
      selectors: [{ kind: "face", by: "nearest", point: [0, 0, 10], body: "b1" }],
      faceIds: [3],
      anchor: new THREE.Vector3(0, 0, 10),
      normal: new THREE.Vector3(0, 0, 1),
      bodyId: "b1",
      leftOut: [],
    }),
    rayFrom: () => ({ ray: {}, intersectObjects: () => [] }),
    projectToScreen: () => ({ x: 0, y: 0 }),
    pixelWorldSize: () => 1,
    snapStep: () => 0.1,
    addToScene() {},
    removeFromScene() {},
    clearHover() {},
    hoverDatum() {},
    setPressPullGhost() {},
    clearPressPullGhost() {},
  };
}

function faceStore() {
  const added: Record<string, unknown>[] = [];
  const store = {
    document: { features: [] },
    nextId: () => `f${added.length + 1}`,
    setPreview() {},
    addFeature: (f: Record<string, unknown>) => added.push(f),
  };
  return { store, added };
}

/** A drag that got as far as `mm`: the tool's value, and the box tracking it. */
function dragTo(tool: unknown, mm: number) {
  (tool as { value: number }).value = mm;
  (tool as { dim: { updateFromCursor: (v: Record<string, number>) => void } }).dim.updateFromCursor({ distance: Math.abs(mm) });
}

describe("press/pull and offset face: a typed value the tool cannot read", () => {
  it('press/pull: "abc" + Enter after a drag to 5 adds nothing; "3" adds 3', () => {
    const { store, added } = faceStore();
    const overlay = { committedRegionAtRay: () => null };
    const tool = new PressPullTool(faceViewport() as never, store as never, overlay as never);
    tool.start(() => {});
    dragTo(tool, 5);
    type(tool, "distance", "abc");
    enter(tool, "distance");
    expect(added, "the dragged 5 was committed under the typo").toEqual([]);
    expect(tool.active).toBe(true);
    expect(field(tool, "distance").classList.contains("invalid")).toBe(true);
    type(tool, "distance", "3");
    enter(tool, "distance");
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ distance: 3 });
  });

  it('offset face: "abc" + Enter after a drag to 5 adds nothing; "3" adds 3', () => {
    const { store, added } = faceStore();
    const tool = new FaceOffsetTool(faceViewport() as never, store as never);
    tool.start("offsetFace", () => {});
    dragTo(tool, 5);
    type(tool, "distance", "abc");
    enter(tool, "distance");
    expect(added).toEqual([]);
    expect(tool.active).toBe(true);
    expect(field(tool, "distance").classList.contains("invalid")).toBe(true);
    type(tool, "distance", "3");
    enter(tool, "distance");
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ distance: 3 });
  });
});

// --- a unit switch with the box open -----------------------------------------
//
// The unit selector stays live while a tool is open. The box kept its "mm"
// caption while its text was read in the new unit, so "10" typed under mm
// committed 254 mm after a switch to inches. A unit switch changes how a length
// is written, never which length it is.

/** the caption of the box's field named `name` */
function caption(tool: unknown, name: string): string {
  const fields = (tool as { dim: { fields: (DimField & { wrap: FakeEl })[] } }).dim.fields;
  return fields.find((x) => x.def.name === name)!.wrap.textContent;
}

describe("a unit switch with the fillet box open", () => {
  it("a typed radius is relabelled and rewritten, and Enter commits the same 10 mm", () => {
    const h = edgeHarness();
    h.tool.start("fillet", () => {});
    type(h.tool, "radius", "10");
    setUnit("in");
    expect(caption(h.tool, "radius"), "the box still says mm").toBe(`${t("feature.dim.radius")} in`);
    expect(field(h.tool, "radius").value).toBe("0.3937");
    enter(h.tool, "radius");
    expect(h.added).toHaveLength(1);
    expect(h.added[0], "10 typed under mm went in as 10 inches").toMatchObject({ radius: 10 });
  });

  it("a radius the box is tracking keeps its value, written in the new unit", () => {
    const h = edgeHarness();
    h.tool.start("fillet", () => {});
    const v = h.value();
    setUnit("cm");
    expect(caption(h.tool, "radius")).toBe(`${t("feature.dim.radius")} cm`);
    expect(field(h.tool, "radius").value).toBe(String(v / 10));
    enter(h.tool, "radius");
    expect(h.added[0]).toMatchObject({ radius: v });
  });

  it("text that cannot be read stays as typed, and is still refused", () => {
    const h = edgeHarness();
    h.tool.start("fillet", () => {});
    type(h.tool, "radius", "abc");
    setUnit("in");
    expect(field(h.tool, "radius").value).toBe("abc");
    enter(h.tool, "radius");
    expect(h.added).toEqual([]);
    expect(h.tool.active).toBe(true);
  });
});
