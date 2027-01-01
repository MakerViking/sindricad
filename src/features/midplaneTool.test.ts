// Midplane (Doug, field report 81d6a239): "I want to construct a datum plane
// between sketch 17 and sketch 18, but I cannot find a way to do that."
//
// Entered where the user enters: the ribbon's Midplane button runs
// starters.createMidplane (main.ts handleAction "midplane", held by
// ribbonActions.test.ts), and then two clicks on the canvas. Everything below
// the click is real: the featureStarters entry point, the plane pick's canvas
// handler and a DocumentStore. Faked: the viewport's raycasts and the overlay's
// sketch hit tests (each test says what is under the cursor), and the sidecar,
// which answers nothing, so every plane is read off the document (planeOf).
//
// What is NOT covered here: where the sidecar puts the plane after a reference
// moves. That is sidecar/test_midplane.py, against the real builder.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { installFakeDocument } from "../ui/fakeDom.testkit";
import type { CadDocument, Feature, RebuildReply } from "../types";
import type { GeometryBackend } from "../geometry/client";

installFakeDocument();
let frames: (() => void)[] = [];
const flushFrame = () => { const due = frames; frames = []; for (const f of due) f(); };
(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (cb: () => void) => { frames.push(cb); return frames.length; };
(globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = () => {};
(globalThis as { window?: unknown }).window ??= { addEventListener() {}, removeEventListener() {} };

const toasts: string[] = [];
vi.mock("../ui/toast", () => ({ toast: (m: string) => { toasts.push(m); } }));
const prompts: string[] = [];
vi.mock("../ui/prompt", () => ({ setPrompt: (p: string | null) => { if (p) prompts.push(p); } }));

const { DocumentStore } = await import("../document/store");
const { createFeatureStarters } = await import("./featureStarters");
const { t } = await import("../i18n");

type Datum = Extract<Feature, { type: "datumPlane" }>;

function stubBackend(): GeometryBackend {
  return {
    async rebuild(): Promise<RebuildReply> { return { ok: false, error: { message: "stub" } }; },
    async init() {},
    onStatus() { return () => {}; },
    connected: true,
  } as unknown as GeometryBackend;
}

/** What the cursor is over when a click lands: a sketch curve, a body face (its
 *  plane and, for a flat one, its anchor), a construction plane quad, a base
 *  plane. */
interface Under { curve?: string; face?: { plane: unknown; anchor: unknown }; datum?: string; base?: string }

function world(doc: CadDocument) {
  const store = new DocumentStore(stubBackend(), doc);
  const selected: (string | null)[] = [];
  const noted: (string | null)[] = [];
  let dragDone: ((def: unknown) => void) | null = null;
  const status: string[] = [];
  let under: Under = {};
  let planePick = false;
  const canvasDown: ((e: unknown) => void)[] = [];
  const viewport = {
    suspendPicking: false,
    showAllPlanes() {},
    hoverPlane() {},
    hoverDatum() {},
    hoverFaceAt() {},
    clearHover() {},
    pickFacePlane: () => under.face?.plane ?? null,
    faceAnchor: () => under.face?.anchor ?? null,
    datumHitAt: () => (under.datum ? { id: under.datum, distance: 10 } : null),
    basePlaneHitAt: () => (under.base ? { plane: under.base, distance: 20 } : null),
    pickPlane: () => under.base ?? null,
    behindSurfaceAt: () => () => false,
    projectToScreen: () => ({ x: 0, y: 0 }),
    rayFrom: () => ({ ray: {} }),
  };
  const overlay = {
    committedCurveAt: () => (under.curve ? { sketchId: under.curve, entityId: "e1" } : null),
    committedRegionAtRay: () => null,
    linkSketchEntities() {},
    setLinkHighlight() {},
  };
  const starters = createFeatureStarters({
    store,
    viewport,
    overlay,
    sketch: { enter() {}, setTool() {} },
    planeOffset: { active: false, start: (_src: unknown, done: (def: unknown) => void) => { dragDone = done; } },
    canvas: {
      addEventListener: (type: string, fn: (e: unknown) => void) => { if (type === "pointerdown") canvasDown.push(fn); },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        if (type === "pointerdown") canvasDown.splice(canvasDown.indexOf(fn), 1);
      },
    },
    toolBusy: () => planePick,
    hasBody: () => true,
    setStatus: (s: string) => { if (s) status.push(s); },
    selectFeature: (id: string | null) => { selected.push(id); },
    refreshInspector: () => {},
    noteCommitted: (id: string | null) => { noted.push(id); },
    isSketchConsumed: () => false,
    getSelectedFeature: () => null,
    setPlanePick: (v: boolean) => { planePick = v; },
  } as never);

  /** A click on the canvas, then the frame the pick runs its result on. */
  const click = (u: Under) => {
    under = u;
    expect(canvasDown.length, "no pick is waiting for a click").toBe(1);
    canvasDown[0]!({ button: 0, clientX: 1, clientY: 1, preventDefault() {}, stopImmediatePropagation() {} });
    flushFrame();
  };
  const datums = () => store.document.features.filter((f): f is Datum => f.type === "datumPlane");
  /** Let go of the offset arrow 5 mm up from the XY plane. */
  const dropAt5 = () => dragDone!({ origin: [0, 0, 5], normal: [0, 0, 1], xdir: [1, 0, 0] });
  return { store, selected, noted, dropAt5, status, starters, click, datums, waiting: () => canvasDown.length };
}

const SQUARE = [{ id: "e1", type: "line" as const, x1: 0, y1: 0, x2: 10, y2: 0 }];
const PX = (x: number) => ({ origin: [x, 0, 0] as [number, number, number], normal: [1, 0, 0] as [number, number, number], xdir: [0, 0, 1] as [number, number, number] });

/** Doug's document, reduced to what matters: Sketch17 on a side face at
 *  x = 73.279 (anchored to it), Sketch18 on a construction plane 50.8 mm out
 *  from that same face. The plane halfway between them is at x = 98.679. */
function dougDoc(): CadDocument {
  const anchor = { kind: "face" as const, by: "nearest" as const, point: [73.279, 0, 5] as [number, number, number], body: "body1" };
  return {
    parameters: {},
    features: [
      { id: "f134", type: "sketch", plane: PX(73.279), face: anchor, entities: SQUARE },
      { id: "f135", type: "datumPlane", plane: PX(73.279), face: anchor, offset: 50.8 },
      { id: "f137", type: "sketch", plane: PX(124.079), planeId: "f135", entities: SQUARE },
    ],
  };
}

beforeEach(() => {
  frames = [];
  toasts.length = 0;
  prompts.length = 0;
});

describe("Midplane", () => {
  it("between two sketches: a construction plane halfway, linked to both sketches", () => {
    const w = world(dougDoc());
    w.starters.createMidplane();
    expect(prompts.at(-1)).toBe(t("feature.starters.midplane.pickFirst"));
    w.click({ curve: "f134", face: { plane: PX(73.279), anchor: {} } }); // a curve wins over the face it is drawn on
    expect(prompts.at(-1)).toBe(t("feature.starters.midplane.pickSecond"));
    w.click({ curve: "f137" });

    const made = w.datums().filter((d) => d.between);
    expect(made, "no midplane was made").toHaveLength(1);
    const mid = made[0]!;
    // the references are the SKETCHES, so it follows them; not frozen planes
    expect(mid.between).toEqual([{ sketch: "f134" }, { sketch: "f137" }]);
    const plane = mid.plane as { origin: number[]; normal: number[]; xdir: number[] };
    expect(plane.origin[0]).toBeCloseTo(98.679, 9);
    expect(plane.normal).toEqual([1, 0, 0]);
    expect(plane.xdir).toEqual([0, 0, 1]);
    expect(mid.offset, "a midplane carries no offset of its own").toBeUndefined();
    expect(w.selected.at(-1), "the new plane is not what got selected").toBe(mid.id);
    expect(w.noted, "not noted as the user's own commit").toEqual([mid.id]);
    expect(w.waiting(), "the pick is still armed after the plane was made").toBe(0);
  });

  it("between a flat face and a construction plane: the face by its anchor, the plane by id", () => {
    const w = world({ parameters: {}, features: [{ id: "d0", type: "datumPlane", plane: "XY", offset: 30 }] });
    const top = { origin: [0, 0, 10], normal: [0, 0, 1], xdir: [1, 0, 0] };
    const anchor = { kind: "face", by: "nearest", point: [5, 5, 10], body: "body1" };
    w.starters.createMidplane();
    w.click({ face: { plane: top, anchor } });
    w.click({ datum: "d0", base: "XY" });
    const mid = w.datums().find((d) => d.between)!;
    expect(mid.between).toEqual([{ plane: top, face: anchor }, { planeId: "d0" }]);
    expect(mid.plane).toEqual({ origin: [0, 0, 20], normal: [0, 0, 1], xdir: [1, 0, 0] });
  });

  it("two facing faces (opposite normals) are parallel, and the first pick's side wins", () => {
    const w = world({ parameters: {}, features: [] });
    w.starters.createMidplane();
    w.click({ base: "XY" });
    w.click({ face: { plane: { origin: [0, 0, 8], normal: [0, 0, -1], xdir: [1, 0, 0] }, anchor: { kind: "face", by: "nearest", point: [0, 0, 8] } } });
    const mid = w.datums().find((d) => d.between)!;
    expect(mid.between![0]).toEqual({ plane: "XY" });
    expect(mid.plane).toEqual({ origin: [0, 0, 4], normal: [0, 0, 1], xdir: [1, 0, 0] });
  });

  it("refuses two planes that are not parallel, in words, and asks for the second again", () => {
    const w = world({ parameters: {}, features: [] });
    w.starters.createMidplane();
    w.click({ base: "XY" });
    w.click({ base: "XZ" });
    expect(toasts).toEqual([t("feature.starters.midplane.notParallel")]);
    expect(w.datums(), "a plane was made from two planes that are not parallel").toHaveLength(0);
    expect(w.waiting(), "the refusal ended the tool instead of asking again").toBe(1);
    expect(prompts.at(-1)).toBe(t("feature.starters.midplane.pickSecond"));
    // the first pick is kept: a parallel second one finishes it
    const anchor = { kind: "face", by: "nearest", point: [0, 0, 10], body: "body1" };
    w.click({ face: { plane: { origin: [0, 0, 10], normal: [0, 0, 1], xdir: [1, 0, 0] }, anchor } });
    const mid = w.datums().find((d) => d.between)!;
    expect(mid.between![0]).toEqual({ plane: "XY" });
    expect(mid.plane).toEqual({ origin: [0, 0, 5], normal: [0, 0, 1], xdir: [1, 0, 0] });
  });

  it("refuses a curved face and the same plane twice, and still finishes", () => {
    const w = world({ parameters: {}, features: [{ id: "d0", type: "datumPlane", plane: "XY", offset: 12 }] });
    w.starters.createMidplane();
    // a curved face: a tangent plane, and nothing to anchor it by
    w.click({ face: { plane: { origin: [0, 0, 3], normal: [0, 0, 1], xdir: [1, 0, 0] }, anchor: null } });
    expect(toasts).toEqual([t("feature.starters.midplane.curved")]);
    expect(prompts.at(-1)).toBe(t("feature.starters.midplane.pickFirst"));
    w.click({ base: "XY" });
    w.click({ base: "XY" });
    expect(toasts.at(-1)).toBe(t("feature.starters.midplane.samePlane"));
    expect(w.datums().filter((d) => d.between)).toHaveLength(0);
    w.click({ datum: "d0" });
    const mid = w.datums().find((d) => d.between)!;
    expect(mid.between).toEqual([{ plane: "XY" }, { planeId: "d0" }]);
    expect(mid.plane).toEqual({ origin: [0, 0, 6], normal: [0, 0, 1], xdir: [1, 0, 0] });
  });
});

describe("a plane a midplane is built on", () => {
  it("is shared: Move sketch plane on a sketch that sits on it leaves it alone", async () => {
    const { ownDatumOf } = await import("../document/sketchPlaneEdits");
    const doc: CadDocument = {
      parameters: {},
      features: [
        { id: "d0", type: "datumPlane", plane: "XY", offset: 20 },
        { id: "s1", type: "sketch", plane: { origin: [0, 0, 20], normal: [0, 0, 1], xdir: [1, 0, 0] }, planeId: "d0", entities: SQUARE },
      ],
    };
    // alone, the sketch owns its plane, so moving the sketch moves the plane
    expect(ownDatumOf(doc.features, "s1")?.id).toBe("d0");
    // once a midplane hangs off it, moving the sketch must not drag the midplane
    doc.features.push({ id: "m1", type: "datumPlane", plane: { origin: [0, 0, 10], normal: [0, 0, 1], xdir: [1, 0, 0] }, between: [{ plane: "XY" }, { planeId: "d0" }] });
    expect(ownDatumOf(doc.features, "s1")).toBeNull();
  });
});

describe("Construction plane, and Offset plane from face", () => {
  it("are the user's own commit: noted, and selected", () => {
    const viaPick = world({ parameters: {}, features: [] });
    viaPick.starters.createDatumPlane();
    viaPick.click({ base: "XY" });
    const viaMenu = world({ parameters: {}, features: [] });
    viaMenu.starters.offsetPlaneFromFace({ origin: [0, 0, 0], normal: [0, 0, 1], xdir: [1, 0, 0] });
    for (const w of [viaPick, viaMenu]) {
      w.dropAt5();
      const made = w.datums();
      expect(made.map((d) => d.offset)).toEqual([5]);
      expect(w.noted).toEqual([made[0]!.id]);
      expect(w.selected.at(-1)).toBe(made[0]!.id);
    }
  });
});
